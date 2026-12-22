package backend

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

func TestDesktopPaidStepOwnershipAndIdempotency(t *testing.T) {
	db := integrationDB(t)
	ctx := context.Background()
	const meterToken = "desktop-test-metering-token-distinct"
	t.Setenv("BILLING_CURRENCY", "CNY")
	t.Setenv("BILLING_METERING_MODE", "live")
	t.Setenv("BILLING_METERING_ACCOUNTS", "desktop-owner")
	t.Setenv("BILLING_METERING_TOKEN", meterToken)
	if _, err := db.Exec(ctx, "INSERT INTO accounts(id) VALUES ('desktop-owner'),('another-user')"); err != nil {
		t.Fatal(err)
	}
	publish := func(price string) string {
		t.Helper()
		version := uuid.NewString()
		providers := []provider{{ID: "mock", Protocol: "openai-compatible", Models: []providerModel{{
			ID: "chat", UpstreamModel: "chat", BillingPrice: &billingPrice{"CNY", "uncached", price, "0", "0", "1"},
		}}}}
		if _, err := db.Exec(ctx, "INSERT INTO model_config_versions(id,providers,published_by,reason) VALUES($1,$2,'test','test')", version, providers); err != nil {
			t.Fatal(err)
		}
		if _, err := db.Exec(ctx, "INSERT INTO model_config_active(version_id) VALUES($1) ON CONFLICT(singleton) DO UPDATE SET version_id=EXCLUDED.version_id", version); err != nil {
			t.Fatal(err)
		}
		return version
	}
	version := publish("1")
	if err := pgx.BeginFunc(ctx, db, func(tx pgx.Tx) error {
		if _, err := lockBillingWallet(ctx, tx, "desktop-owner", "CNY"); err != nil {
			return err
		}
		_, _, err := creditBillingWallet(ctx, tx, "desktop-owner", "CNY", "grant", nil, 1000000, time.Now(), nil)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	s := &Service{db: db, auth: &authenticator{}, models: &modelConfig{db: db, ready: true}}
	meter := s.Handler()
	report := func(method, path, body string) int {
		req := httptest.NewRequest(method, path, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", "Bearer "+meterToken)
		w := httptest.NewRecorder()
		meter.ServeHTTP(w, req)
		return w.Code
	}
	var upstream atomic.Int32
	runtime := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/internal/v1/llm/context":
			_, _ = fmt.Fprint(w, `{"contextWindow":8192,"outputReserve":512,"tokenizer":"utf8","upstreamModel":"chat","systemPrompt":"system","summaryPrompt":"summary"}`)
		case "/internal/v1/llm/stream":
			upstream.Add(1)
			var input chatInput
			if err := json.NewDecoder(r.Body).Decode(&input); err != nil || input.Version == nil || *input.Version != version || input.BillingAttempt == "" {
				t.Errorf("invalid pinned metered request: %v", err)
				w.WriteHeader(500)
				return
			}
			path := "/internal/v1/billing/attempts/" + input.BillingAttempt
			if status := report("POST", path+"/start", fmt.Sprintf(`{"modelVersion":%q,"modelId":"mock/chat","providerId":"mock","upstreamModel":"chat"}`, version)); status != 200 {
				t.Errorf("billing start: %d", status)
			}
			if status := report("PUT", path+"/usage", `{"status":"completed","final":true,"inputTokens":200,"outputTokens":40}`); status != 204 {
				t.Errorf("billing usage: %d", status)
			}
			w.Header().Set("Content-Type", "text/event-stream")
			fmt.Fprint(w, "event: done\ndata: {\"calls\":[{\"id\":\"call-1\",\"name\":\"read_file\",\"arguments\":\"{}\"}]}\n\n")
		default:
			w.WriteHeader(404)
		}
	}))
	defer runtime.Close()
	s.runtime = &runtimeClient{base: runtime.URL, token: "runtime", timeout: 5 * time.Second}
	scope := desktopScope{AccountID: "desktop-owner", SessionID: uuid.NewString(), TurnID: uuid.NewString(),
		AttemptID: uuid.NewString(), StepID: uuid.NewString(), ModelID: "mock/chat"}
	invoke := func(owner string, scope desktopScope, rounds []desktopRound) error {
		t.Helper()
		payload, err := json.Marshal(struct {
			desktopScope
			Messages []message         `json:"messages"`
			Tools    desktopModelTools `json:"tools"`
		}{scope, []message{{"user", "hello"}}, desktopModelTools{Definitions: []desktopDefinition{}, Rounds: rounds}})
		if err != nil {
			t.Fatal(err)
		}
		req := httptest.NewRequest(http.MethodPost, "/v1/desktop/model", bytes.NewReader(payload))
		req.Header.Set("Content-Type", "application/json")
		return s.desktopModel(&request{Request: req, ResponseWriter: httptest.NewRecorder(), id: uuid.NewString(), account: account{ID: owner}})
	}
	if err := invoke("desktop-owner", scope, []desktopRound{}); err != nil {
		t.Fatal(err)
	}
	if err := invoke("desktop-owner", scope, []desktopRound{}); !errors.Is(err, desktopDuplicate) {
		t.Fatalf("duplicate step: %v", err)
	}
	forged := scope
	forged.AccountID, forged.StepID = "another-user", uuid.NewString()
	if err := invoke("another-user", forged, []desktopRound{}); !errors.Is(err, desktopScopeChanged) {
		t.Fatalf("cross-account step: %v", err)
	}
	publish("8")
	scope.StepID = uuid.NewString()
	rounds := []desktopRound{{Calls: []desktopCall{{ID: "call-1", Name: "read_file", Arguments: "{}"}},
		Results: []string{strings.Repeat("x", 5000)}}}
	if err := invoke("desktop-owner", scope, rounds); err != nil {
		t.Fatal(err)
	}
	if upstream.Load() != 2 {
		t.Fatalf("unexpected upstream calls: %d", upstream.Load())
	}
	if err := s.settleMeteringDue(ctx); err != nil {
		t.Fatal(err)
	}
	wallet, err := readWalletTotals(ctx, db, "desktop-owner", "CNY", time.Now())
	if err != nil || wallet.Reserved != 0 || wallet.Available != 999520 {
		t.Fatalf("incorrect desktop wallet settlement: %+v (%v)", wallet, err)
	}
}
