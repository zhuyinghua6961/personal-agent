package backend

import (
	"context"
	"fmt"
	"os"
	"time"

	"github.com/jackc/pgx/v5"
)

const openBillingRequests = "state IN ('pending','reserved','waiting')"

func ensureBillingDrainConfig(ctx context.Context, db database, keepCurrency bool) error {
	if os.Getenv("BILLING_METERING_TOKEN") != "" && (!keepCurrency || billingCurrency() != "") {
		return nil
	}
	var open bool
	if err := db.QueryRow(ctx, "SELECT EXISTS(SELECT 1 FROM billing_requests WHERE "+openBillingRequests+")").Scan(&open); err != nil {
		return fmt.Errorf("check unsettled billing requests: %w", err)
	}
	if open {
		return fmt.Errorf("unsettled billing requests require the existing metering token and API currency until settlement drains")
	}
	return nil
}

type billingBacklog struct {
	Phase  string    `json:"phase"`
	Open   int64     `json:"open"`
	Due    int64     `json:"due"`
	Oldest time.Time `json:"oldest"`
	Held   string    `json:"held"`
}

func (s *Service) getBillingPilotStatus(r *request) error {
	ctx := r.Context()
	mode := billingMode()
	configured := billingPilotAccounts()
	status, err := transaction(ctx, s.db, snapshot, func(tx pgx.Tx) (object, error) {
		active := make([]string, 0)
		if len(configured) != 0 {
			var err error
			active, err = queryRows(ctx, tx, "SELECT id FROM accounts WHERE id=ANY($1) AND status='active' ORDER BY id",
				func(row rowScanner) (string, error) {
					var id string
					err := row.Scan(&id)
					return id, err
				}, configured)
			if err != nil {
				return nil, err
			}
		}
		backlog, err := queryRows(ctx, tx, `SELECT phase,count(*),
			count(*) FILTER (WHERE next_check<=transaction_timestamp()),min(created_at),
			(coalesce(sum(reserve) FILTER (WHERE phase='live'),0)*0.000001)::text
			FROM billing_requests WHERE `+openBillingRequests+` GROUP BY phase ORDER BY phase`, func(row rowScanner) (billingBacklog, error) {
			var item billingBacklog
			err := row.Scan(&item.Phase, &item.Open, &item.Due, &item.Oldest, &item.Held)
			return item, err
		})
		if err != nil {
			return nil, err
		}
		var control billingLiveControl
		var checkedAt *time.Time
		var alertCount int64
		err = tx.QueryRow(ctx, `SELECT c.paused,c.revision,i.last_checked_at,(SELECT count(*) FROM billing_integrity_alerts)
			FROM billing_live_control c CROSS JOIN billing_integrity_cursor i`).Scan(&control.Paused, &control.Revision, &checkedAt, &alertCount)
		if err != nil {
			return nil, err
		}
		alerts, err := queryRows(ctx, tx, `SELECT a.grant_id,g.account_id,a.first_seen_at,a.balance_mismatch,a.hold_mismatch
			FROM billing_integrity_alerts a JOIN billing_grants g ON g.id=a.grant_id ORDER BY a.first_seen_at,a.grant_id LIMIT 20`,
			func(row rowScanner) (billingIntegrityAlert, error) {
				var item billingIntegrityAlert
				err := row.Scan(&item.GrantID, &item.AccountID, &item.FirstSeenAt, &item.BalanceMismatch, &item.HoldMismatch)
				return item, err
			})
		effectiveMode := mode
		if mode == "live" && control.Paused {
			effectiveMode = "off"
		}
		percent, _ := billingRolloutPercent()
		return object{"mode": effectiveMode, "configuredMode": mode, "currency": billingCurrency(), "control": control,
			"rolloutPercent": percent, "configuredAccountIds": configured, "activeAccountIds": active, "backlog": backlog,
			"integrity": object{"lastCheckedAt": checkedAt, "alertCount": alertCount, "alerts": alerts}}, err
	})
	if err != nil {
		return err
	}
	r.ResponseWriter.Header().Set("Cache-Control", "no-store")
	return r.json(200, status)
}
