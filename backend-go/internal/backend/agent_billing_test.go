package backend

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

func TestAgentReportSettlesIndependentlyFromMainAnswer(t *testing.T) {
	db := integrationDB(t)
	t.Setenv("BILLING_METERING_TOKEN", "metering-fixture")
	t.Setenv("BILLING_METERING_MODE", "live")
	t.Setenv("BILLING_METERING_ACCOUNTS", agentTestAccount)
	t.Setenv("BILLING_CURRENCY", "CNY")
	conversation := insertAgentTestConversation(t, db)
	parent := startAgentTestTurn(t, db, conversation)
	ctx, stop := context.WithDeadline(t.Context(), *parent.agentDeadline)
	defer stop()
	version := uuid.NewString()
	price := &billingPrice{"CNY", "cache-read", "2", "0.5", "0", "8"}
	catalog := []provider{{ID: "mock", Protocol: "openai-compatible", Models: []providerModel{
		{ID: "chat", UpstreamModel: "chat", BillingPrice: price},
		{ID: "report", UpstreamModel: "report", BillingPrice: &billingPrice{"CNY", "cache-read", "4", "1", "0", "10"}},
	}}}
	if _, err := db.Exec(ctx, "INSERT INTO model_config_versions(id,providers,published_by,reason) VALUES($1,$2,'test','test')", version, catalog); err != nil {
		t.Fatal(err)
	}
	if err := pgx.BeginFunc(ctx, db, func(tx pgx.Tx) error {
		if _, err := lockBillingWallet(ctx, tx, agentTestAccount, "CNY"); err != nil {
			return err
		}
		if _, _, err := creditBillingWallet(ctx, tx, agentTestAccount, "CNY", "grant", nil, 1_000_000, time.Now(), nil); err != nil {
			return err
		}
		deadline := parent.agentDeadline.Add(time.Minute)
		return registerMeteredRequest(ctx, tx, "web", parent.TurnID, agentTestAccount, "mock/chat", "live", &parent.TurnID, &version, &deadline)
	}); err != nil {
		t.Fatal(err)
	}
	var billingAttempt string
	svc := Service{db: db, auth: &authenticator{}}
	handler := svc.Handler()
	meter := func(method, suffix, body string) int {
		request := httptest.NewRequest(method, "/internal/v1/billing/attempts/"+billingAttempt+"/"+suffix, strings.NewReader(body))
		request.Header.Set("Content-Type", "application/json")
		request.Header.Set("Authorization", "Bearer metering-fixture")
		result := httptest.NewRecorder()
		handler.ServeHTTP(result, request)
		return result.Code
	}
	runtime := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var input chatInput
		if err := json.NewDecoder(r.Body).Decode(&input); err != nil || input.BillingAttempt == "" ||
			input.BillingPurpose != "metered" || input.AgentStep.Kind != "report" || input.ModelID != "mock/report" {
			t.Errorf("invalid report input: %+v %v", input, err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		billingAttempt = input.BillingAttempt
		if code := meter("POST", "start", fmt.Sprintf(`{"modelVersion":%q,"modelId":"mock/report","providerId":"mock","upstreamModel":"report"}`, version)); code != 200 {
			t.Errorf("start report billing: %d", code)
			w.WriteHeader(http.StatusConflict)
			return
		}
		const usage = `{"status":"completed","final":true,"inputTokens":1000,"cacheHitTokens":200,"outputTokens":100}`
		for range 2 {
			if code := meter("PUT", "usage", usage); code != 204 {
				t.Errorf("receive report usage: %d", code)
			}
		}
		wallet, err := readWalletTotals(ctx, db, agentTestAccount, "CNY", time.Now())
		if err != nil || int64(wallet.Reserved+wallet.Available) != 1_000_000 || wallet.Reserved <= 0 {
			t.Errorf("billing charged before report acceptance: %+v %v", wallet, err)
		}
		w.Header().Set("Content-Type", "text/event-stream")
		frame, _ := marshalJSON(object{"text": `{"reportVersion":1,"report":{"total":5},"sourceCallIds":[],"unresolved":[]}`})
		_, _ = fmt.Fprintf(w, "event: reasoning\ndata: {\"summary\":\"Checking invoice\"}\n\nevent: delta\ndata: %s\n\nevent: done\ndata: {}\n\n", frame)
	}))
	defer runtime.Close()
	execution := turnExecution{db: db, client: &runtimeClient{base: runtime.URL, token: "fixture", timeout: time.Second}, turn: parent}
	input := chatInput{contextInput: contextInput{ModelID: "mock/report", Version: &version},
		Messages: []message{{Role: "user", Content: "The verified invoice total is 5."}}}
	budget := modelBudget{ContextWindow: 8192, OutputReserve: 512}
	mainID, err := execution.reserveAgentAnswer(ctx, input, budget)
	if err != nil || mainID == "" {
		t.Fatalf("reserve main answer: %s %v", mainID, err)
	}
	store := agentTaskStore{db}
	command := newAgentTestCommand("create")
	command.Spec.ReportKind, command.Spec.ReportFields = "json", []string{"total"}
	if _, err := store.command(ctx, parent, command); err != nil {
		t.Fatal(err)
	}
	attempt, err := store.claim(ctx, parent)
	if err != nil || attempt == nil {
		t.Fatalf("claim: %+v %v", attempt, err)
	}
	if err := execution.runAgentReport(ctx, attempt, input, budget); err != nil {
		t.Fatal(err)
	}
	rejected := newAgentTestCommand("create")
	rejected.Spec.ReportKind, rejected.Spec.ReportFields = "json", []string{"amount"}
	if _, err := store.command(ctx, parent, rejected); err != nil {
		t.Fatal(err)
	}
	second, err := store.claim(ctx, parent)
	if err != nil || second == nil {
		t.Fatalf("claim second report: %+v %v", second, err)
	}
	if err := execution.runAgentReport(ctx, second, input, budget); err != nil {
		t.Fatal(err)
	}
	if err := finishGeneratedTurn(ctx, context.Background(), db, parent, upstreamError); err != nil {
		t.Fatal(err)
	}
	if err := svc.settleMeteringDue(ctx); err != nil {
		t.Fatal(err)
	}

	var rejectedCharge int64
	var rejectedOutcome, rejectedReason string
	err = db.QueryRow(ctx, `SELECT b.charged,d.outcome,d.reason FROM billing_requests b
		JOIN billing_delivery_facts d ON d.request_id=b.id WHERE b.source_id=$1 AND b.turn_id IS NULL`, second.ID).
		Scan(&rejectedCharge, &rejectedOutcome, &rejectedReason)
	if err != nil || rejectedCharge != 0 || rejectedOutcome != "failed" || rejectedReason != agentReportInvalid.Code {
		t.Fatalf("rejected report charge=%d outcome=%q reason=%q error=%v", rejectedCharge, rejectedOutcome, rejectedReason, err)
	}

	var charged, mainCharge int64
	var outcome, mainOutcome, associatedTurn string
	err = db.QueryRow(ctx, `SELECT b.charged,b.agent_turn_id,d.outcome FROM billing_requests b
		JOIN billing_delivery_facts d ON d.request_id=b.id WHERE b.source_id=$1 AND b.turn_id IS NULL`, attempt.ID).
		Scan(&charged, &associatedTurn, &outcome)
	if err != nil || charged != 4400 || associatedTurn != parent.TurnID || outcome != "delivered" {
		t.Fatalf("report charge=%d parent=%q outcome=%q error=%v", charged, associatedTurn, outcome, err)
	}
	err = db.QueryRow(ctx, `SELECT b.charged,d.outcome FROM billing_requests b
		JOIN billing_delivery_facts d ON d.request_id=b.id WHERE b.id=$1`, mainID).Scan(&mainCharge, &mainOutcome)
	if err != nil || mainCharge != 0 || mainOutcome != "failed" {
		t.Fatalf("main answer charge=%d outcome=%q error=%v", mainCharge, mainOutcome, err)
	}
	if _, err := db.Exec(ctx, "UPDATE conversations SET archived=true WHERE id=$1", conversation); err != nil {
		t.Fatal(err)
	}
	route := chi.NewRouteContext()
	route.URLParams.Add("id", conversation)
	route.URLParams.Add("turnID", parent.TurnID)
	req := httptest.NewRequestWithContext(context.WithValue(ctx, chi.RouteCtxKey, route), http.MethodGet, "/", nil)
	response := httptest.NewRecorder()
	if err := svc.getAgentTurnBilling(&request{Request: req, ResponseWriter: response, account: account{ID: agentTestAccount}}); err != nil {
		t.Fatal(err)
	}
	var bill struct {
		Items []struct {
			ModelID, Charged, State string
			Agent                   *string
		}
		Totals []struct{ Currency, Charged string }
	}
	if err := json.Unmarshal(response.Body.Bytes(), &bill); err != nil || len(bill.Items) != 2 || len(bill.Totals) != 1 ||
		bill.Items[0].ModelID != "mock/chat" || bill.Items[0].Agent != nil || bill.Items[0].State != "waived" ||
		bill.Items[1].ModelID != "mock/report" || bill.Items[1].Agent == nil || bill.Items[1].Charged != "0.004400" ||
		bill.Totals[0].Currency != "CNY" || bill.Totals[0].Charged != "0.004400" {
		t.Fatalf("archived turn billing: %s %v", response.Body.String(), err)
	}
	if err := svc.getAgentTurnBilling(&request{Request: req, ResponseWriter: httptest.NewRecorder(), account: account{ID: "another-account"}}); !errors.Is(err, notFound) {
		t.Fatalf("cross-account turn bill: %v", err)
	}

}

func TestAgentReportCannotSpendMainAnswerReservation(t *testing.T) {
	db := integrationDB(t)
	t.Setenv("BILLING_METERING_TOKEN", "metering-fixture")
	t.Setenv("BILLING_METERING_MODE", "live")
	t.Setenv("BILLING_METERING_ACCOUNTS", agentTestAccount)
	t.Setenv("BILLING_CURRENCY", "CNY")
	parent := startAgentTestTurn(t, db, insertAgentTestConversation(t, db))
	ctx, stop := context.WithDeadline(t.Context(), *parent.agentDeadline)
	defer stop()
	version := uuid.NewString()
	primary := &billingPrice{"CNY", "uncached", "2", "0", "0", "1"}
	report := &billingPrice{"CNY", "uncached", "2", "0", "0", "10"}
	catalog := []provider{{ID: "mock", Protocol: "openai-compatible", Models: []providerModel{
		{ID: "chat", UpstreamModel: "chat", BillingPrice: primary},
		{ID: "report", UpstreamModel: "report", BillingPrice: report},
	}}}
	if _, err := db.Exec(ctx, "INSERT INTO model_config_versions(id,providers,published_by,reason) VALUES($1,$2,'test','test')", version, catalog); err != nil {
		t.Fatal(err)
	}
	if err := pgx.BeginFunc(ctx, db, func(tx pgx.Tx) error {
		if _, err := lockBillingWallet(ctx, tx, agentTestAccount, "CNY"); err != nil {
			return err
		}
		if _, _, err := creditBillingWallet(ctx, tx, agentTestAccount, "CNY", "grant", nil, 17_000, time.Now(), nil); err != nil {
			return err
		}
		return registerMeteredRequest(ctx, tx, "web", parent.TurnID, agentTestAccount, "mock/chat", "live",
			&parent.TurnID, &version, parent.agentDeadline)
	}); err != nil {
		t.Fatal(err)
	}
	input := chatInput{contextInput: contextInput{ModelID: "mock/report", Version: &version}, Messages: []message{{"user", "Check the invoice."}}}
	budget := modelBudget{ContextWindow: 8192, OutputReserve: 512}
	execution := turnExecution{db: db, turn: parent}
	mainID, err := execution.reserveAgentAnswer(ctx, input, budget)
	if err != nil || mainID == "" {
		t.Fatalf("reserve primary answer: %q %v", mainID, err)
	}
	store := agentTaskStore{db}
	task, err := store.command(ctx, parent, newAgentTestCommand("create"))
	if err != nil {
		t.Fatal(err)
	}
	attempt, err := store.claim(ctx, parent)
	if err != nil || attempt == nil {
		t.Fatalf("claim child: %+v %v", attempt, err)
	}
	// No Runtime client is supplied. The report must be rejected before dispatch.
	if err := execution.runAgentReport(ctx, attempt, input, budget); err != nil {
		t.Fatal(err)
	}
	state, err := store.observe(ctx, parent, []agentTaskRef{{task.ID, task.Version}}, 0)
	if err != nil || len(state.Tasks) != 1 || state.Tasks[0].ErrorCode != billingInsufficient.Code {
		t.Fatalf("expected child balance failure: %+v %v", state, err)
	}
	var originalState string
	if err := db.QueryRow(ctx, "SELECT state FROM billing_requests WHERE id=$1", mainID).Scan(&originalState); err != nil || originalState != "reserved" {
		t.Fatalf("primary answer reservation lost: %s %v", originalState, err)
	}
}
