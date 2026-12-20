package backend

import (
	"net/http"
	"regexp"
	"time"

	"github.com/jackc/pgx/v5"
)

var billingKeyPattern = regexp.MustCompile("^[A-Za-z0-9_.:-]{1,128}$")

func (s *Service) billingCapabilities() object {
	return object{"wallet": s.billing != nil, "redemption": s.billing != nil && s.billing.redemption.active != ""}
}

func (s *Service) billingRoutes(handle func(string, string, endpoint)) {
	handle("GET", "/v1/billing/capabilities", func(r *request) error {
		return r.json(200, s.billingCapabilities())
	})
	handle("GET", "/v1/admin/billing/settings", ownerOnly(s.getBillingPilotStatus))
	if s.billing == nil {
		return
	}
	handle("GET", "/v1/billing/wallet", func(r *request) error {
		return s.getBillingWallet(r, r.account.ID, false)
	})
	handle("GET", "/v1/billing/ledger", func(r *request) error {
		return s.getBillingLedger(r, r.account.ID, false)
	})
	const wallet = "/v1/admin/billing/wallets/{accountId}"
	handle("GET", wallet, ownerOnly(func(r *request) error {
		return s.getBillingWallet(r, r.param("accountId"), true)
	}))
	handle("GET", wallet+"/ledger", ownerOnly(func(r *request) error {
		return s.getBillingLedger(r, r.param("accountId"), true)
	}))
	handle("POST", wallet+"/adjustments", ownerOnly(s.adjustBillingWallet))
	handle("GET", "/v1/billing/usage", s.billingHistory(false))
	handle("GET", "/v1/billing/usage/{id}", s.getBillingHistoryDetail(false))
	handle("GET", "/v1/conversations/{id}/turns/{turnID}/billing", s.getAgentTurnBilling)
	handle("PUT", "/v1/admin/billing/live-control", ownerOnly(s.setBillingLiveControl))
	handle("GET", "/v1/admin/billing/reconciliation", ownerOnly(s.billingHistory(true)))
	handle("GET", "/v1/admin/billing/requests/{id}", ownerOnly(s.getBillingHistoryDetail(true)))
	handle("POST", "/v1/admin/billing/requests/{id}/resolution", ownerOnly(s.resolveBillingRequest))
	handle("POST", "/v1/admin/billing/ledger/{id}/reversal", ownerOnly(s.reverseBillingCharge))
	if s.billing.redemption.active == "" {
		return
	}
	handle("POST", "/v1/billing/redeem", s.redeemBillingCode)
	handle("GET", "/v1/admin/billing/redemption-batches", ownerOnly(s.listBillingBatches))
	handle("POST", "/v1/admin/billing/redemption-batches", ownerOnly(s.createBillingBatch))
	handle("GET", "/v1/admin/billing/redemption-codes", ownerOnly(s.listBillingCodes))
	handle("POST", "/v1/admin/billing/redemption-codes/disable", ownerOnly(s.disableBillingCodes))
}

func billingBody(r *request, fields ...string) (object, error) {
	body, err := r.body(32<<10, true, invalid("计费请求格式无效"), problem(413, "PAYLOAD_TOO_LARGE", "计费请求过大"))
	if err != nil {
		return nil, err
	}
	if !allowedFields(body, fields...) {
		return nil, invalid("计费请求包含未知字段")
	}
	return body, nil
}

func (s *Service) getBillingWallet(r *request, id string, admin bool) error {
	limit, cursor, err := billingPage(r)
	if err != nil {
		return err
	}
	ctx := r.Context()
	result, err := transaction(ctx, s.db, snapshot, func(tx pgx.Tx) (walletView, error) {
		if admin {
			if _, err := accountByID(ctx, tx, id, false); err != nil {
				return walletView{}, err
			}
		}
		return readBillingWallet(ctx, tx, id, s.billing.currency, limit, cursor)
	})
	if err != nil {
		return err
	}
	return r.json(200, result)
}

type billingLedgerItem struct {
	ID        string        `json:"id"`
	Kind      string        `json:"kind"`
	Amount    billingAmount `json:"amount"`
	At        time.Time     `json:"createdAt"`
	BillingID *string       `json:"billingId,omitempty"`
	Actor     *string       `json:"actorId,omitempty"`
}

func (s *Service) getBillingLedger(r *request, id string, admin bool) error {
	limit, cursor, err := billingPage(r)
	if err != nil {
		return err
	}
	kind := r.query("type")
	if kind != nil && !oneOf(*kind, "grant", "redemption", "deduction", "expiration", "charge", "reversal") {
		return invalid("流水类型无效")
	}
	from, err := billingTime(r.URL.Query().Get("from"))
	if err != nil {
		return err
	}
	to, err := billingTime(r.URL.Query().Get("to"))
	if err != nil {
		return err
	}
	if from != nil && to != nil && !to.After(*from) {
		return invalid("流水时间范围无效")
	}
	ctx := r.Context()
	items, err := transaction(ctx, s.db, snapshot, func(tx pgx.Tx) ([]billingLedgerItem, error) {
		if admin {
			if _, err := accountByID(ctx, tx, id, false); err != nil {
				return nil, err
			}
		}
		return queryRows(ctx, tx, `SELECT id,kind,amount,created_at,CASE WHEN $8 THEN actor_id END,
			(SELECT b.id FROM billing_requests b WHERE b.ledger_id=billing_ledger_entries.id OR
			 b.ledger_id=(SELECT charge_id FROM billing_reversals WHERE entry_id=billing_ledger_entries.id)) AS billing_id
            FROM billing_ledger_entries WHERE account_id=$1 AND ($2::text IS NULL OR kind=$2)
            AND ($3::timestamptz IS NULL OR created_at>=$3) AND ($4::timestamptz IS NULL OR created_at<$4)
            AND ($5::timestamptz IS NULL OR (created_at,id)<($5,NULLIF($6,'')::uuid))
            ORDER BY created_at DESC,id DESC LIMIT $7`, func(row rowScanner) (billingLedgerItem, error) {
			var item billingLedgerItem
			err := row.Scan(&item.ID, &item.Kind, &item.Amount, &item.At, &item.Actor, &item.BillingID)
			return item, err
		}, id, kind, from, to, cursor.timeArg(), cursor.ID, limit+1, admin)
	})
	if err != nil {
		return err
	}
	result := page(items, limit, func(item billingLedgerItem) string {
		return encodeCursor(billingCursor{item.At, item.ID})
	})
	result["currency"] = s.billing.currency
	return r.json(200, result)
}

func billingTime(raw string) (*time.Time, error) {
	if raw == "" {
		return nil, nil
	}
	value, err := time.Parse(time.RFC3339Nano, raw)
	if err != nil || value.Year() < 1 || value.Year() > 9999 {
		return nil, invalid("计费日期格式无效")
	}
	utc := value.UTC().Truncate(time.Microsecond)
	return &utc, nil
}

func optionalBillingTime(body object, key string) (*time.Time, error) {
	if body[key] == nil {
		return nil, nil
	}
	if value, ok := body[key].(string); ok && value != "" {
		return billingTime(value)
	}
	return nil, invalid("计费日期格式无效")
}

type walletAdjustment struct {
	AccountID, Kind, Reason string
	Amount                  billingAmount
	ExpectedRevision        int64
	ExpiresAt               *time.Time
}

func (s *Service) adjustBillingWallet(r *request) error {
	body, err := billingBody(r, "type", "amount", "reason", "expectedRevision", "expiresAt")
	if err != nil {
		return err
	}
	amount, amountOK := parseBillingAmount(textValue(body["amount"]))
	revision, revisionOK := body["expectedRevision"].(float64)
	kind, reason := textValue(body["type"]), trim(textValue(body["reason"]))
	expiration, err := optionalBillingTime(body, "expiresAt")
	if err != nil {
		return err
	}
	if !amountOK || amount == 0 || !oneOf(kind, "grant", "deduction") || kind == "deduction" && expiration != nil ||
		!validText(reason, 500) || !wellFormedField(r.rawBody, "reason") || !revisionOK || revision < 0 ||
		revision > 9_007_199_254_740_991 || revision != float64(int64(revision)) ||
		!billingKeyPattern.MatchString(r.Request.Header.Get("Idempotency-Key")) {
		return invalid("请检查调账金额、原因、钱包版本和提交键")
	}
	id := r.param("accountId")
	input := walletAdjustment{id, kind, reason, amount, int64(revision), expiration}
	ctx := r.Context()
	out, err := asOwner(r, s.db, func(tx pgx.Tx) (object, error) {
		result, _, err := billingAdminMutation(r, tx, "wallet.adjust", input, func() (object, error) {
			if _, err := accountByID(ctx, tx, id, false); err != nil {
				return nil, err
			}
			current, err := lockBillingWallet(ctx, tx, id, s.billing.currency)
			if err != nil {
				return nil, err
			}
			if current != input.ExpectedRevision {
				return nil, billingRevisionConflict
			}
			var at time.Time
			if err := tx.QueryRow(ctx, "SELECT clock_timestamp()").Scan(&at); err != nil {
				return nil, err
			}
			if expiration != nil && !expiration.After(at) {
				return nil, invalid("额度到期时间必须晚于发放时间")
			}
			if err := expireBillingGrants(ctx, tx, id, at); err != nil {
				return nil, err
			}
			var entry string
			if kind == "grant" {
				_, entry, err = creditBillingWallet(ctx, tx, id, s.billing.currency, "grant", &r.account.ID, amount, at, expiration)
			} else {
				entry, err = deductBillingWallet(ctx, tx, id, r.account.ID, amount, at)
			}
			if err != nil {
				return nil, err
			}
			wallet, err := readWalletTotals(ctx, tx, id, s.billing.currency, at)
			if err != nil {
				return nil, err
			}
			err = audit(ctx, tx, r.account.ID, r.id, "billing.wallet.adjust", id, "success",
				object{"type": kind, "amount": amount, "entryId": entry}, &reason)
			return object{"entryId": entry, "wallet": wallet}, err
		})
		return result, err
	})
	if err != nil {
		return err
	}
	return r.json(http.StatusOK, out)
}
