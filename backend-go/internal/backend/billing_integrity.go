package backend

import (
	"context"
	"errors"
	"log"
	"time"

	"github.com/jackc/pgx/v5"
	"personal-agent/backend-go/internal/timeouts"
)

type billingIntegrityAlert struct {
	GrantID         string    `json:"grantId"`
	AccountID       string    `json:"accountId"`
	FirstSeenAt     time.Time `json:"firstSeenAt"`
	BalanceMismatch bool      `json:"balanceMismatch"`
	HoldMismatch    bool      `json:"holdMismatch"`
}

func (s *Service) checkBillingIntegrity(ctx context.Context) ([]string, error) {
	return transaction(ctx, s.db, pgx.TxOptions{}, func(tx pgx.Tx) ([]string, error) {
		var cursor *string
		err := tx.QueryRow(ctx, `SELECT last_grant FROM billing_integrity_cursor WHERE singleton
			AND (last_checked_at IS NULL OR last_checked_at<=clock_timestamp()-interval '15 seconds')
			FOR UPDATE SKIP LOCKED`).Scan(&cursor)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, nil
		}
		if err != nil {
			return nil, err
		}
		// One statement compares the grant with its posted allocations and live holds in a single MVCC snapshot.
		type grantCheck struct {
			id            string
			balance, hold bool
		}
		grants, err := queryRows(ctx, tx, `SELECT g.id,
			g.remaining<>(SELECT coalesce(sum(a.amount),0) FROM billing_ledger_allocations a WHERE a.grant_id=g.id),
			g.reserved<>(SELECT coalesce(sum(h.amount),0) FROM billing_holds h
				JOIN billing_requests b ON b.id=h.request_id WHERE h.grant_id=g.id
				AND b.phase='live' AND b.state IN ('reserved','waiting'))
			FROM billing_grants g WHERE ($1::uuid IS NULL OR g.id>$1) ORDER BY g.id LIMIT 100`,
			func(row rowScanner) (grantCheck, error) {
				var item grantCheck
				err := row.Scan(&item.id, &item.balance, &item.hold)
				return item, err
			}, cursor)
		if err != nil {
			return nil, err
		}
		var opened []string
		for _, grant := range grants {
			if !grant.balance && !grant.hold {
				if _, err := tx.Exec(ctx, "DELETE FROM billing_integrity_alerts WHERE grant_id=$1", grant.id); err != nil {
					return nil, err
				}
				continue
			}
			tag, err := tx.Exec(ctx, `INSERT INTO billing_integrity_alerts(grant_id,first_seen_at,checked_at,balance_mismatch,hold_mismatch)
				VALUES($1,transaction_timestamp(),transaction_timestamp(),$2,$3)
				ON CONFLICT(grant_id) DO NOTHING`, grant.id, grant.balance, grant.hold)
			if err != nil {
				return nil, err
			}
			if tag.RowsAffected() > 0 {
				opened = append(opened, grant.id)
			} else if _, err := tx.Exec(ctx, `UPDATE billing_integrity_alerts SET checked_at=transaction_timestamp(),
				balance_mismatch=$2,hold_mismatch=$3 WHERE grant_id=$1`, grant.id, grant.balance, grant.hold); err != nil {
				return nil, err
			}
		}
		cursor = nil
		if len(grants) == 100 {
			cursor = &grants[len(grants)-1].id
		}
		_, err = tx.Exec(ctx, "UPDATE billing_integrity_cursor SET last_grant=$1,last_checked_at=clock_timestamp() WHERE singleton", cursor)
		return opened, err
	})
}

func (s *Service) MaintainBillingIntegrity(ctx context.Context) {
	if s.billing == nil {
		return
	}
	tick := time.NewTicker(15 * time.Second)
	defer tick.Stop()
	for {
		work, cancel := context.WithTimeout(ctx, timeouts.Current().Control)
		opened, err := s.checkBillingIntegrity(work)
		cancel()
		if err != nil && ctx.Err() == nil {
			log.Printf("billing_integrity_check_failed error_type=%T", err)
		}
		for _, id := range opened {
			log.Printf("billing_integrity_mismatch grant_id=%s", id)
		}
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		}
	}
}
