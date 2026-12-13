package backend

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

func TestBillingMeteringWeb(t *testing.T) {
	db := integrationDB(t)
	ctx := context.Background()
	const owner = "billed-web-account"
	const credential = "a-distinct-metering-token-for-the-test"
	t.Setenv("BILLING_METERING_MODE", "live")
	t.Setenv("BILLING_METERING_ACCOUNTS", owner)
	t.Setenv("BILLING_CURRENCY", "CNY")
	t.Setenv("BILLING_METERING_TOKEN", credential)
	if _, err := db.Exec(ctx, "INSERT INTO accounts(id) VALUES($1)", owner); err != nil {
		t.Fatal(err)
	}
	seed := func(version, input string) {
		t.Helper()
		providers := []provider{{ID: "mock", Protocol: "openai-compatible", Models: []providerModel{{
			ID: "chat", UpstreamModel: "chat", BillingPrice: &billingPrice{"CNY", "cache-read", input, "0.5", "0", "8"},
		}}}}
		if _, err := db.Exec(ctx, "INSERT INTO model_config_versions(id,providers,published_by,reason) VALUES($1,$2,'test','test')", version, providers); err != nil {
			t.Fatal(err)
		}
		if _, err := db.Exec(ctx, "INSERT INTO model_config_active(version_id) VALUES($1) ON CONFLICT(singleton) DO UPDATE SET version_id=EXCLUDED.version_id", version); err != nil {
			t.Fatal(err)
		}
	}
	first, second := uuid.NewString(), uuid.NewString()
	seed(first, "2")
	if err := pgx.BeginFunc(ctx, db, func(tx pgx.Tx) error {
		if _, err := lockBillingWallet(ctx, tx, owner, "CNY"); err != nil {
			return err
		}
		_, _, err := creditBillingWallet(ctx, tx, owner, "CNY", "grant", nil, 1_000_000, time.Now(), nil)
		return err
	}); err != nil {
		t.Fatal(err)
	}

	service := Service{db: db, auth: &authenticator{}, models: &modelConfig{db: db, ready: true}}
	handler := service.Handler()
	meter := func(method, path, body, token string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, path, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", "Bearer "+token)
		result := httptest.NewRecorder()
		handler.ServeHTTP(result, req)
		return result
	}
	var attempt string
	payload := `{"status":"completed","final":true,"inputTokens":1000,"cacheHitTokens":200,"outputTokens":100}`
	mock := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/internal/v1/models":
			_, _ = fmt.Fprint(w, `{"models":[{"id":"mock/chat","name":"Test","providerId":"mock","providerName":"Mock"}]}`)
		case "/internal/v1/llm/context":
			_, _ = fmt.Fprint(w, `{"contextWindow":8192,"outputReserve":512,"tokenizer":"utf8","upstreamModel":"chat","systemPrompt":"system","summaryPrompt":"summary"}`)
		case "/internal/v1/llm/stream":
			var input chatInput
			if err := json.NewDecoder(r.Body).Decode(&input); err != nil || input.BillingAttempt == "" || input.BillingPurpose != "metered" || input.Version == nil || *input.Version != first {
				t.Errorf("missing billing context or old quote: %+v (%v)", input, err)
				w.WriteHeader(400)
				return
			}
			attempt = input.BillingAttempt
			path := "/internal/v1/billing/attempts/" + attempt
			start := fmt.Sprintf(`{"modelVersion":%q,"modelId":"mock/chat","providerId":"mock","upstreamModel":"chat"}`, first)
			for _, check := range []struct {
				token  string
				status int
			}{{"no", 401}, {credential, 200}, {credential, 409}} {
				if report := meter("POST", path+"/start", start, check.token); report.Code != check.status {
					t.Errorf("start got %d want %d (%s)", report.Code, check.status, report.Body)
					w.WriteHeader(500)
					return
				}
			}
			if report := meter("PUT", path+"/usage", payload, credential); report.Code != 204 {
				t.Errorf("report got %d (%s)", report.Code, report.Body)
				w.WriteHeader(500)
				return
			}
			// Usage alone must never debit the wallet.
			if err := service.settleMeteringDue(ctx); err != nil {
				t.Error(err)
			}
			before, err := readWalletTotals(ctx, db, owner, "CNY", time.Now())
			if err != nil || before.Reserved <= 0 || before.Reserved+before.Available != 1_000_000 {
				t.Errorf("wallet moved before delivery: %+v (%v)", before, err)
			}
			w.Header().Set("Content-Type", "text/event-stream")
			_, _ = fmt.Fprint(w, "event: delta\ndata: {\"text\":\"metered answer\"}\n\nevent: done\ndata: {}\n\n")
		default:
			w.WriteHeader(404)
		}
	}))
	defer mock.Close()
	service.runtime = &runtimeClient{base: mock.URL, token: "runtime", timeout: 5 * time.Second}
	conversation := uuid.NewString()
	if _, err := db.Exec(ctx, "INSERT INTO conversations(id,account_id,title) VALUES($1,$2,'test')", conversation, owner); err != nil {
		t.Fatal(err)
	}
	submit := func(key, version string) error {
		body := fmt.Sprintf(`{"modelId":"mock/chat","content":"hello","billingQuoteVersion":%q}`, version)
		req := withTestID(httptest.NewRequest("POST", "/", strings.NewReader(body)), conversation)
		req.Header.Set("Idempotency-Key", key)
		req.Header.Set("Content-Type", "application/json")
		return service.enqueueTurn(&request{Request: req, ResponseWriter: httptest.NewRecorder(), id: uuid.NewString(), account: account{ID: owner}})
	}
	if err := submit("first", first); err != nil {
		t.Fatal(err)
	}
	seed(second, "6")
	if err := submit("first", first); err != nil {
		t.Fatalf("replay after update: %v", err)
	}
	claimed, err := claimTurn(ctx, db, turnLease())
	if err != nil || claimed.turn == nil {
		t.Fatalf("claim failed: %+v %v", claimed, err)
	}
	if err := generateTurn(ctx, db, service.runtime, nil, claimed.turn); err != nil {
		t.Fatal(err)
	}
	var conflict *billingPriceChanged
	if err := submit("new", first); !errors.As(err, &conflict) || conflict.quote.Version != second {
		t.Fatalf("expected updated quote: %v", err)
	}
	for range 2 {
		if err := service.settleMeteringDue(ctx); err != nil {
			t.Fatal(err)
		}
	}
	if report := meter("PUT", "/internal/v1/billing/attempts/"+attempt+"/usage", payload, credential); report.Code != 204 {
		t.Fatal(report.Code, report.Body)
	}
	if report := meter("PUT", "/internal/v1/billing/attempts/"+attempt+"/usage", strings.ReplaceAll(payload, "1000", "2000"), credential); report.Code != 409 {
		t.Fatal(report.Code, report.Body)
	}
	wallet, err := readWalletTotals(ctx, db, owner, "CNY", time.Now())
	if err != nil || wallet.Available != 997_500 || wallet.Reserved != 0 {
		t.Fatalf("wrong settled amount %+v (%v)", wallet, err)
	}
	var count int
	if err := db.QueryRow(ctx, "SELECT count(*) FROM billing_ledger_entries WHERE account_id=$1 AND amount=-2500 AND kind='charge'", owner).Scan(&count); err != nil || count != 1 {
		t.Fatalf("wrong charge count %d (%v)", count, err)
	}
}

func TestBillingMeteringConcurrentChannelsAndLateUsage(t *testing.T) {
	db := integrationDB(t)
	ctx := context.Background()
	const owner = "shared-purse"
	for _, q := range []string{
		"INSERT INTO accounts(id) VALUES('shared-purse')",
		"INSERT INTO billing_wallet_currency(currency) VALUES('CNY')",
		"INSERT INTO billing_wallets(account_id,currency) VALUES('shared-purse','CNY')",
		"INSERT INTO billing_grants(id,account_id,source,original,remaining,created_at) VALUES(gen_random_uuid(),'shared-purse','grant',500,500,now())",
	} {
		if _, err := db.Exec(ctx, q); err != nil {
			t.Fatal(err)
		}
	}
	channels := []string{"web", "qq", "scheduled"}
	ids := []string{uuid.NewString(), uuid.NewString(), uuid.NewString()}
	for index, channel := range channels {
		if _, err := db.Exec(ctx, `INSERT INTO billing_requests(id,channel,source_id,account_id,model_version,model_id,provider_id,upstream_model,
			currency,phase,prices,usage_format,delivery_deadline,next_check)
			VALUES($1,$2,$1,$3,gen_random_uuid(),'mock/chat','mock','chat','CNY','live','{1000000,0,0,1000000}',
				'uncached',clock_timestamp()+interval '1 hour',clock_timestamp()+interval '1 hour')`, ids[index], channel, owner); err != nil {
			t.Fatal(err)
		}
	}
	var wait sync.WaitGroup
	outcomes := make([]error, len(ids))
	for index, channel := range channels {
		wait.Add(1)
		go func() {
			defer wait.Done()
			_, outcomes[index] = reserveMeteredRequest(ctx, db, channel, ids[index], 100, 200, time.Now().Add(time.Minute))
		}()
	}
	wait.Wait()
	var winner string
	for i, err := range outcomes {
		if err == nil && winner == "" {
			winner = ids[i]
			continue
		}
		if err != billingInsufficient {
			t.Fatalf("unexpected reservation result %+v", outcomes)
		}
	}
	if winner == "" {
		t.Fatal("all reservations failed")
	}
	for _, sql := range []string{
		"UPDATE billing_requests SET state='waiting',started_at=now()-interval '26 hours',delivery_deadline=now()-interval '24 hours',next_check=now() WHERE id=$1",
		"INSERT INTO billing_delivery_facts VALUES($1,'delivered',now()-interval '25 hours',NULL)",
		`INSERT INTO billing_usage_events VALUES($1,'{"status":"completed","final":true,"inputTokens":100,"outputTokens":10}',now())`,
	} {
		if _, err := db.Exec(ctx, sql, winner); err != nil {
			t.Fatal(err)
		}
	}
	if err := (&Service{db: db}).settleMeteringDue(ctx); err != nil {
		t.Fatal(err)
	}
	wallet, err := readWalletTotals(ctx, db, owner, "CNY", time.Now())
	if err != nil || wallet.Available != 500 || wallet.Reserved != 0 {
		t.Fatalf("late usage changed the balance: %+v (%v)", wallet, err)
	}
}
