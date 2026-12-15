package backend

import (
	"context"
	"fmt"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
)

func TestBillingStableRollout(t *testing.T) {
	t.Setenv("BILLING_METERING_MODE", "live")
	t.Setenv("BILLING_METERING_ACCOUNTS", "pilot")
	t.Setenv("BILLING_METERING_ROLLOUT_PERCENT", "5")
	var first []string
	for i := range 1000 {
		id := fmt.Sprintf("account-%d", i)
		if billingPhase(id) == "live" {
			first = append(first, id)
		}
	}
	if len(first) == 0 || len(first) == 1000 || billingPhase("pilot") != "live" {
		t.Fatal("5% rollout should include a subset and the allowlisted account")
	}
	t.Setenv("BILLING_METERING_ROLLOUT_PERCENT", "25")
	for _, id := range first {
		if billingPhase(id) != "live" {
			t.Fatalf("increasing rollout excluded %s", id)
		}
	}
	t.Setenv("BILLING_METERING_ROLLOUT_PERCENT", "100")
	if billingPhase("outside") != "live" {
		t.Fatal("100% rollout should include all accounts")
	}
	t.Setenv("BILLING_METERING_ROLLOUT_PERCENT", "101")
	if _, ok := billingRolloutPercent(); ok {
		t.Fatal("rollout accepted a value above 100%")
	}
}

func TestBillingIntegrityLifecycle(t *testing.T) {
	db := integrationDB(t)
	ctx := context.Background()
	s := Service{db: db}
	var grant string
	if _, err := db.Exec(ctx, "INSERT INTO accounts(id) VALUES ('account')"); err != nil {
		t.Fatal(err)
	}
	if err := pgx.BeginFunc(ctx, db, func(tx pgx.Tx) error {
		if _, err := lockBillingWallet(ctx, tx, "account", "CNY"); err != nil {
			return err
		}
		var err error
		grant, _, err = creditBillingWallet(ctx, tx, "account", "CNY", "grant", nil, 100, time.Now(), nil)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	sweep := func(wantOpened int) {
		t.Helper()
		if _, err := db.Exec(ctx, "UPDATE billing_integrity_cursor SET last_checked_at=NULL"); err != nil {
			t.Fatal(err)
		}
		opened, err := s.checkBillingIntegrity(ctx)
		if err != nil || len(opened) != wantOpened {
			t.Fatalf("opened %v: %v", opened, err)
		}
	}
	sweep(0)
	if _, err := db.Exec(ctx, "UPDATE billing_grants SET remaining=90,reserved=10 WHERE id=$1", grant); err != nil {
		t.Fatal(err)
	}
	sweep(1)
	sweep(0)
	var balance, holds bool
	if err := db.QueryRow(ctx, "SELECT balance_mismatch,hold_mismatch FROM billing_integrity_alerts WHERE grant_id=$1", grant).Scan(&balance, &holds); err != nil || !balance || !holds {
		t.Fatalf("missing integrity evidence: %v %v %v", balance, holds, err)
	}
	if _, err := db.Exec(ctx, "UPDATE billing_grants SET remaining=100,reserved=0 WHERE id=$1", grant); err != nil {
		t.Fatal(err)
	}
	sweep(0)
	var count int
	if err := db.QueryRow(ctx, "SELECT count(*) FROM billing_integrity_alerts").Scan(&count); err != nil || count != 0 {
		t.Fatalf("resolved alert remains open: %d %v", count, err)
	}
}
