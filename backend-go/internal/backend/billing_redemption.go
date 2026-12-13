package backend

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/redis/go-redis/v9"
)

const maxRedemptionBatch = 500

var (
	billingCodeUnavailable   = problem(404, "BILLING_CODE_UNAVAILABLE", "此兑换码不可用")
	billingRateLimited       = problem(429, "BILLING_REDEEM_RATE_LIMITED", "兑换尝试过多，请稍后再试")
	billingRedeemUnavailable = problem(503, "BILLING_REDEEM_UNAVAILABLE", "兑换暂不可用，请稍后再试")
)

type redemptionKeys struct {
	active string
	keys   map[string][]byte
}

func loadRedemptionKeys(active, raw string) (redemptionKeys, error) {
	if active == "" && raw == "" {
		return redemptionKeys{}, nil
	}
	var encoded map[string]string
	if json.Unmarshal([]byte(raw), &encoded) != nil || len(encoded) == 0 || len(encoded) > 8 || !billingKeyPattern.MatchString(active) {
		return redemptionKeys{}, fmt.Errorf("configure BILLING_REDEMPTION_KEYS and BILLING_REDEMPTION_KEY_ID")
	}
	keys := make(map[string][]byte, len(encoded))
	for id, value := range encoded {
		key, err := base64.StdEncoding.DecodeString(value)
		if !billingKeyPattern.MatchString(id) || err != nil || len(key) < 32 || len(key) > 64 {
			return redemptionKeys{}, fmt.Errorf("BILLING_REDEMPTION_KEYS requires IDs and base64-encoded keys of 32–64 bytes")
		}
		keys[id] = key
	}
	if keys[active] == nil {
		return redemptionKeys{}, fmt.Errorf("BILLING_REDEMPTION_KEY_ID must select a configured key")
	}
	return redemptionKeys{active, keys}, nil
}

func billingCodeDigest(key []byte, code string) []byte {
	hash := hmac.New(sha256.New, key)
	_, _ = hash.Write([]byte("personal-agent/billing/redemption/v1\x00" + code))
	return hash.Sum(nil)
}

var limitBillingRedeem = redis.NewScript(`for index, key in ipairs(KEYS) do
	if tonumber(redis.call('GET', key) or '0') >= tonumber(ARGV[index]) then return 0 end
end
for _, key in ipairs(KEYS) do
	if redis.call('INCR', key) == 1 then redis.call('EXPIRE', key, 60) end
end
return 1`)

func (s *Service) redeemBillingCode(r *request) error {
	body, err := billingBody(r, "code")
	if err != nil {
		return err
	}
	ctx := r.Context()
	sources := []string{redisKey("billing-redeem-account", r.account.ID), redisKey("billing-redeem-ip", clientIP(r, s.auth.proxy))}
	allowed, err := limitBillingRedeem.Run(ctx, s.auth.redis, sources, 10, 80).Int()
	if err != nil {
		return billingRedeemUnavailable
	}
	if allowed != 1 {
		r.ResponseWriter.Header().Set("Retry-After", "60")
		return billingRateLimited
	}
	code := strings.ToUpper(strings.ReplaceAll(trim(textValue(body["code"])), "-", ""))
	if decoded, err := hex.DecodeString(code); err != nil || len(decoded) != 16 {
		return billingCodeUnavailable
	}
	var keyIDs []string
	var digests [][]byte
	for id, key := range s.billing.redemption.keys {
		keyIDs = append(keyIDs, id)
		digests = append(digests, billingCodeDigest(key, code))
	}
	accountID := r.account.ID
	result, err := transaction(ctx, s.db, pgx.TxOptions{}, func(tx pgx.Tx) (object, error) {
		if _, err := lockBillingWallet(ctx, tx, accountID, s.billing.currency); err != nil {
			return nil, err
		}
		var codeID string
		var amount billingAmount
		var days *int
		var disabled, redeemUntil *time.Time
		err := tx.QueryRow(ctx, `SELECT c.id,b.amount,b.grant_valid_days,c.disabled_at,b.redeem_until
			FROM billing_redemption_codes c JOIN billing_redemption_batches b ON b.id=c.batch_id
			JOIN unnest($1::text[],$2::bytea[]) AS lookup(key_id,digest) USING(key_id,digest)
			FOR UPDATE OF c`, keyIDs, digests).Scan(&codeID, &amount, &days, &disabled, &redeemUntil)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, billingCodeUnavailable
		}
		if err != nil {
			return nil, err
		}
		var at time.Time
		if err := tx.QueryRow(ctx, "SELECT clock_timestamp()").Scan(&at); err != nil {
			return nil, err
		}
		var recipient, grantID, entryID string
		var creditedAt time.Time
		var expires *time.Time
		err = tx.QueryRow(ctx, `SELECT r.account_id,r.grant_id,r.entry_id,r.created_at,g.expires_at
			FROM billing_redemptions r JOIN billing_grants g ON g.id=r.grant_id WHERE r.code_id=$1`, codeID).
			Scan(&recipient, &grantID, &entryID, &creditedAt, &expires)
		switch {
		case err == nil && recipient != accountID:
			return nil, billingCodeUnavailable
		case err == nil:
			// Return the original receipt with the current balance.
		case !errors.Is(err, pgx.ErrNoRows):
			return nil, err
		case disabled != nil || redeemUntil != nil && !at.Before(*redeemUntil):
			return nil, billingCodeUnavailable
		default:
			if err := expireBillingGrants(ctx, tx, accountID, at); err != nil {
				return nil, err
			}
			if days != nil {
				expiration := at.UTC().AddDate(0, 0, *days)
				expires = &expiration
			}
			grantID, entryID, err = creditBillingWallet(ctx, tx, accountID, s.billing.currency, "redemption", nil, amount, at, expires)
			if err != nil {
				return nil, err
			}
			creditedAt = at
			if _, err := tx.Exec(ctx, `INSERT INTO billing_redemptions(code_id,account_id,grant_id,entry_id,created_at)
				VALUES($1,$2,$3,$4,$5)`, codeID, accountID, grantID, entryID, creditedAt); err != nil {
				return nil, err
			}
		}
		wallet, err := readWalletTotals(ctx, tx, accountID, s.billing.currency, at)
		return object{"entryId": entryID, "grantId": grantID, "amount": amount, "creditedAt": creditedAt, "expiresAt": expires, "wallet": wallet}, err
	})
	if err != nil {
		return err
	}
	return r.json(200, result)
}

type billingBatchInput struct {
	Name           string
	Amount         billingAmount
	Quantity       int
	RedeemUntil    *time.Time
	GrantValidDays *int
}

func (s *Service) createBillingBatch(r *request) error {
	body, err := billingBody(r, "name", "amount", "quantity", "redeemUntil", "grantValidDays")
	if err != nil {
		return err
	}
	name := trim(textValue(body["name"]))
	amount, valid := parseBillingAmount(textValue(body["amount"]))
	quantity := int(integer(body["quantity"], maxRedemptionBatch))
	deadline, err := optionalBillingTime(body, "redeemUntil")
	if err != nil {
		return err
	}
	var days *int
	if body["grantValidDays"] != nil {
		count := int(integer(body["grantValidDays"], 3650))
		if count == 0 {
			return invalid("到账有效期必须在 1 至 3650 天内")
		}
		days = &count
	}
	if !validText(name, 100) || !wellFormedField(r.rawBody, "name") || !valid || amount == 0 || quantity == 0 ||
		!billingKeyPattern.MatchString(r.Request.Header.Get("Idempotency-Key")) {
		return invalid("请检查批次名称、金额、数量和提交键")
	}
	ctx := r.Context()
	input := billingBatchInput{name, amount, quantity, deadline, days}
	var csv strings.Builder
	out, err := asOwner(r, s.db, func(tx pgx.Tx) (object, error) {
		result, replayed, err := billingAdminMutation(r, tx, "redemption.create", input, func() (object, error) {
			var at time.Time
			if err := tx.QueryRow(ctx, "SELECT clock_timestamp()").Scan(&at); err != nil {
				return nil, err
			}
			if deadline != nil && !at.Before(*deadline) {
				return nil, invalid("兑换截止时间必须晚于创建时间")
			}
			if err := ensureBillingCurrency(ctx, tx, s.billing.currency); err != nil {
				return nil, err
			}
			id := uuid.NewString()
			if _, err := tx.Exec(ctx, `INSERT INTO billing_redemption_batches(id,name,amount,quantity,redeem_until,grant_valid_days,created_at)
				VALUES($1,$2,$3,$4,$5,$6,$7)`, id, name, amount, quantity, deadline, days, at); err != nil {
				return nil, err
			}
			csv.WriteString("code\r\n")
			keys := s.billing.redemption
			for range quantity {
				var random [16]byte
				if _, err := rand.Read(random[:]); err != nil {
					return nil, err
				}
				code := strings.ToUpper(hex.EncodeToString(random[:]))
				mask := "****-****-****-" + code[28:]
				if _, err := tx.Exec(ctx, `INSERT INTO billing_redemption_codes(id,batch_id,key_id,digest,masked)
					VALUES($1,$2,$3,$4,$5)`, uuid.NewString(), id, keys.active, billingCodeDigest(keys.keys[keys.active], code), mask); err != nil {
					return nil, err
				}
				for index := 0; index < len(code); index += 4 {
					if index > 0 {
						csv.WriteByte('-')
					}
					csv.WriteString(code[index : index+4])
				}
				csv.WriteString("\r\n")
			}
			err := audit(ctx, tx, r.account.ID, r.id, "billing.redemption.create", id, "success",
				object{"amount": amount, "quantity": quantity}, nil)
			return object{"id": id, "name": name, "amount": amount, "quantity": quantity, "createdAt": at, "redeemUntil": deadline, "grantValidDays": days}, err
		})
		if err == nil {
			result["created"] = !replayed
		}
		return result, err
	})
	if err != nil {
		return err
	}
	if csv.Len() == 0 {
		return r.json(200, out)
	}
	out["csv"] = csv.String()
	return r.json(201, out)
}

type billingBatch struct {
	ID             string        `json:"id"`
	Name           string        `json:"name"`
	Amount         billingAmount `json:"amount"`
	Quantity       int           `json:"quantity"`
	Available      int           `json:"available"`
	Redeemed       int           `json:"redeemed"`
	Disabled       int           `json:"disabled"`
	Expired        int           `json:"expired"`
	CreatedAt      time.Time     `json:"createdAt"`
	RedeemUntil    *time.Time    `json:"redeemUntil"`
	GrantValidDays *int          `json:"grantValidDays"`
}

func (s *Service) listBillingBatches(r *request) error {
	limit, cursor, err := billingPage(r)
	if err != nil {
		return err
	}
	search := trim(r.URL.Query().Get("q"))
	if search != "" && !validText(search, 100) {
		return invalid("批次查询参数无效")
	}
	items, err := queryRows(r.Context(), s.db, `SELECT b.id,b.name,b.amount,b.quantity,b.created_at,b.redeem_until,b.grant_valid_days,
		stats.available,stats.redeemed,stats.disabled,stats.expired
		FROM billing_redemption_batches b
		CROSS JOIN LATERAL (
			SELECT count(*) FILTER (WHERE r.code_id IS NULL AND c.disabled_at IS NULL AND (b.redeem_until IS NULL OR b.redeem_until>statement_timestamp())) AS available,
				count(r.code_id) AS redeemed,
				count(*) FILTER (WHERE r.code_id IS NULL AND c.disabled_at IS NOT NULL) AS disabled,
				count(*) FILTER (WHERE r.code_id IS NULL AND c.disabled_at IS NULL AND b.redeem_until<=statement_timestamp()) AS expired
			FROM billing_redemption_codes c LEFT JOIN billing_redemptions r ON r.code_id=c.id WHERE c.batch_id=b.id
		) stats
		WHERE ($1='' OR strpos(lower(b.name),lower($1))>0)
		  AND ($2::timestamptz IS NULL OR (b.created_at,b.id)<($2,NULLIF($3,'')::uuid))
		ORDER BY b.created_at DESC,b.id DESC LIMIT $4`, func(row rowScanner) (billingBatch, error) {
		var item billingBatch
		err := row.Scan(&item.ID, &item.Name, &item.Amount, &item.Quantity, &item.CreatedAt, &item.RedeemUntil, &item.GrantValidDays,
			&item.Available, &item.Redeemed, &item.Disabled, &item.Expired)
		return item, err
	}, search, cursor.timeArg(), cursor.ID, limit+1)
	if err != nil {
		return err
	}
	out := page(items, limit, func(item billingBatch) string {
		return encodeCursor(billingCursor{item.CreatedAt, item.ID})
	})
	out["currency"] = s.billing.currency
	return r.json(200, out)
}

type billingCodeItem struct {
	ID         string     `json:"id"`
	BatchID    string     `json:"batchId"`
	Masked     string     `json:"masked"`
	Status     string     `json:"status"`
	CreatedAt  time.Time  `json:"createdAt"`
	AccountID  *string    `json:"accountId"`
	EntryID    *string    `json:"entryId"`
	RedeemedAt *time.Time `json:"redeemedAt"`
}

func (s *Service) listBillingCodes(r *request) error {
	limit, cursor, err := billingPage(r)
	if err != nil {
		return err
	}
	q := r.URL.Query()
	batch, status, accountID := q.Get("batchId"), q.Get("status"), q.Get("accountId")
	if batch != "" && !uuidPattern.MatchString(batch) || !oneOf(status, "", "available", "redeemed", "disabled", "expired") ||
		accountID != "" && !validText(accountID, 1024) {
		return invalid("兑换码筛选条件无效")
	}
	from, err := billingTime(q.Get("from"))
	if err != nil {
		return err
	}
	to, err := billingTime(q.Get("to"))
	if err != nil {
		return err
	}
	if from != nil && to != nil && !to.After(*from) {
		return invalid("核销时间范围无效")
	}
	items, err := queryRows(r.Context(), s.db, `SELECT c.id,b.id,c.masked,state.status,b.created_at,r.account_id,r.entry_id,r.created_at
		FROM billing_redemption_codes c JOIN billing_redemption_batches b ON b.id=c.batch_id
		LEFT JOIN billing_redemptions r ON r.code_id=c.id
		CROSS JOIN LATERAL (SELECT CASE WHEN r.code_id IS NOT NULL THEN 'redeemed'
			WHEN c.disabled_at IS NOT NULL THEN 'disabled' WHEN b.redeem_until<=statement_timestamp() THEN 'expired'
			ELSE 'available' END AS status) state
		WHERE (NULLIF($1,'')::uuid IS NULL OR b.id=NULLIF($1,'')::uuid)
		  AND ($2='' OR state.status=$2) AND ($3='' OR r.account_id=$3)
		  AND ($4::timestamptz IS NULL OR r.created_at>=$4) AND ($5::timestamptz IS NULL OR r.created_at<$5)
		  AND ($6::timestamptz IS NULL OR (b.created_at,c.id)<($6,NULLIF($7,'')::uuid))
		ORDER BY b.created_at DESC,c.id DESC LIMIT $8`, func(row rowScanner) (billingCodeItem, error) {
		var item billingCodeItem
		err := row.Scan(&item.ID, &item.BatchID, &item.Masked, &item.Status, &item.CreatedAt, &item.AccountID, &item.EntryID, &item.RedeemedAt)
		return item, err
	}, batch, status, accountID, from, to, cursor.timeArg(), cursor.ID, limit+1)
	if err != nil {
		return err
	}
	return r.json(200, page(items, limit, func(item billingCodeItem) string {
		return encodeCursor(billingCursor{item.CreatedAt, item.ID})
	}))
}

func (s *Service) disableBillingCodes(r *request) error {
	body, err := billingBody(r, "codeIds")
	if err != nil {
		return err
	}
	values, ok := body["codeIds"].([]any)
	if !ok || len(values) == 0 || len(values) > maxRedemptionBatch || !billingKeyPattern.MatchString(r.Request.Header.Get("Idempotency-Key")) {
		return invalid("请选择要停用的兑换码并提交有效的提交键")
	}
	ids := make([]string, 0, len(values))
	seen := map[string]bool{}
	for _, value := range values {
		id := strings.ToLower(textValue(value))
		if !uuidPattern.MatchString(id) || seen[id] {
			return invalid("兑换码 ID 无效或重复")
		}
		seen[id] = true
		ids = append(ids, id)
	}
	sort.Strings(ids)
	ctx := r.Context()
	out, err := asOwner(r, s.db, func(tx pgx.Tx) (object, error) {
		result, _, err := billingAdminMutation(r, tx, "redemption.disable", ids, func() (object, error) {
			locked, err := queryRows(ctx, tx, `SELECT id FROM billing_redemption_codes WHERE id=ANY($1::text[]::uuid[])
				ORDER BY id FOR UPDATE`, func(row rowScanner) (string, error) {
				var id string
				err := row.Scan(&id)
				return id, err
			}, ids)
			if err != nil {
				return nil, err
			}
			var at time.Time
			if err := tx.QueryRow(ctx, "SELECT clock_timestamp()").Scan(&at); err != nil {
				return nil, err
			}
			result, err := tx.Exec(ctx, `UPDATE billing_redemption_codes c SET disabled_at=$2
				FROM billing_redemption_batches b WHERE b.id=c.batch_id AND c.id=ANY($1::text[]::uuid[])
				AND c.disabled_at IS NULL AND (b.redeem_until IS NULL OR b.redeem_until>$2)
				AND NOT EXISTS (SELECT 1 FROM billing_redemptions r WHERE r.code_id=c.id)`, locked, at)
			if err != nil {
				return nil, err
			}
			count := result.RowsAffected()
			err = audit(ctx, tx, r.account.ID, r.id, "billing.redemption.disable", "redemption-codes", "success",
				object{"codeIds": ids, "disabled": count}, nil)
			return object{"disabled": count, "skipped": int64(len(ids)) - count}, err
		})
		return result, err
	})
	if err != nil {
		return err
	}
	return r.json(200, out)
}
