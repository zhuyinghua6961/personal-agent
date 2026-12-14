package backend

import (
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
)

var billingResolved = problem(409, "BILLING_REQUEST_FINAL", "账单已结算，已扣款账单可申请冲正")

func (s *Service) resolveBillingRequest(r *request) error {
	body, err := billingBody(r, "action", "reason")
	if err != nil {
		return err
	}
	id, action, reason := r.param("id"), textValue(body["action"]), trim(textValue(body["reason"]))
	if !uuidPattern.MatchString(id) {
		return notFound
	}
	if !oneOf(action, "retry", "waive") || !validText(reason, 500) || !wellFormedField(r.rawBody, "reason") ||
		!billingKeyPattern.MatchString(r.Request.Header.Get("Idempotency-Key")) {
		return invalid("请填写有效的处理方式、原因和提交键")
	}
	ctx := r.Context()
	result, err := asOwner(r, s.db, func(tx pgx.Tx) (object, error) {
		out, _, err := billingAdminMutation(r, tx, "billing.resolve", object{"id": id, "action": action, "reason": reason}, func() (object, error) {
			var owner, currency, phase, state string
			err := tx.QueryRow(ctx, "SELECT account_id,currency,phase FROM billing_requests WHERE id=$1", id).Scan(&owner, &currency, &phase)
			if errors.Is(err, pgx.ErrNoRows) {
				return nil, notFound
			}
			if err != nil {
				return nil, err
			}
			if phase == "live" {
				if _, err := lockBillingWallet(ctx, tx, owner, currency); err != nil {
					return nil, err
				}
			}
			var at time.Time
			if err := tx.QueryRow(ctx, "SELECT state,clock_timestamp() FROM billing_requests WHERE id=$1 FOR UPDATE", id).Scan(&state, &at); err != nil {
				return nil, err
			}
			if oneOf(state, "charged", "waived") {
				return nil, billingResolved
			}
			if action == "retry" {
				err = settleMeteredRequestLocked(ctx, tx, id, owner, phase, true)
			} else {
				err = finishMeteredSettlement(ctx, tx, id, owner, phase, "waived", "ADMIN_WAIVED", 0, 0, at)
			}
			if err != nil {
				return nil, err
			}
			if err := tx.QueryRow(ctx, "SELECT state FROM billing_requests WHERE id=$1", id).Scan(&state); err != nil {
				return nil, err
			}
			err = audit(ctx, tx, r.account.ID, r.id, "billing.request."+action, id, "success", object{"state": state}, &reason)
			return object{"id": id, "state": state}, err
		})
		return out, err
	})
	if err != nil {
		return err
	}
	return r.json(200, result)
}

func (s *Service) reverseBillingCharge(r *request) error {
	body, err := billingBody(r, "reason")
	if err != nil {
		return err
	}
	id, reason := r.param("id"), trim(textValue(body["reason"]))
	if !uuidPattern.MatchString(id) {
		return notFound
	}
	if !validText(reason, 500) || !wellFormedField(r.rawBody, "reason") ||
		!billingKeyPattern.MatchString(r.Request.Header.Get("Idempotency-Key")) {
		return invalid("请填写有效的冲正原因和提交键")
	}
	ctx := r.Context()
	result, err := asOwner(r, s.db, func(tx pgx.Tx) (object, error) {
		out, _, err := billingAdminMutation(r, tx, "billing.reverse", object{"id": id, "reason": reason}, func() (object, error) {
			var owner, requestID, code string
			err := tx.QueryRow(ctx, "SELECT account_id,id,currency FROM billing_requests WHERE ledger_id=$1", id).Scan(&owner, &requestID, &code)
			if errors.Is(err, pgx.ErrNoRows) {
				return nil, notFound
			}
			if err != nil {
				return nil, err
			}
			var entry string
			err = tx.QueryRow(ctx, "SELECT entry_id FROM billing_reversals WHERE charge_id=$1", id).Scan(&entry)
			if err == nil {
				return object{"entryId": entry}, nil
			}
			if !errors.Is(err, pgx.ErrNoRows) {
				return nil, err
			}
			if _, err := lockBillingWallet(ctx, tx, owner, code); err != nil {
				return nil, err
			}
			var at time.Time
			if err := tx.QueryRow(ctx, "SELECT clock_timestamp()").Scan(&at); err != nil {
				return nil, err
			}
			credits, err := queryRows(ctx, tx, `SELECT grant_id,-amount FROM billing_ledger_allocations
				WHERE entry_id=$1 AND account_id=$2 ORDER BY grant_id`, func(row rowScanner) (billingAllocation, error) {
				var credit billingAllocation
				err := row.Scan(&credit.grantID, &credit.amount)
				return credit, err
			}, id, owner)
			if err != nil {
				return nil, err
			}
			if len(credits) == 0 {
				return nil, errors.New("charge missing allocations")
			}
			var activeCredit billingAmount
			for _, credit := range credits {
				var active bool
				if err := tx.QueryRow(ctx, `UPDATE billing_grants SET remaining=remaining+$2 WHERE id=$1
					RETURNING expires_at IS NULL OR expires_at>$3`, credit.grantID, credit.amount, at).Scan(&active); err != nil {
					return nil, err
				}
				if active {
					activeCredit += credit.amount
				}
			}
			// The grant rows already include the refund, so check the resulting balance.
			if activeCredit > 0 {
				totals, err := readWalletTotals(ctx, tx, owner, code, at)
				if err != nil {
					return nil, err
				}
				if int64(totals.Available)+int64(totals.Reserved) > billingMaxBalance {
					return nil, billingBalanceLimit
				}
			}
			entry, err = writeBillingEntry(ctx, tx, owner, "reversal", &r.account.ID, at, credits)
			if err != nil {
				return nil, err
			}
			if _, err := tx.Exec(ctx, "INSERT INTO billing_reversals(charge_id,entry_id) VALUES($1,$2)", id, entry); err != nil {
				return nil, err
			}
			if err := expireBillingGrants(ctx, tx, owner, at); err != nil {
				return nil, err
			}
			if err := appendEvent(ctx, tx, owner, "billing.updated", object{"id": requestID}); err != nil {
				return nil, err
			}
			err = audit(ctx, tx, r.account.ID, r.id, "billing.charge.reverse", id, "success", object{"entryId": entry}, &reason)
			return object{"entryId": entry}, err
		})
		return out, err
	})
	if err != nil {
		return err
	}
	return r.json(200, result)
}
