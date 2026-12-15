package backend

import (
	"context"
	"encoding/json"
	"errors"
	"testing"

	"github.com/google/uuid"
)

func TestBillingPriceSourceSelection(t *testing.T) {
	ctx := context.Background()
	db := integrationDB(t)
	t.Setenv("BILLING_CURRENCY", "CNY")
	m := modelConfig{db: db, ready: true}
	actor := "owner"
	providers := []provider{
		{ID: "llmHost", Protocol: "openai-compatible", BaseURL: "https://host.test/v1",
			Models: []providerModel{{ID: "flash", Name: "Flash", UpstreamModel: "flash"}}},
		{ID: "lucoo", Protocol: "openai-compatible", BaseURL: "https://lucoo.test/v1",
			Models: []providerModel{{ID: "flash", Name: "Flash", UpstreamModel: "flash"}}},
	}
	version := uuid.NewString()
	if _, err := db.Exec(ctx, "INSERT INTO accounts(id,role) VALUES($1,'owner')", actor); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(ctx, "INSERT INTO model_config_draft(revision,providers) VALUES(1,$1)", providers); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(ctx, "INSERT INTO model_config_versions(id,providers,published_by,reason) VALUES($1,$2,'owner','test')", version, providers); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(ctx, "INSERT INTO model_config_active(version_id) VALUES($1)", version); err != nil {
		t.Fatal(err)
	}

	var catalog map[string]catalogProvider
	if err := json.Unmarshal([]byte(`{
		"first":{"models":{"flash":{"cost":{"input":0.25,"cache_read":0.025,"output":1}}}},
		"second":{"models":{"flash":{"cost":{"input":0.5,"output":2}}}},
		"third":{"models":{"third/flash":{"cost":{"input":1,"output":3}}}}
	}`), &catalog); err != nil {
		t.Fatal(err)
	}
	sync := func() {
		t.Helper()
		run, err := m.claimPriceSync(ctx, &actor)
		if err != nil {
			t.Fatal(err)
		}
		if err := m.finishPriceSync(ctx, run, catalog, "", nil); err != nil {
			t.Fatal(err)
		}
	}
	latest := func() []syncedPrice {
		t.Helper()
		req, response := billingOperationRequest("GET", "/", "", "", actor, "")
		if err := m.getPriceSync(req); err != nil {
			t.Fatal(err)
		}
		var state struct{ Latest priceSyncRun }
		if err := json.Unmarshal(response.Body.Bytes(), &state); err != nil {
			t.Fatal(err)
		}
		if len(state.Latest.Models) != 2 {
			t.Fatalf("unexpected latest sync: %+v", state.Latest.Models)
		}
		return state.Latest.Models
	}
	selectSource := func(choiceID, caller, provider, model string) error {
		body, err := json.Marshal(object{"choiceId": choiceID, "providerId": provider, "modelId": model})
		if err != nil {
			t.Fatal(err)
		}
		req, _ := billingOperationRequest("PUT", "/", string(body), "", caller, "")
		return m.selectPriceSource(req)
	}

	sync()
	rows := latest()
	host, lucoo := rows[0], rows[1]
	if host.Failure != "CATALOG_MODEL_AMBIGUOUS" || host.Price != nil || len(host.Options) != 3 ||
		host.Options[0].Price.Input != "1.500000" || lucoo.Failure != "CATALOG_MODEL_AMBIGUOUS" {
		t.Fatalf("unexpected alternatives: %+v", rows)
	}
	if err := selectSource(host.ChoiceID, actor, "second", "other-model"); !errors.Is(err, modelInvalid) {
		t.Fatalf("unlisted selection accepted: %v", err)
	}
	if err := selectSource(host.ChoiceID, actor, "first", "flash"); err != nil {
		t.Fatal(err)
	}
	if err := selectSource(lucoo.ChoiceID, actor, "third", "third/flash"); err != nil {
		t.Fatal(err)
	}
	if rows := latest(); rows[0].SelectedSource == nil || rows[0].SelectedSource.ProviderID != "first" ||
		rows[1].SelectedSource == nil || rows[1].SelectedSource.ProviderID != "third" {
		t.Fatalf("saved choices missing after reload: %+v", rows)
	}
	sync()
	if rows := latest(); rows[0].Failure != "" || rows[0].Price.Input != "1.500000" ||
		rows[1].Failure != "" || rows[1].Price.Input != "6.000000" {
		t.Fatalf("unexpected synced prices: %+v", rows)
	}
	if err := selectSource(host.ChoiceID, actor, "second", "flash"); !errors.Is(err, modelRevisionConflict) {
		t.Fatalf("stale selection accepted: %v", err)
	}
	delete(catalog, "first")
	sync()
	rows = latest()
	if rows[0].Failure != "CATALOG_SOURCE_MISSING" || rows[0].Price == nil || rows[0].Price.Input != "1.500000" {
		t.Fatalf("missing source lost previous price: %+v", rows[0])
	}
	if err := selectSource(rows[0].ChoiceID, actor, "", ""); err != nil {
		t.Fatal(err)
	}
	if latest()[0].SelectedSource != nil {
		t.Fatal("auto matching was not restored")
	}
}
