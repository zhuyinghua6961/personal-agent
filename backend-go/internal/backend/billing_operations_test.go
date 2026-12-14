package backend

import (
	"context"
	"encoding/json"
	"errors"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

func billingOperationRequest(method, path, body, id, actor, key string) (*request, *httptest.ResponseRecorder) {
	httpRequest := withTestID(httptest.NewRequest(method, path, strings.NewReader(body)), id)
	httpRequest.Header.Set("Content-Type", "application/json")
	httpRequest.Header.Set("Idempotency-Key", key)
	response := httptest.NewRecorder()
	return &request{Request: httpRequest, ResponseWriter: response, id: uuid.NewString(), account: account{ID: actor, Role: "owner"}}, response
}

func TestBillingCatalogSynchronizesAllConfiguredModels(t *testing.T) {
	ctx := context.Background()
	db := integrationDB(t)
	t.Setenv("BILLING_CURRENCY", "CNY")
	t.Setenv("BILLING_METERING_MODE", "")
	t.Setenv("BILLING_METERING_TOKEN", "shared-test-billing-token-distinct-123")
	t.Setenv("BILLING_METERING_ACCOUNTS", "")
	t.Setenv("BILLING_METERING_ROLLOUT_PERCENT", "")
	if billingPhase("customer") != "live" || validateBillingMetering("CNY") != nil {
		t.Fatal("configured CNY wallet must default to live billing for priced models")
	}
	m := modelConfig{db: db, ready: true}
	actor := "owner"
	previousVersion := uuid.NewString()
	existing := &billingPrice{"CNY", "uncached", "1", "0", "0", "2"}
	active := []provider{{ID: "gateway", Protocol: "openai-compatible", BaseURL: "https://gateway.test/v1", Models: []providerModel{
		{ID: "known", Name: "Known", UpstreamModel: "model-v1", BillingPrice: existing},
		{ID: "unknown", Name: "Unknown", UpstreamModel: "unknown", BillingPrice: existing},
		{ID: "ambiguous", Name: "Ambiguous", UpstreamModel: "alias"},
	}}}
	draft := []provider{{ID: "gateway", Protocol: "openai-compatible", BaseURL: "https://gateway.test/v1", Models: append(append([]providerModel{}, active[0].Models...),
		providerModel{ID: "draft-only", Name: "Draft", UpstreamModel: "new-v1"})}}
	if _, err := db.Exec(ctx, "INSERT INTO accounts(id,role) VALUES($1,'owner'),('customer','user')", actor); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(ctx, "INSERT INTO model_config_draft(revision,providers) VALUES(1,$1)", draft); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(ctx, "INSERT INTO model_config_versions(id,providers,published_by,reason) VALUES($1,$2,'owner','test')", previousVersion, active); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(ctx, "INSERT INTO model_config_active(version_id) VALUES($1)", previousVersion); err != nil {
		t.Fatal(err)
	}
	sourceID := uuid.NewString()
	if err := pgx.BeginFunc(ctx, db, func(tx pgx.Tx) error {
		return registerMeteredRequest(ctx, tx, "web", sourceID, "customer", "gateway/known", "live", nil, &previousVersion, nil)
	}); err != nil {
		t.Fatal(err)
	}
	settings, _ := billingOperationRequest("PUT", "/", `{"revision":2,"automatic":true,"hours":24}`, "", actor, "")
	if err := m.savePriceSync(settings); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(ctx, "UPDATE billing_price_sync_settings SET next_at=clock_timestamp() WHERE singleton"); err != nil {
		t.Fatal(err)
	}
	run, err := m.claimPriceSync(ctx, nil)
	if err != nil || run == "" {
		t.Fatalf("automatic run %q: %v", run, err)
	}
	if _, err := m.claimPriceSync(ctx, &actor); !errors.Is(err, priceSyncBusy) {
		t.Fatalf("manual run must reuse the same lease: %v", err)
	}
	var catalog map[string]catalogProvider
	const fixture = `{
		"lab":{"models":{"model-v1":{"cost":{"input":2,"output":8,"reasoning":8,"cache_read":0.5}},"new-v1":{"cost":{"input":1,"output":2}}}},
		"other":{"models":{"model-v1":{"canonical_model_id":"lab/model-v1"},"alias":{"cost":{"input":3,"output":9}}}},
		"another":{"models":{"alias":{"cost":{"input":4,"output":10}}}}
	}`
	if err := json.Unmarshal([]byte(fixture), &catalog); err != nil {
		t.Fatal(err)
	}
	if err := m.finishPriceSync(ctx, run, catalog, "digest", nil); err != nil {
		t.Fatal(err)
	}
	version, err := activeVersion(ctx, db)
	if err != nil || version == nil || *version == previousVersion {
		t.Fatalf("pricing was not activated: %v %v", version, err)
	}
	priced, err := modelVersion(ctx, db, *version)
	if err != nil {
		t.Fatal(err)
	}
	models := priced[0].Models
	if len(models) != 3 || models[0].BillingPrice.Input != "12.000000" || models[0].BillingPrice.CacheRead != "3.000000" ||
		models[1].BillingPrice.Input != "1" || models[2].BillingPrice != nil {
		t.Fatalf("unexpected applied prices: %+v", models)
	}
	var oldInput int64
	if err := db.QueryRow(ctx, "SELECT prices[1] FROM billing_requests WHERE source_id=$1", sourceID).Scan(&oldInput); err != nil || oldInput != 1_000_000 {
		t.Fatalf("in-flight price changed: %d %v", oldInput, err)
	}
	rev, storedDraft, err := readDraft(ctx, db, false)
	if err != nil || rev != 2 || storedDraft[0].Models[3].BillingPrice.Output != "12.000000" {
		t.Fatalf("draft price missing: %d %v", rev, err)
	}
	prices, err := readSyncedModelPrices(ctx, db, priced, storedDraft)
	if err != nil || prices["active"].(map[string]syncedPrice)["gateway/ambiguous"].Failure != "CATALOG_MODEL_AMBIGUOUS" ||
		len(prices["draft"].(map[string]syncedPrice)) != 4 {
		t.Fatalf("missing sync details: %+v %v", prices, err)
	}
	for _, fetchErr := range []error{nil, errors.New("catalog offline")} {
		id, err := m.claimPriceSync(ctx, &actor)
		if err != nil {
			t.Fatal(err)
		}
		if err := m.finishPriceSync(ctx, id, catalog, "digest", fetchErr); err != nil {
			t.Fatal(err)
		}
		current, err := activeVersion(ctx, db)
		if err != nil || current == nil || *current != *version {
			t.Fatalf("identical or failed sync published another version: %v %v", current, err)
		}
	}
}

func TestBillingHistoryAndReversal(t *testing.T) {
	db := integrationDB(t)
	ctx := context.Background()
	const owner, customer, stranger = "owner", "buyer", "other"
	id := uuid.NewString()
	service := Service{db: db, billing: &billingConfig{currency: "CNY"}}
	if _, err := db.Exec(ctx, "INSERT INTO accounts(id,role) VALUES('buyer','user'),('other','user'),('owner','owner')"); err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	at := now.Add(-48 * time.Hour)
	var charge string
	if err := pgx.BeginFunc(ctx, db, func(tx pgx.Tx) error {
		if _, err := lockBillingWallet(ctx, tx, customer, "CNY"); err != nil {
			return err
		}
		expiry := now.Add(-time.Hour)
		grant, _, err := creditBillingWallet(ctx, tx, customer, "CNY", "grant", nil, 1_000_000, at, &expiry)
		if err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, "UPDATE billing_grants SET remaining=997500 WHERE id=$1", grant); err != nil {
			return err
		}
		charge, err = writeBillingEntry(ctx, tx, customer, "charge", nil, at, []billingAllocation{{grant, -2500}})
		if err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `INSERT INTO billing_requests(id,channel,source_id,account_id,model_version,model_id,provider_id,upstream_model,
			currency,phase,prices,usage_format,state,reserve,charged,calculated,ledger_id,created_at,settled_at)
			VALUES($1,'web',$1,$2,gen_random_uuid(),'mock/chat','mock','chat','CNY','live','{2000000,500000,0,8000000}',
				'cache-read','charged',3000,2500,2500,$3,$4,$4)`, id, customer, charge, at)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(ctx, `INSERT INTO billing_usage_events(request_id,payload,received_at)
		VALUES($1,'{"status":"completed","final":true,"inputTokens":1000,"outputTokens":100,"cacheHitTokens":200}',$2)`, id, at); err != nil {
		t.Fatal(err)
	}
	detail, res := billingOperationRequest("GET", "/", "", id, customer, "")
	if err := service.getBillingHistoryDetail(false)(detail); err != nil || !strings.Contains(res.Body.String(), `"counts":[800,200,0,100]`) {
		t.Fatalf("detail: %v %s", err, res.Body.String())
	}
	forbiddenReq, _ := billingOperationRequest("GET", "/", "", id, stranger, "")
	if err := service.getBillingHistoryDetail(false)(forbiddenReq); !errors.Is(err, notFound) {
		t.Fatalf("foreign account: %v", err)
	}
	for _, key := range []string{"reverse", "reverse", "another-key"} {
		r, res := billingOperationRequest("POST", "/", `{"reason":"refund"}`, charge, owner, key)
		if err := service.reverseBillingCharge(r); err != nil {
			t.Fatalf("reversal: %v %s", err, res.Body.String())
		}
	}
	var grants, reversals int
	if err := db.QueryRow(ctx, `SELECT (SELECT sum(remaining) FROM billing_grants),(SELECT count(*) FROM billing_reversals)`).Scan(&grants, &reversals); err != nil || grants != 0 || reversals != 1 {
		t.Fatalf("expired refund: %d %d %v", grants, reversals, err)
	}
	user, res := billingOperationRequest("GET", "/?timezone=Asia%2FShanghai", "", id, customer, "")
	if err := service.billingHistory(false)(user); err != nil || !strings.Contains(res.Body.String(), `"reversed":"0.002500"`) || strings.Contains(res.Body.String(), "costUsd") {
		t.Fatalf("usage: %v %s", err, res.Body.String())
	}
	csv, res := billingOperationRequest("GET", "/?format=csv&group=model", "", id, owner, "")
	if err := service.billingHistory(true)(csv); err != nil || !strings.Contains(res.Body.String(), "mock/chat,1,0.002500,0.002500") {
		t.Fatalf("CSV: %v %s", err, res.Body.String())
	}
}
