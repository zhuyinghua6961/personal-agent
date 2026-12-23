package backend

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"personal-agent/backend-go/internal/prompts"
)

func TestAgentHarnessToolResultAndRecovery(t *testing.T) {
	db := integrationDB(t)
	parent := startAgentTestTurn(t, db, insertAgentTestConversation(t, db))
	ctx, stop := context.WithDeadline(t.Context(), *parent.agentDeadline)
	defer stop()
	var calls atomic.Int32
	requests := make(chan chatInput, 4)
	runtime := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var input chatInput
		if err := json.NewDecoder(r.Body).Decode(&input); err != nil {
			t.Error(err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		requests <- input
		var action string
		switch calls.Add(1) {
		case 1:
			action = `{"kind":"tool","tool":{"name":"calculator","args":{"expression":"2+3"}}}`
		case 2:
			action = `{"kind":"command","command":{"spec":{"goal":"Compare the actual sum with the invoice","reportFormat":"Markdown"}}}`
		case 3:
			if !strings.Contains(input.AgentStep.Instructions, "previous decision was rejected") {
				t.Error("retry did not include guidance about the malformed decision")
			}
			action = `{"kind":"create","spec":{"goal":"Compare the actual sum with the invoice","reportFormat":"Markdown","input":{"total":"5"}}}`
		case 4:
			action = `{"kind":"finalize"}`
		default:
			t.Error("recovery sent a committed decision again")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		frame, err := marshalJSON(object{"text": action})
		if err != nil {
			t.Error(err)
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprintf(w, "event: delta\ndata: %s\n\nevent: done\ndata: {}\n\n", frame)
	}))
	defer runtime.Close()
	t.Setenv("LLM_RUNTIME_URL", runtime.URL)
	t.Setenv("RUNTIME_SERVICE_TOKEN", "agent-fixture")
	client, err := newRuntimeClient()
	if err != nil {
		t.Fatal(err)
	}
	execution := agentDecisionRun{turnExecution: turnExecution{db: db, client: client, turn: parent}}
	input := chatInput{
		contextInput: contextInput{ModelID: "mock/chat"},
		Messages:     []message{{Role: "user", Content: "Calculate 2+3 before comparing the invoice."}},
	}
	budget := modelBudget{ContextWindow: 16000, OutputReserve: 1024}
	first, err := execution.runAgentDecisions(ctx, input, budget, nil)
	if err != nil || !first.Final {
		t.Fatalf("first run: %+v %v", first, err)
	}
	if calls.Load() != 4 {
		t.Fatalf("expected four decisions, got %d", calls.Load())
	}
	<-requests
	secondInput := <-requests
	data, err := marshalJSON(secondInput.Messages)
	if err != nil || !strings.Contains(string(data), `\"value\":\"5\"`) {
		t.Fatalf("next model step did not receive the actual calculator result: %s %v", data, err)
	}
	<-requests // The corrective request after the malformed action.
	finalInput := <-requests
	if data, _ := marshalJSON(finalInput.Messages); !strings.Contains(string(data), `\"status\":\"queued\"`) {
		t.Fatalf("final step did not receive the committed create result: %s", data)
	}
	if last := finalInput.Messages[len(finalInput.Messages)-1].Content; !strings.Contains(last, "Current child tasks") ||
		!strings.Contains(last, "Compare the actual sum with the invoice") {
		t.Fatalf("next request did not include the already delegated task: %s", last)
	}

	if err := yieldAgentExecution(ctx, db, parent, false); err != nil {
		t.Fatal(err)
	}
	next, err := claimTurn(ctx, db, turnLease())
	if err != nil || next.turn == nil {
		t.Fatalf("claim after yield: %+v %v", next, err)
	}
	execution.turn = next.turn
	replayed, err := execution.runAgentDecisions(ctx, input, budget, nil)
	if err != nil || !replayed.Final || calls.Load() != 4 {
		t.Fatalf("replayed decision loop: %+v, calls=%d, error=%v", replayed, calls.Load(), err)
	}
	var tasks int
	if err := db.QueryRow(ctx, "SELECT count(*) FROM agent_tasks WHERE turn_id=$1", parent.TurnID).Scan(&tasks); err != nil || tasks != 1 {
		t.Fatalf("creation replayed: count=%d error=%v", tasks, err)
	}
}

func TestAgentDecisionPossibleDispatch(t *testing.T) {
	db := integrationDB(t)
	parent := startAgentTestTurn(t, db, insertAgentTestConversation(t, db))
	ctx := t.Context()
	callID := uuid.NewString()
	if _, err := db.Exec(ctx, `INSERT INTO agent_decisions(turn_id,position,model_call_id,instruction_cursor) VALUES ($1,1,$2,0)`, parent.TurnID, callID); err != nil {
		t.Fatal(err)
	}
	const action = `{"kind":"tool","tool":{"name":"calculator","args":{"expression":"2+3"}}}`
	if _, err := db.Exec(ctx, `INSERT INTO agent_decisions(turn_id,position,model_call_id,instruction_cursor,action,action_started_at)
		VALUES ($1,2,$2,0,$3,clock_timestamp())`, parent.TurnID, uuid.NewString(), action); err != nil {
		t.Fatal(err)
	}
	execution := agentDecisionRun{turnExecution: turnExecution{db: db, turn: parent}}
	decision, err := execution.nextDecision(ctx, 1, 0, chatInput{AgentStep: &agentModelStep{Kind: "decision"}}, nil, nil)
	if err != nil || decision.ErrorCode != "AGENT_CALL_OUTCOME_UNKNOWN" || decision.CallID != callID {
		t.Fatalf("unknown model dispatch: %+v %v", decision, err)
	}
	for _, position := range []int{1, 2} {
		result, err := execution.executeAgentDecision(ctx, position, nil, time.Now(), chatInput{}, modelBudget{})
		if err != nil || result.Error != "AGENT_CALL_OUTCOME_UNKNOWN" || result.Tool != nil {
			t.Fatalf("unknown action %d: %+v %v", position, result, err)
		}
	}
	largeWait := agentAction{Kind: "wait_all", Tasks: make([]agentTaskRef, 6)}
	for index := range largeWait.Tasks {
		largeWait.Tasks[index] = agentTaskRef{TaskID: uuid.NewString(), Version: 1}
	}
	encoded, err := json.Marshal(largeWait)
	if err != nil {
		t.Fatal(err)
	}
	if parsed, err := parseAgentAction(string(encoded)); err != nil || len(parsed.Tasks) != len(largeWait.Tasks) {
		t.Fatalf("wait should accept configured capacity above the default: %+v %v", parsed, err)
	}
	if _, err := parseAgentAction(action + ` {"kind":"finalize"}`); !errors.Is(err, agentModelOutputInvalid) {
		t.Fatalf("trailing model output accepted: %v", err)
	}
}

func TestMainAndChildAgentShareToolResults(t *testing.T) {
	db := integrationDB(t)
	parent := startAgentTestTurn(t, db, insertAgentTestConversation(t, db))
	ctx, stop := context.WithDeadline(t.Context(), *parent.agentDeadline)
	defer stop()
	store := agentTaskStore{db}
	var mainSteps, childSteps atomic.Int32
	var taskID string
	runtime := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/internal/v1/llm/context":
			_, _ = fmt.Fprint(w, `{"contextWindow":16000,"outputReserve":1024,"tokenizer":"utf8","upstreamModel":"mock","systemPrompt":"system","summaryPrompt":"summary"}`)
			return
		case "/internal/v1/llm/stream":
		default:
			t.Errorf("unexpected runtime route %s", r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
			return
		}
		var input chatInput
		if err := json.NewDecoder(r.Body).Decode(&input); err != nil || input.AgentStep == nil || input.BillingPurpose != "platform" {
			t.Errorf("unexpected agent input: %+v %v", input, err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		data, _ := marshalJSON(input.Messages)
		var value string
		switch {
		case input.AgentStep.Kind == "report":
			if !strings.Contains(string(data), `\"value\":\"10\"`) {
				t.Errorf("report missing verified tool result: %s", data)
			}
			value = `{"reportVersion":1,"report":"The amount is 10.","sourceCallIds":[],"unresolved":[]}`
		case strings.Contains(input.AgentStep.Instructions, "assigned task"):
			if childSteps.Add(1) == 1 {
				if !strings.Contains(string(data), `\"base\": \"5\"`) {
					t.Errorf("task omitted main agent context: %s", data)
				}
				value = `{"kind":"tool","tool":{"name":"calculator","args":{"expression":"5*2"}}}`
			} else {
				value = `{"kind":"report"}`
			}
		default:
			switch mainSteps.Add(1) {
			case 1:
				value = `{"kind":"tool","tool":{"name":"calculator","args":{"expression":"2+3"}}}`
			case 2:
				if !strings.Contains(string(data), `\"value\":\"5\"`) {
					t.Errorf("delegation didn't use the main agent's calculator result: %s", data)
				}
				value = `{"kind":"command","command":{"kind":"create","spec":{"goal":"Check double the base","reportFormat":"A short answer","input":{"base":"5"}}}}`
			case 3:
				err := db.QueryRow(r.Context(), "SELECT id FROM agent_tasks WHERE turn_id=$1", parent.TurnID).Scan(&taskID)
				if err != nil {
					t.Errorf("child task was not committed: %v", err)
					w.WriteHeader(http.StatusInternalServerError)
					return
				}
				value = fmt.Sprintf(`{"kind":"wait_all","tasks":[{"taskId":%q,"version":1}]}`, taskID)
			case 4:
				if !strings.Contains(string(data), "The amount is 10.") {
					t.Errorf("main agent did not see the child report: %s", data)
				}
				value = fmt.Sprintf(`{"kind":"finalize","tasks":[{"taskId":%q,"version":1}]}`, taskID)
			default:
				t.Error("unexpected main agent decision after report")
				w.WriteHeader(http.StatusBadRequest)
				return
			}
		}
		frame, _ := marshalJSON(object{"text": value})
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprintf(w, "event: delta\ndata: %s\n\nevent: done\ndata: {}\n\n", frame)
	}))
	defer runtime.Close()
	execution := turnExecution{db: db, client: &runtimeClient{base: runtime.URL, token: "fixture", timeout: time.Second}, turn: parent}
	result, err := execution.runAgentTurn(ctx, make(chan struct{}, 1), chatInput{
		contextInput: contextInput{ModelID: "mock/chat"},
		Messages:     []message{{Role: "user", Content: "Compute 2+3 and have a child agent check twice that amount."}},
	}, modelBudget{ContextWindow: 16000, OutputReserve: 1024}, nil)
	if err != nil || !result.Final || result.State == nil || len(result.State.Tasks) != 1 {
		t.Fatalf("invalid final state: %+v %v", result, err)
	}
	report := result.State.Tasks[0]
	if string(report.Report) != `"The amount is 10."` || report.AttemptID == "" || childSteps.Load() != 2 {
		t.Fatalf("unexpected accepted report: %+v", report)
	}
	if evidence, _ := marshalJSON(result.input.Messages); !strings.Contains(string(evidence), "The amount is 10.") ||
		!strings.Contains(string(evidence), `\"value\":\"5\"`) {
		t.Fatalf("final model did not receive accepted evidence: %s", evidence)
	}
	current, err := store.observe(ctx, parent, []agentTaskRef{{report.ID, report.Version}}, 0)
	if err != nil || len(current.Tasks) != 1 || current.Tasks[0].Status != "completed" {
		t.Fatalf("accepted result wasn't committed: %+v %v", current, err)
	}
}

func TestConversationWorkerRunsDelegatedTurn(t *testing.T) {
	for _, mode := range []string{"postgres", "rabbitmq"} {
		t.Run(mode, func(t *testing.T) {
			runDelegatedTurnFixture(t, mode, false)
		})
	}
}

func TestConversationWorkerPublishesAfterAgentDecisionDeadline(t *testing.T) {
	runDelegatedTurnFixture(t, "postgres", true)
}

func runDelegatedTurnFixture(t *testing.T, mode string, decisionDeadline bool) {
	t.Helper()
	broker := os.Getenv("TEST_RABBITMQ_URL")
	if mode == "rabbitmq" && broker == "" {
		t.Skip("set TEST_RABBITMQ_URL to an isolated virtual host")
	}
	t.Setenv("CONVERSATION_DISPATCH_MODE", mode)
	t.Setenv("BILLING_METERING_TOKEN", "metered-worker-fixture")
	t.Setenv("BILLING_METERING_MODE", "live")
	t.Setenv("BILLING_METERING_ACCOUNTS", agentTestAccount)
	t.Setenv("BILLING_CURRENCY", "CNY")
	db := integrationDB(t)
	ctx, stop := context.WithTimeout(t.Context(), 12*time.Second)
	defer stop()
	conversation := insertAgentTestConversation(t, db)
	prompt, err := prompts.DefaultVersion()
	if err != nil {
		t.Fatal(err)
	}
	version := uuid.NewString()
	catalog := []provider{{ID: "mock", Protocol: "openai-compatible", Models: []providerModel{
		{ID: "chat", UpstreamModel: "chat", BillingPrice: &billingPrice{"CNY", "uncached", "2", "0", "0", "8"}},
		{ID: "report", UpstreamModel: "report", BillingPrice: &billingPrice{"CNY", "uncached", "4", "0", "0", "10"}},
	}}}
	if _, err := db.Exec(ctx, "INSERT INTO model_config_versions(id,providers,published_by,reason) VALUES($1,$2,'test','test')", version, catalog); err != nil {
		t.Fatal(err)
	}
	ids, err := transaction(ctx, db, pgx.TxOptions{}, func(tx pgx.Tx) (turnIDs, error) {
		if _, err := lockBillingWallet(ctx, tx, agentTestAccount, "CNY"); err != nil {
			return turnIDs{}, err
		}
		if _, _, err := creditBillingWallet(ctx, tx, agentTestAccount, "CNY", "grant", nil, 100_000, time.Now(), nil); err != nil {
			return turnIDs{}, err
		}
		return queueTurn(ctx, tx, agentTestAccount, conversation, "agent-worker-fixture",
			turnSubmission{key: uuid.NewString(), content: "Delegate the check of 6*7.", model: "mock/chat",
				thinkingMode: "default", timeZone: "UTC", billingQuoteVersion: version}, turnConfig{promptVersion: prompt, modelVersion: &version})
	})
	if err != nil {
		t.Fatal(err)
	}
	if decisionDeadline {
		if _, err := db.Exec(ctx, `UPDATE conversation_turns SET agent_deadline_at=$2,agent_lease_generation=1 WHERE id=$1`,
			ids.TurnID, time.Now().Add(8*time.Second)); err != nil {
			t.Fatal(err)
		}
	}
	billing := &Service{db: db, auth: &authenticator{}}
	handler := billing.Handler()
	meter := func(method, id, suffix, body string, expected int) bool {
		t.Helper()
		req := httptest.NewRequest(method, "/internal/v1/billing/attempts/"+id+"/"+suffix, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", "Bearer metered-worker-fixture")
		out := httptest.NewRecorder()
		handler.ServeHTTP(out, req)
		if out.Code != expected {
			t.Errorf("billing %s: %d %s", suffix, out.Code, out.Body.String())
			return false
		}
		return true
	}
	var decisions atomic.Int32
	var finalCalls atomic.Int32
	runtime := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/internal/v1/models":
			_, _ = fmt.Fprint(w, `{"models":[{"id":"mock/chat","name":"Chat","providerId":"mock","providerName":"Mock","intentPriority":1},{"id":"mock/report","name":"Report","providerId":"mock","providerName":"Mock"}]}`)
			return
		case "/internal/v1/llm/context":
			_, _ = fmt.Fprint(w, `{"contextWindow":16384,"outputReserve":512,"tokenizer":"utf8","upstreamModel":"chat","systemPrompt":"system","summaryPrompt":"summary"}`)
			return
		case "/internal/v1/llm/intent":
			var request struct{ CanDelegate bool }
			if err := json.NewDecoder(r.Body).Decode(&request); err != nil || !request.CanDelegate {
				t.Errorf("unexpected Intent request: %+v %v", request, err)
			}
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
		if decisionDeadline && input.AgentStep != nil && input.AgentStep.Kind == "report" && input.Messages[len(input.Messages)-1].Content == "Check the slow source" {
			<-r.Context().Done()
			return
		}
		if input.AgentStep == nil || input.AgentStep.Kind == "report" {
			expected, providerModel := "mock/chat", "chat"
			if input.AgentStep != nil {
				expected, providerModel = "mock/report", "report"
			}
			if input.ModelID != expected || input.BillingAttempt == "" || input.BillingPurpose != "metered" {
				t.Errorf("unexpected final model or meter: %s %q %q", input.ModelID, input.BillingAttempt, input.BillingPurpose)
				w.WriteHeader(http.StatusConflict)
				return
			}
			start := fmt.Sprintf(`{"modelVersion":%q,"modelId":%q,"providerId":"mock","upstreamModel":%q}`, version, expected, providerModel)
			const usage = `{"status":"completed","final":true,"inputTokens":1000,"outputTokens":100}`
			if !meter("POST", input.BillingAttempt, "start", start, 200) ||
				!meter("PUT", input.BillingAttempt, "usage", usage, 204) ||
				!meter("PUT", input.BillingAttempt, "usage", usage, 204) {
				w.WriteHeader(http.StatusConflict)
				return
			}
		} else if input.BillingAttempt != "" || input.BillingPurpose != "platform" {
			t.Errorf("decision received user charging identity: %q %q", input.BillingAttempt, input.BillingPurpose)
		}
		var value string
		switch {
		case input.AgentStep == nil:
			finalCalls.Add(1)
			payload, _ := marshalJSON(input.Messages)
			if decisionDeadline && !strings.Contains(string(payload), "did not produce a usable report") {
				t.Errorf("final answer missing the incomplete delegation disclosure: %s", payload)
			}
			if !strings.Contains(string(payload), "Accepted child agent report") ||
				!strings.Contains(string(payload), "The product is 42.") {
				t.Errorf("final answer is missing accepted report: %s", payload)
			}
			value = "The delegated check returned 42."
		case input.AgentStep.Kind == "report":
			value = `{"reportVersion":1,"report":"The product is 42.","sourceCallIds":[],"unresolved":[]}`
		case strings.Contains(input.AgentStep.Instructions, "assigned task"):
			payload, _ := marshalJSON(input.Messages)
			if strings.Contains(string(payload), `\"value\":\"42\"`) {
				value = `{"kind":"report"}`
			} else {
				value = `{"kind":"tool","tool":{"name":"calculator","args":{"expression":"6*7"}}}`
			}
		default:
			switch decisions.Add(1) {
			case 1:
				value = `{"kind":"command","command":{"kind":"create","spec":{"goal":"Calculate 6*7","reportFormat":"A short conclusion","modelId":"mock/report"}}}`
			case 2:
				if decisionDeadline {
					value = `{"kind":"create","spec":{"goal":"Check the slow source","reportFormat":"A short conclusion","modelId":"mock/report"}}`
					break
				}
				var task string
				if err := db.QueryRow(r.Context(), "SELECT id FROM agent_tasks WHERE turn_id=$1", ids.TurnID).Scan(&task); err != nil {
					t.Error(err)
					w.WriteHeader(http.StatusInternalServerError)
					return
				}
				value = fmt.Sprintf(`{"kind":"wait_all","tasks":[{"taskId":%q,"version":1}]}`, task)
			case 3, 4:
				if decisionDeadline {
					var tasks []string
					err := db.QueryRow(r.Context(), "SELECT array_agg(id::text ORDER BY created_at,id) FROM agent_tasks WHERE turn_id=$1", ids.TurnID).Scan(&tasks)
					if err != nil || len(tasks) != 2 {
						t.Errorf("expected two child tasks: %v %v", tasks, err)
						w.WriteHeader(http.StatusInternalServerError)
						return
					}
					value = fmt.Sprintf(`{"kind":"wait_all","tasks":[{"taskId":%q,"version":1},{"taskId":%q,"version":1}]}`, tasks[0], tasks[1])
					break
				}
				value = `{"kind":"finalize","answer":"42"}`
			default:
				t.Error("unexpected main decision")
				w.WriteHeader(http.StatusBadRequest)
				return
			}
		}
		frame, _ := marshalJSON(object{"text": value})
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = fmt.Fprintf(w, "event: delta\ndata: %s\n\nevent: done\ndata: {}\n\n", frame)
	}))
	defer runtime.Close()
	client := &runtimeClient{base: runtime.URL, token: "fixture", timeout: 4 * time.Second}
	var workers sync.WaitGroup
	workers.Go(func() {
		if mode == "postgres" {
			runPostgresConversations(ctx, db, client, nil, 1)
		} else if err := runRabbitConversations(ctx, db, client, nil, broker, 1); err != nil && ctx.Err() == nil {
			t.Error(err)
		}
	})
	if mode == "rabbitmq" {
		workers.Go(func() { runPublisher(ctx, db, broker) })
	}
	defer func() {
		stop()
		workers.Wait()
	}()
	for ctx.Err() == nil {
		var state, answer, code string
		if err := db.QueryRow(ctx, `SELECT t.status,m.content,COALESCE(t.failure_code,'') FROM conversation_turns t
			JOIN conversation_messages m ON m.id=t.assistant_message_id WHERE t.id=$1`, ids.TurnID).Scan(&state, &answer, &code); err != nil {
			t.Fatal(err)
		}
		if state == "failed" {
			t.Fatalf("delegated turn failed: %s", code)
		}
		if state == "completed" {
			expectedDecisions := int32(4)
			if decisionDeadline {
				expectedDecisions = 3
			}
			if answer != "The delegated check returned 42." || finalCalls.Load() != 1 || decisions.Load() != expectedDecisions {
				t.Fatalf("unexpected published answer %q final=%d decisions=%d", answer, finalCalls.Load(), decisions.Load())
			}
			var adopted int
			if err := db.QueryRow(ctx, `SELECT count(*) FROM agent_report_uses u
				JOIN agent_answer_calls a ON a.call_id=u.answer_call_id WHERE a.turn_id=$1`, ids.TurnID).Scan(&adopted); err != nil || adopted != 1 {
				t.Fatalf("accepted report was not linked to the actual final call: %d %v", adopted, err)
			}
			if err := billing.settleMeteringDue(ctx); err != nil {
				t.Fatal(err)
			}
			var mainCharge, reportCharge, receipts int64
			err := db.QueryRow(ctx, `SELECT COALESCE(sum(b.charged) FILTER (WHERE b.turn_id=$1),0),
				COALESCE(sum(b.charged) FILTER (WHERE b.agent_turn_id=$1),0),count(u.request_id)
				FROM billing_requests b LEFT JOIN billing_usage_events u ON u.request_id=b.id
				WHERE b.turn_id=$1 OR b.agent_turn_id=$1`, ids.TurnID).Scan(&mainCharge, &reportCharge, &receipts)
			if err != nil || mainCharge != 2800 || reportCharge != 5000 || receipts != 2 {
				t.Fatalf("turn charges: main=%d report=%d receipts=%d %v", mainCharge, reportCharge, receipts, err)
			}
			return
		}
		pause(ctx, 50*time.Millisecond)
	}
	t.Fatal("worker did not complete delegated turn")
}

func TestAgentDecisionAcceptsSingleCommandDiscriminator(t *testing.T) {
	const create = `{"kind":"create","spec":{"goal":"Calculate 17 × 13","reportFormat":"Return the result","input":{}}}`
	decision, err := parseAgentAction(create)
	if err != nil || decision.Kind != "command" || decision.Command == nil || decision.Command.Kind != "create" || decision.Command.Spec.Goal != "Calculate 17 × 13" {
		t.Fatalf("create decision: %+v %v", decision, err)
	}
	for _, output := range []string{
		`{"kind":"command","command":{"spec":{"goal":"Calculate","reportFormat":"text"}}}`,
		`{"kind":"finalize","tasks":[],"spec":{"goal":"Calculate","reportFormat":"text"}}`,
		`{"kind":"finalize","type":"report"}`,
		create + "</｜DSML｜ calls>",
	} {
		if _, err := parseAgentAction(output); !errors.Is(err, agentModelOutputInvalid) {
			t.Errorf("accepted malformed action %s: %v", output, err)
		}
	}
	if action, err := parseAgentAction(`{"type":"wait_all","tasks":[{"taskId":"b6f8c422-3e20-4e14-a48b-86a6bf5defd2","version":1}]}`); err != nil ||
		action.Kind != "wait_all" || len(action.Tasks) != 1 {
		t.Fatalf("wait action with type discriminator: %+v %v", action, err)
	}
}

func TestAgentReportDecisionIgnoresInlineDraft(t *testing.T) {
	for _, output := range []string{
		`{"kind":"report","report":"A-017 new demand is 34."}`,
		`{"kind":"report","content":"A-017 new demand is 34."}`,
	} {
		action, err := parseAgentAction(output)
		saved, _ := marshalJSON(action)
		if err != nil || string(saved) != `{"kind":"report"}` {
			t.Errorf("expected only the report action: %s, %v", saved, err)
		}
	}
}

func TestAgentHarnessCanAnswerAfterTwoRejectedInitialDecisions(t *testing.T) {
	db := integrationDB(t)
	parent := startAgentTestTurn(t, db, insertAgentTestConversation(t, db))
	ctx, cancel := context.WithDeadline(t.Context(), *parent.agentDeadline)
	defer cancel()
	var calls atomic.Int32
	runtime := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		writeAgentSkillFixtureReply(w, `{"kind":"command","command":{"spec":{"goal":"Check the count","reportFormat":"text"}}}`)
	}))
	defer runtime.Close()

	run := agentDecisionRun{turnExecution: turnExecution{
		db: db, turn: parent, client: &runtimeClient{base: runtime.URL, token: "fixture", timeout: time.Second},
	}}
	answer, err := run.runAgentDecisions(ctx, chatInput{
		contextInput: contextInput{ModelID: "mock/chat"},
		Messages:     []message{{Role: "user", Content: "Ask a child agent to check the count."}},
	}, modelBudget{ContextWindow: 16000, OutputReserve: 1024}, nil)
	if err != nil || calls.Load() != 2 || answer.input.AgentStep != nil ||
		!slices.ContainsFunc(answer.input.Messages, func(m message) bool {
			return strings.Contains(m.Content, "No child agent reports were produced")
		}) {
		t.Fatalf("expected a direct answer with an explicit delegation failure: %+v, calls=%d, err=%v", answer, calls.Load(), err)
	}
	var tasks int
	if err := db.QueryRow(ctx, "SELECT count(*) FROM agent_tasks WHERE turn_id=$1", parent.TurnID).Scan(&tasks); err != nil || tasks != 0 {
		t.Fatalf("invalid decisions created tasks: %d, %v", tasks, err)
	}
	if _, err := (agentTaskStore{db}).submitInstruction(ctx, parent.accountID, parent.conversationID, parent.TurnID, uuid.NewString(), "Continue"); !errors.Is(err, agentInputClosed) {
		t.Fatalf("fallback did not freeze further inputs: %v", err)
	}
}
