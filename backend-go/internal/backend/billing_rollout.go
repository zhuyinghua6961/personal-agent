package backend

import (
	"context"

	"github.com/jackc/pgx/v5"
)

type billingLiveControl struct {
	Paused   bool  `json:"paused"`
	Revision int64 `json:"revision"`
}

var billingControlConflict = problem(409, "REVISION_CONFLICT", "计费状态已更新，请重新确认")

func newBillingPhase(ctx context.Context, db database, account string, lock bool) (string, error) {
	phase := billingPhase(account)
	if phase != "live" {
		return phase, nil
	}
	query := "SELECT paused FROM billing_live_control WHERE singleton"
	if lock {
		// Keep the admission decision valid until the billing request commits.
		query += " FOR SHARE"
	}
	var paused bool
	if err := db.QueryRow(ctx, query).Scan(&paused); err != nil {
		return "", err
	}
	if paused {
		return "", nil
	}
	return phase, nil
}

func (s *Service) setBillingLiveControl(r *request) error {
	body, err := billingBody(r, "paused", "expectedRevision", "reason")
	if err != nil {
		return err
	}
	paused, ok := body["paused"].(bool)
	revision := integer(body["expectedRevision"], 1<<31-1)
	reason := trim(textValue(body["reason"]))
	if !ok || revision == 0 || !validText(reason, 500) || !wellFormedField(r.rawBody, "reason") ||
		!billingKeyPattern.MatchString(r.Request.Header.Get("Idempotency-Key")) {
		return invalid("请填写有效的计费状态、原因和提交键")
	}
	ctx := r.Context()
	result, err := asOwner(r, s.db, func(tx pgx.Tx) (object, error) {
		input := object{"paused": paused, "expectedRevision": revision, "reason": reason}
		out, _, err := billingAdminMutation(r, tx, "billing.live_control", input, func() (object, error) {
			var control billingLiveControl
			if err := tx.QueryRow(ctx, "SELECT paused,revision FROM billing_live_control WHERE singleton FOR UPDATE").Scan(&control.Paused, &control.Revision); err != nil {
				return nil, err
			}
			if control.Revision != revision {
				return nil, billingControlConflict
			}
			if control.Paused != paused {
				if err := tx.QueryRow(ctx, `UPDATE billing_live_control SET paused=$1,revision=revision+1
					WHERE singleton RETURNING revision`, paused).Scan(&control.Revision); err != nil {
					return nil, err
				}
				if err := audit(ctx, tx, r.account.ID, r.id, "billing.live_control", "billing", "success",
					object{"paused": paused, "revision": control.Revision}, &reason); err != nil {
					return nil, err
				}
			}
			return object{"paused": paused, "revision": control.Revision}, nil
		})
		return out, err
	})
	if err != nil {
		return err
	}
	return r.json(200, result)
}
