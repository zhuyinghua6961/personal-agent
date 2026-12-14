package backend

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

func TestBillingPilotSwitchAndDrain(t *testing.T) {
	db := integrationDB(t)
	ctx := context.Background()
	const pilot, outside = "pilot", "outside"
	const token = "separate-pilot-metering-test-token-000"
	t.Setenv("BILLING_CURRENCY", "CNY")
	t.Setenv("BILLING_METERING_ROLLOUT_PERCENT", "")
	t.Setenv("BILLING_METERING_MODE", "live")
	t.Setenv("BILLING_METERING_TOKEN", token)
	t.Setenv("BILLING_METERING_ACCOUNTS", " , , ")
	if err := validateBillingMetering("CNY"); err == nil {
		t.Fatal("live mode accepted an empty allowlist")
	}
	t.Setenv("BILLING_METERING_ACCOUNTS", " pilot, ,pilot, state-check ")
	version := uuid.NewString()
	providers := []provider{{ID: "mock", Protocol: "openai-compatible", Models: []providerModel{{
		ID: "chat", UpstreamModel: "chat", BillingPrice: &billingPrice{"CNY", "cache-read", "2", "0.5", "0", "8"},
	}}}}
	if _, err := db.Exec(ctx, "INSERT INTO accounts(id,role) VALUES ($1,'owner'),($2,'user')", pilot, outside); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(ctx, "INSERT INTO model_config_versions(id,providers,published_by,reason) VALUES($1,$2,'test','test')", version, providers); err != nil {
		t.Fatal(err)
	}
	if err := pgx.BeginFunc(ctx, db, func(tx pgx.Tx) error {
		if _, err := lockBillingWallet(ctx, tx, pilot, "CNY"); err != nil {
			return err
		}
		_, _, err := creditBillingWallet(ctx, tx, pilot, "CNY", "grant", nil, 1_000_000, time.Now(), nil)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	s := Service{db: db, billing: &billingConfig{currency: "CNY"}}
	register := func(channel, account string) string {
		t.Helper()
		source := uuid.NewString()
		var turnID *string
		if channel != "qq" {
			turnID = &source
		}
		deadline := time.Now().Add(time.Hour)
		if err := pgx.BeginFunc(ctx, db, func(tx pgx.Tx) error {
			phase, err := newBillingPhase(ctx, tx, account, true)
			if err != nil {
				return err
			}
			return registerMeteredRequest(ctx, tx, channel, source, account, "mock/chat", phase, turnID, &version, &deadline)
		}); err != nil {
			t.Fatal(err)
		}
		return source
	}
	prepare := func(channel, source string) string {
		t.Helper()
		id, err := reserveMeteredRequest(ctx, db, channel, source, 4000, 500, time.Now().Add(time.Minute))
		if err != nil || id == "" {
			t.Fatalf("prepare %s: %s %v", channel, id, err)
		}
		req, _ := billingOperationRequest("POST", "/", fmt.Sprintf(`{"modelVersion":%q,"modelId":"mock/chat","providerId":"mock","upstreamModel":"chat"}`, version), id, pilot, "")
		if err := s.startBillingAttempt(req); err != nil {
			t.Fatal(err)
		}
		return id
	}
	complete := func(channel, source, attempt string) {
		t.Helper()
		req, _ := billingOperationRequest("PUT", "/", `{"status":"completed","final":true,"inputTokens":1000,"cacheHitTokens":200,"outputTokens":100}`, attempt, pilot, "")
		if err := s.receiveBillingUsage(req); err != nil {
			t.Fatal(err)
		}
		if err := pgx.BeginFunc(ctx, db, func(tx pgx.Tx) error {
			return markBillingDelivery(ctx, tx, channel, source, "delivered", "")
		}); err != nil {
			t.Fatal(err)
		}
	}
	assertReport := func(path, want string) {
		t.Helper()
		req, res := billingOperationRequest("GET", path, "", "", pilot, "")
		if err := s.billingHistory(true)(req); err != nil || !strings.Contains(res.Body.String(), want) {
			t.Fatalf("report %s: %v %s", path, err, res.Body.String())
		}
	}

	t.Setenv("BILLING_METERING_MODE", "off")
	register("web", pilot)
	t.Setenv("BILLING_METERING_MODE", "shadow")
	channels := []string{"web", "qq", "scheduled"}
	for _, channel := range channels {
		source := register(channel, outside)
		complete(channel, source, prepare(channel, source))
	}
	t.Setenv("BILLING_METERING_MODE", "live")
	for _, channel := range channels {
		register(channel, outside)
	}
	if err := s.settleMeteringDue(ctx); err != nil {
		t.Fatal(err)
	}
	assertReport("/?phase=shadow&format=csv&group=model&accountId=outside", "mock/chat,3,0.000000,0.000000,0.007500")
	assertReport("/?phase=live", `"items":[]`)
	req, res := billingOperationRequest("GET", "/", "", "", outside, "")
	if err := s.billingHistory(false)(req); err != nil || !strings.Contains(res.Body.String(), `"items":[]`) {
		t.Fatalf("shadow visible to account: %v %s", err, res.Body.String())
	}

	sources := make([]string, len(channels))
	attempts := make([]string, len(channels))
	for i, channel := range channels {
		sources[i] = register(channel, pilot)
		attempts[i] = prepare(channel, sources[i])
	}
	switchLive := func(body, key string) error {
		req, _ := billingOperationRequest("PUT", "/", body, "", pilot, key)
		return s.setBillingLiveControl(req)
	}
	pause := `{"paused":true,"expectedRevision":1,"reason":"暂停试点"}`
	for range 2 {
		if err := switchLive(pause, "pause"); err != nil {
			t.Fatal(err)
		}
	}
	if err := switchLive(`{"paused":false,"expectedRevision":1,"reason":"过期修订"}`, "stale"); !errors.Is(err, billingControlConflict) {
		t.Fatalf("stale billing control: %v", err)
	}
	for _, channel := range channels {
		register(channel, pilot)
	}
	req, res = billingOperationRequest("GET", "/", "", "", pilot, "")
	if err := s.getBillingPilotStatus(req); err != nil {
		t.Fatal(err)
	}
	var status struct {
		Mode                 string
		ConfiguredMode       string
		Control              billingLiveControl
		Backlog              []billingBacklog
		ConfiguredAccountIDs []string
		ActiveAccountIDs     []string
	}
	if err := json.Unmarshal(res.Body.Bytes(), &status); err != nil || status.Mode != "off" || status.ConfiguredMode != "live" || !status.Control.Paused || status.Control.Revision != 2 || len(status.Backlog) != 1 ||
		status.Backlog[0].Open != 3 || status.Backlog[0].Held != "0.036000" || len(status.ConfiguredAccountIDs) != 2 ||
		len(status.ActiveAccountIDs) != 1 || status.ActiveAccountIDs[0] != pilot {
		t.Fatalf("pause status: %+v %v", status, err)
	}
	t.Setenv("BILLING_METERING_TOKEN", "")
	if ensureBillingDrainConfig(ctx, db, true) == nil || ensureBillingDrainConfig(ctx, db, false) == nil {
		t.Fatal("API or worker accepted removing the token with requests in flight")
	}
	t.Setenv("BILLING_METERING_TOKEN", token)
	for i, channel := range channels {
		complete(channel, sources[i], attempts[i])
	}
	for range 2 {
		if err := s.settleMeteringDue(ctx); err != nil {
			t.Fatal(err)
		}
	}
	assertReport("/?phase=live&format=csv&group=model&accountId=pilot", "mock/chat,3,0.007500,0.000000,0.007500")
	assertReport("/?phase=live&accountId=outside", `"items":[]`)
	wallet, err := readWalletTotals(ctx, db, pilot, "CNY", time.Now())
	if err != nil || wallet.Available != 992_500 || wallet.Reserved != 0 {
		t.Fatalf("settled wallet: %+v %v", wallet, err)
	}
	var count int
	if err := db.QueryRow(ctx, "SELECT count(*) FROM billing_requests").Scan(&count); err != nil || count != 6 {
		t.Fatalf("requests across pilot phases: %d %v", count, err)
	}
	if err := switchLive(`{"paused":false,"expectedRevision":2,"reason":"恢复试点"}`, "resume"); err != nil {
		t.Fatal(err)
	}
	if phase, err := newBillingPhase(ctx, db, pilot, false); err != nil || phase != "live" {
		t.Fatalf("new request after resume: %q %v", phase, err)
	}
	t.Setenv("BILLING_METERING_MODE", "off")
	t.Setenv("BILLING_METERING_TOKEN", "")
	if err := ensureBillingDrainConfig(ctx, db, true); err != nil {
		t.Fatal(err)
	}
}
