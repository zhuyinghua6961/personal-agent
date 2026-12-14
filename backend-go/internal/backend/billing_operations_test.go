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

func TestBillingCatalogCandidates(t *testing.T) {
	ctx := context.Background()
	db := integrationDB(t)
	t.Setenv("BILLING_CURRENCY", "CNY")
	m := modelConfig{db: db, ready: true}
	actor := "owner"
	modelID := "gateway/model"
	providers := []provider{{ID: "gateway", Models: []providerModel{{ID: "model", UpstreamModel: "gateway-model"}}}}
	if _, err := db.Exec(ctx, "INSERT INTO accounts(id,role) VALUES('owner','owner')"); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(ctx, "INSERT INTO model_config_draft(revision,providers) VALUES(1,$1)", providers); err != nil {
		t.Fatal(err)
	}
	settings, _ := billingOperationRequest("PUT", "/", "{\"revision\":1,\"config\":{\"hours\":24,\"automatic\":true,\"usdRate\":\"7.25\",\"mappings\":{\"gateway/model\":{\"providerId\":\"openai\",\"modelId\":\"test\",\"usageFormat\":\"cache-read\",\"automatic\":true}}}}", "", actor, "")
	if err := m.savePriceSync(settings); err != nil {
		t.Fatal(err)
	}
	automatic, err := m.claimPriceSync(ctx, nil, nil)
	if err != nil || automatic.ID == "" {
		t.Fatalf("automatic claim: %+v %v", automatic, err)
	}
	if _, err := m.claimPriceSync(ctx, &actor, []string{modelID}); !errors.Is(err, priceSyncBusy) {
		t.Fatalf("lease: %v", err)
	}
	var catalog map[string]catalogProvider
	if err := json.Unmarshal([]byte(`{"openai":{"models":{"test":{"cost":{"input":2,"output":8,"cache_read":0.5}}}}}`), &catalog); err != nil {
		t.Fatal(err)
	}
	if err := m.finishPriceSync(ctx, automatic, catalog, "digest", nil); err != nil {
		t.Fatal(err)
	}
	var candidateID string
	var candidate priceCandidate
	if err := db.QueryRow(ctx, "SELECT id,details FROM billing_price_candidates").Scan(&candidateID, &candidate); err != nil {
		t.Fatal(err)
	}
	if candidate.Price == nil || candidate.Price.Input != "14.500000" || candidate.Price.CacheRead != "3.625000" || candidate.Price.CacheWrite != "0.000000" {
		t.Fatalf("unexpected conversion: %+v", candidate)
	}
	manual, err := m.claimPriceSync(ctx, &actor, []string{modelID})
	if err != nil {
		t.Fatal(err)
	}
	if err := m.finishPriceSync(ctx, manual, catalog, "digest", nil); err != nil {
		t.Fatal(err)
	}
	var latest string
	if err := db.QueryRow(ctx, "SELECT id FROM billing_price_candidates").Scan(&latest); err != nil || latest != candidateID {
		t.Fatalf("duplicate candidate %s: %v", latest, err)
	}
	manual, err = m.claimPriceSync(ctx, &actor, []string{modelID})
	if err != nil {
		t.Fatal(err)
	}
	if err := m.finishPriceSync(ctx, manual, nil, "", errors.New("catalog offline")); err != nil {
		t.Fatal(err)
	}
	makeApply := func(revision string) *request {
		req, _ := billingOperationRequest("POST", "/", `{"revision":`+revision+`,"candidateIds":["`+candidateID+`"]}`, "", actor, "apply")
		return req
	}
	if err := m.applyCatalogPrices(makeApply("2")); !errors.Is(err, modelRevisionConflict) {
		t.Fatalf("stale draft: %v", err)
	}
	for range 2 {
		if err := m.applyCatalogPrices(makeApply("1")); err != nil {
			t.Fatal(err)
		}
	}
	revision, draft, err := readDraft(ctx, db, false)
	if err != nil || revision != 2 || draft[0].Models[0].BillingPrice.Output != "58.000000" {
		t.Fatalf("applied draft: %d %+v %v", revision, draft, err)
	}
	draft[0].Models[0].UpstreamModel = "changed-route"
	if _, err := replaceDraft(ctx, db, draft); err != nil {
		t.Fatal(err)
	}
	manual, err = m.claimPriceSync(ctx, &actor, []string{modelID})
	if err != nil {
		t.Fatal(err)
	}
	if err := m.finishPriceSync(ctx, manual, catalog, "digest", nil); err != nil {
		t.Fatal(err)
	}
	var blockedRoute priceCandidate
	if err := db.QueryRow(ctx, "SELECT details FROM billing_price_candidates").Scan(&blockedRoute); err != nil ||
		blockedRoute.Price != nil || blockedRoute.Failure != "DRAFT_MODEL_ROUTE_CHANGED" {
		t.Fatalf("catalog mapping survived upstream change: %+v %v", blockedRoute, err)
	}
	cost := map[string]json.RawMessage{"input": json.RawMessage("0.01"), "output": json.RawMessage("1")}
	if blocked := importedPrice(cost, candidate.Source, "CNY", "7.25", nil); blocked.Price != nil || blocked.Failure != "PRICE_MISSING" {
		t.Fatalf("required cache price: %+v", blocked)
	}
	cost["tiers"] = json.RawMessage("[]")
	if blocked := importedPrice(cost, candidate.Source, "CNY", "7.25", nil); blocked.Price != nil || blocked.Failure != "COMPLEX_PRICE" {
		t.Fatalf("tiered price: %+v", blocked)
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
