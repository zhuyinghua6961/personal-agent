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
	"personal-agent/backend-go/internal/prompts"
)

func TestAgentRecoveryContinuesApprovedCallAndPreservesCommittedReport(t *testing.T) {
	db := integrationDB(t)
	conversation := insertAgentTestConversation(t, db)
	parent := startAgentTestTurn(t, db, conversation)
	ctx := t.Context()
	store := agentTaskStore{db}
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := db.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	makeAttempt := func() *agentAttempt {
		t.Helper()
		task, err := store.command(ctx, parent, newAgentTestCommand("create"))
		if err != nil {
			t.Fatal(err)
		}
		run, err := store.claim(ctx, parent)
		if err != nil || run == nil || task.ID != run.Task.ID {
			t.Fatalf("claim: %+v %v", run, err)
		}
		if err := store.dispatch(ctx, parent, run.ID); err != nil {
			t.Fatal(err)
		}
		return run
	}
	waiting := makeAttempt()
	lost := makeAttempt()
	delivered := makeAttempt()
	if err := store.finishAttempt(ctx, parent, delivered.ID, json.RawMessage(`"Already delivered"`), ""); err != nil {
		t.Fatal(err)
	}
	exec(`INSERT INTO agent_decisions(turn_id,attempt_id,position,model_call_id,instruction_cursor,action,action_started_at)
		VALUES($1,$2,1,$3,0,'{"kind":"tool","tool":{"name":"calculator","args":{"expression":"3+4"}}}',clock_timestamp())`,
		parent.TurnID, lost.ID, uuid.NewString())
	connectionID := uuid.NewString()
	tool := mcpTool{Name: "lookup", Title: "Lookup", Input: json.RawMessage(`{"type":"object"}`)}
	invocation := mcpInvocation{Revision: mcpRevision{ID: connectionID, Version: 1}, Name: "orders", Tool: tool, Args: json.RawMessage(`{}`)}
	exec(`INSERT INTO mcp_connections(id,account_id,name,endpoint,automatic,enabled,tools)
		VALUES($1,$2,'orders','https://example.com/mcp',true,true,$3)`, connectionID, agentTestAccount, []mcpTool{tool})
	callID := uuid.NewString()
	exec(`INSERT INTO agent_decisions(turn_id,attempt_id,position,model_call_id,instruction_cursor,action,mcp_invocation)
		VALUES($1,$2,1,$3,0,'{"kind":"mcp","tool":{"name":"mcp_1","args":{}}}',$4)`, parent.TurnID, waiting.ID, callID, invocation)
	exec(`INSERT INTO agent_mcp_confirmations(call_id,invocation,target,expires_at)
		VALUES($1,$2,'example.com',$3)`, callID, invocation, *parent.agentDeadline)
	if err := yieldAgentExecution(ctx, db, parent, false); err != nil {
		t.Fatal(err)
	}
	// The original confirmation ID remains usable while the successor is queued.
	if err := store.decideAgentMCP(ctx, agentTestAccount, conversation, parent.TurnID, callID, "skip"); err != nil {
		t.Fatal(err)
	}
	next, err := claimTurn(ctx, db, turnLease())
	if err != nil || next.turn == nil {
		t.Fatalf("claim recovered turn: %+v %v", next, err)
	}
	if err := store.finishAttempt(ctx, parent, waiting.ID, nil, "OLD_WORKER"); !errors.Is(err, generationInterrupted) {
		t.Fatalf("old generation wrote after takeover: %v", err)
	}
	resumed, err := store.claim(ctx, next.turn)
	if err != nil || resumed == nil || resumed.ID != waiting.ID || !resumed.Resuming {
		t.Fatalf("waiting call lost attempt identity: %+v %v", resumed, err)
	}
	run := agentDecisionRun{turnExecution: turnExecution{db: db, turn: next.turn}, attempt: resumed}
	result, err := run.executeAgentDecision(ctx, 1, nil, *next.turn.agentDeadline, chatInput{}, modelBudget{})
	if err != nil || result.Error != "MCP_CONFIRMATION_SKIPPED" {
		t.Fatalf("committed confirmation did not resume: %+v %v", result, err)
	}
	observed, err := store.observe(ctx, next.turn, []agentTaskRef{
		{lost.Task.ID, lost.Task.Version}, {delivered.Task.ID, delivered.Task.Version},
	}, 0)
	if err != nil || len(observed.Tasks) != 2 || observed.Tasks[0].ErrorCode != "AGENT_CALL_OUTCOME_UNKNOWN" ||
		len(observed.Tasks[0].Recovery) != 1 || string(observed.Tasks[1].Report) != `"Already delivered"` {
		t.Fatalf("recovery state: %+v %v", observed, err)
	}
}

func TestConversationWorkerRegeneratesInterruptedAgentAnswer(t *testing.T) {
	db := integrationDB(t)
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	t.Setenv("BILLING_METERING_TOKEN", "answer-fixture")
	t.Setenv("BILLING_METERING_MODE", "live")
	t.Setenv("BILLING_METERING_ACCOUNTS", agentTestAccount)
	t.Setenv("BILLING_CURRENCY", "CNY")
	conversation := insertAgentTestConversation(t, db)
	prompt, err := prompts.DefaultVersion()
	if err != nil {
		t.Fatal(err)
	}
	version := uuid.NewString()
	price := &billingPrice{"CNY", "uncached", "2", "0", "0", "8"}
	catalog := []provider{{ID: "mock", Protocol: "openai-compatible", Models: []providerModel{
		{ID: "chat", UpstreamModel: "chat", BillingPrice: price},
	}}}
	if _, err := db.Exec(ctx, "INSERT INTO model_config_versions(id,providers,published_by,reason) VALUES($1,$2,'test','test')", version, catalog); err != nil {
		t.Fatal(err)
	}
	ids, err := transaction(ctx, db, pgx.TxOptions{}, func(tx pgx.Tx) (turnIDs, error) {
		if _, err := lockBillingWallet(ctx, tx, agentTestAccount, "CNY"); err != nil {
			return turnIDs{}, err
		}
		if _, _, err := creditBillingWallet(ctx, tx, agentTestAccount, "CNY", "grant", nil, 40_000, time.Now(), nil); err != nil {
			return turnIDs{}, err
		}
		ids, err := queueTurn(ctx, tx, agentTestAccount, conversation, "recovery-fixture",
			turnSubmission{key: uuid.NewString(), content: "Please check the totals.", billingQuoteVersion: version, model: "mock/chat", thinkingMode: "default", timeZone: "UTC"},
			turnConfig{promptVersion: prompt, modelVersion: &version})
		if err != nil {
			return ids, err
		}
		deadline := time.Now().Add(time.Minute)
		err = registerMeteredRequest(ctx, tx, "web", ids.TurnID, agentTestAccount, "mock/chat", "live", &ids.TurnID, &version, &deadline)
		return ids, err
	})
	if err != nil {
		t.Fatal(err)
	}
	service := &Service{db: db, auth: &authenticator{}}
	handler := service.Handler()
	meter := func(method, requestID, suffix, body string) int {
		req := httptest.NewRequest(method, "/internal/v1/billing/attempts/"+requestID+"/"+suffix, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", "Bearer answer-fixture")
		res := httptest.NewRecorder()
		handler.ServeHTTP(res, req)
		return res.Code
	}
	type attemptIDs struct{ request, billing string }
	var mu sync.Mutex
	var sent []attemptIDs
	var planned, recovered int
	const usage = `{"status":"completed","final":true,"inputTokens":1000,"outputTokens":100}`
	runtime := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/internal/v1/models":
			_, _ = fmt.Fprint(w, `{"models":[{"id":"mock/chat","name":"Chat","providerId":"mock","providerName":"Mock","intentPriority":1}]}`)
			return
		case "/internal/v1/llm/context":
			_, _ = fmt.Fprint(w, `{"contextWindow":16384,"outputReserve":512,"tokenizer":"utf8","upstreamModel":"chat","systemPrompt":"system","summaryPrompt":"summary"}`)
			return
		case "/internal/v1/llm/intent":
			_ = json.NewEncoder(w).Encode(object{"text": `{"web":"none","attachment":false,"clarify":false,"links":[],"topic":"","delegate":true}`})
			return
		case "/internal/v1/llm/stream":
		default:
			w.WriteHeader(http.StatusNotFound)
			return
		}
		var input chatInput
		if err := json.NewDecoder(r.Body).Decode(&input); err != nil {
			t.Error(err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		value := "Replacement answer."
		partial := false
		switch {
		case input.AgentStep == nil:
			got := attemptIDs{r.Header.Get("X-Request-Id"), input.BillingAttempt}
			mu.Lock()
			sent = append(sent, got)
			partial = len(sent) == 1
			mu.Unlock()
			if got.request == "" || got.billing == "" {
				t.Error("missing provider or billing identity")
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			if code := meter("POST", got.billing, "start", fmt.Sprintf(`{"modelVersion":%q,"modelId":"mock/chat","providerId":"mock","upstreamModel":"chat"}`, version)); code != 200 {
				t.Errorf("start billing: %d", code)
				w.WriteHeader(http.StatusConflict)
				return
			}
			if partial {
				value = "Visible old draft."
			} else if code := meter("PUT", got.billing, "usage", usage); code != 204 {
				t.Errorf("record replacement usage: %d", code)
			}
		case strings.HasPrefix(input.AgentStep.Instructions, "The prior final answer"):
			if input.BillingAttempt != "" || input.BillingPurpose != "platform" {
				t.Error("the recovery decision was billed to the user")
			}
			payload, _ := json.Marshal(input.Messages)
			if !strings.Contains(string(payload), "Visible old draft.") {
				t.Errorf("the recovery model did not receive the visible draft: %s", payload)
			}
			mu.Lock()
			recovered++
			mu.Unlock()
			value = `{"kind":"regenerate"}`
		default:
			mu.Lock()
			planned++
			mu.Unlock()
			value = `{"kind":"finalize"}`
		}
		frame, _ := json.Marshal(object{"text": value})
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = fmt.Fprintf(w, "event: delta\ndata: %s\n\n", frame)
		if partial {
			w.(http.Flusher).Flush()
			<-r.Context().Done()
			return
		}
		_, _ = fmt.Fprint(w, "event: done\ndata: {}\n\n")
	}))
	defer runtime.Close()
	client := &runtimeClient{base: runtime.URL, token: "fixture", timeout: 5 * time.Second}
	first, err := claimTurn(ctx, db, turnLease())
	if err != nil || first.turn == nil {
		t.Fatalf("claim: %+v %v", first, err)
	}
	work, shutdown := context.WithCancel(ctx)
	defer shutdown()
	firstDone := make(chan error, 1)
	go func() { firstDone <- generateTurn(work, db, client, nil, first.turn, make(chan struct{}, 1)) }()
	for {
		var content string
		if err := db.QueryRow(ctx, "SELECT content FROM conversation_messages WHERE id=$1", ids.AssistantID).Scan(&content); err != nil {
			t.Fatal(err)
		}
		if content == "Visible old draft." {
			break
		}
		if !pause(ctx, 25*time.Millisecond) {
			t.Fatal("original draft did not stream")
		}
	}
	shutdown()
	if err := <-firstDone; err != nil {
		t.Fatal(err)
	}
	next, err := claimTurn(ctx, db, turnLease())
	if err != nil || next.turn == nil {
		t.Fatalf("claim successor: %+v %v", next, err)
	}
	if err := generateTurn(ctx, db, client, nil, next.turn, make(chan struct{}, 1)); err != nil {
		t.Fatal(err)
	}
	mu.Lock()
	defer mu.Unlock()
	if planned != 1 || recovered != 1 || len(sent) != 2 || sent[0].request == sent[1].request || sent[0].billing == sent[1].billing {
		t.Fatalf("invalid recovery dispatches: planned=%d recovery=%d calls=%+v", planned, recovered, sent)
	}
	for range 2 {
		if code := meter("PUT", sent[0].billing, "usage", usage); code != 204 {
			t.Fatalf("late receipt was not accepted idempotently: %d", code)
		}
	}
	if err := service.settleMeteringDue(ctx); err != nil {
		t.Fatal(err)
	}
	var actual, status, discarded, oldState, newState string
	err = db.QueryRow(ctx, `SELECT m.content,t.status,a.draft_text,old.state,new.state FROM conversation_turns t
		JOIN conversation_messages m ON m.id=t.assistant_message_id
		JOIN agent_answer_calls a ON a.call_id=$2
		JOIN billing_requests old ON old.id=$3 JOIN billing_requests new ON new.id=$4 WHERE t.id=$1`,
		ids.TurnID, sent[0].request, sent[0].billing, sent[1].billing).Scan(&actual, &status, &discarded, &oldState, &newState)
	if err != nil || actual != "Replacement answer." || status != "completed" || discarded != "Visible old draft." ||
		oldState != "waived" || newState != "charged" {
		t.Fatalf("visible=%q status=%q discarded=%q old=%q new=%q err=%v", actual, status, discarded, oldState, newState, err)
	}
}

func TestAgentAnswerCheckpointBeforeDispatchAndAfterCommit(t *testing.T) {
	db := integrationDB(t)
	parent := startAgentTestTurn(t, db, insertAgentTestConversation(t, db))
	ctx, cancel := context.WithDeadline(t.Context(), *parent.agentDeadline)
	defer cancel()
	store := agentTaskStore{db}
	if err := store.freezeInstructions(ctx, parent, 0); err != nil {
		t.Fatal(err)
	}
	takeOver := func(from *turn) *turn {
		t.Helper()
		if err := yieldAgentExecution(ctx, db, from, false); err != nil {
			t.Fatal(err)
		}
		next, err := claimTurn(ctx, db, turnLease())
		if err != nil || next.turn == nil {
			t.Fatalf("claim: %+v %v", next, err)
		}
		return next.turn
	}
	resumed := takeOver(parent)
	run := turnExecution{db: db, turn: resumed}
	prior, err := run.recoverableAgentAnswer(ctx)
	if err != nil || prior.ID != "" {
		t.Fatalf("a final call that never started must remain dispatchable: %+v %v", prior, err)
	}
	callID, _, err := run.startAgentAnswer(ctx, chatInput{}, "")
	if err != nil {
		t.Fatal(err)
	}
	resumed.answerCallID = callID
	if ok, err := appendDelta(ctx, db, resumed, "Confirmed body.", false); err != nil || !ok {
		t.Fatalf("append body: %v %v", ok, err)
	}
	if err := run.completeAgentAnswer(ctx); err != nil {
		t.Fatal(err)
	}
	committed := takeOver(resumed)
	replay := turnExecution{db: db, turn: committed}
	prior, err = replay.recoverableAgentAnswer(ctx)
	if err != nil || prior.ID != callID || !prior.Completed || prior.Text != "Confirmed body." {
		t.Fatalf("committed body did not survive takeover: %+v %v", prior, err)
	}
}
