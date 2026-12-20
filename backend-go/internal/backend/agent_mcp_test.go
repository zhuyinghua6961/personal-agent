package backend

import (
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

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

func TestAgentMCPUsesMainCatalogAndConsent(t *testing.T) {
	db := integrationDB(t)
	ctx := t.Context()
	parent := startAgentTestTurn(t, db, insertAgentTestConversation(t, db))
	tool := mcpTool{
		Name:  "lookup",
		Title: "Lookup order",
		Input: json.RawMessage(`{"type":"object","required":["id"],"properties":{"id":{"type":"string"}},"additionalProperties":false}`),
	}
	connectionID := uuid.NewString()
	if _, err := db.Exec(ctx, `INSERT INTO mcp_connections(id,account_id,name,endpoint,automatic,enabled,tools)
		VALUES($1,$2,'Orders','https://example.com/mcp',true,true,$3)`, connectionID, agentTestAccount, []mcpTool{tool}); err != nil {
		t.Fatal(err)
	}
	parent.mcpSnapshot = []mcpRevision{{ID: connectionID, Version: 1}}
	parent.mcpSelection = &mcpSelection{Mode: "auto"}
	e := turnExecution{db: db, turn: parent}
	if _, err := e.mcpCatalog(ctx, "Lookup order", nil); err != nil {
		t.Fatal(err)
	}
	run := agentDecisionRun{turnExecution: e}
	calls := []struct {
		action string
		code   string
	}{
		{`{"kind":"mcp","tool":{"name":"mcp_1","args":{"id":"42"}}}`, "MCP_CONFIRMATION_EXPIRED"},
		{`{"kind":"mcp","tool":{"name":"mcp_3","args":{"id":"42"}}}`, "MCP_INVALID_ARGUMENTS"},
		{`{"kind":"mcp","tool":{"name":"mcp_1","args":{"id":42}}}`, "MCP_INVALID_ARGUMENTS"},
	}
	if tools := run.agentMCPTools(); len(tools) != 1 || tools[0].ID != "mcp_1" {
		t.Fatalf("unexpected inherited catalog: %+v", tools)
	}
	for i, test := range calls {
		position := i + 1
		if _, err := db.Exec(ctx, `INSERT INTO agent_decisions(turn_id,position,model_call_id,instruction_cursor,action)
			VALUES ($1,$2,$3,0,$4)`, parent.TurnID, position, uuid.NewString(), test.action); err != nil {
			t.Fatal(err)
		}
		result, err := run.executeAgentDecision(ctx, position, nil, time.Now())
		if err != nil || result.Error != test.code || result.MCP != nil {
			t.Fatalf("MCP decision %d: %+v %v", position, result, err)
		}
	}
	var dispatched int
	if err := db.QueryRow(ctx, "SELECT count(*) FROM agent_decisions WHERE turn_id=$1 AND action_started_at IS NOT NULL",
		parent.TurnID).Scan(&dispatched); err != nil || dispatched != 0 {
		t.Fatalf("a blocked MCP call was marked for dispatch: count=%d err=%v", dispatched, err)
	}
}

func TestAgentMCPConfirmationResumesChildWithSharedWorkerSlot(t *testing.T) {
	db := integrationDB(t)
	conversation := insertAgentTestConversation(t, db)
	parent := startAgentTestTurn(t, db, conversation)
	ctx, stop := context.WithTimeout(t.Context(), 12*time.Second)
	defer stop()
	var remoteCalls atomic.Int32
	server := mcp.NewServer(&mcp.Implementation{Name: "fixture", Version: "1"}, nil)
	mcp.AddTool(server, &mcp.Tool{Name: "lookup", Title: "Lookup order"}, func(_ context.Context, _ *mcp.CallToolRequest, input struct {
		ID string `json:"id"`
	}) (*mcp.CallToolResult, map[string]string, error) {
		remoteCalls.Add(1)
		return nil, map[string]string{"order": input.ID, "quantity": "18"}, nil
	})
	endpoint := httptest.NewTLSServer(mcp.NewStreamableHTTPHandler(func(*http.Request) *mcp.Server { return server }, nil))
	defer endpoint.Close()
	connect := func(ctx context.Context, address, secret string) (*mcpSession, error) {
		return connectMCP(ctx, address, secret, endpoint.Client().Transport.(*http.Transport).Clone())
	}
	session, err := connect(ctx, endpoint.URL, "")
	if err != nil {
		t.Fatal(err)
	}
	tools, err := session.tools(ctx, "")
	session.close()
	if err != nil || len(tools) != 1 {
		t.Fatalf("discover fixture: %+v %v", tools, err)
	}
	connection := uuid.NewString()
	if _, err := db.Exec(ctx, `INSERT INTO mcp_connections(id,account_id,name,endpoint,automatic,enabled,tools)
		VALUES($1,$2,'Orders',$3,true,true,$4)`, connection, agentTestAccount, endpoint.URL, tools); err != nil {
		t.Fatal(err)
	}
	parent.mcpSnapshot = []mcpRevision{{ID: connection, Version: 1}}
	parent.mcpSelection = &mcpSelection{Mode: "auto"}
	runtime := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/internal/v1/llm/context" {
			_, _ = fmt.Fprint(w, `{"contextWindow":16000,"outputReserve":1024,"tokenizer":"utf8","upstreamModel":"mock","systemPrompt":"system","summaryPrompt":"summary"}`)
			return
		}
		var input chatInput
		if err := json.NewDecoder(r.Body).Decode(&input); err != nil || input.AgentStep == nil {
			t.Errorf("read agent step: %v", err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		messages, _ := marshalJSON(input.Messages)
		value := `{"kind":"report"}`
		if input.AgentStep.Kind == "report" {
			value = "The other task finished."
			if strings.Contains(string(messages), "Check order") {
				if !strings.Contains(string(messages), `\"quantity\":\"18\"`) {
					t.Errorf("report did not receive committed MCP result: %s", messages)
				}
				value = "Order 42 has 18 units."
			}
		} else if strings.Contains(string(messages), "Check order") && !strings.Contains(string(messages), "Committed action and result") {
			value = `{"kind":"mcp","tool":{"name":"mcp_1","args":{"id":"42"}}}`
		}
		frame, _ := marshalJSON(object{"text": value})
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprintf(w, "event: delta\ndata: %s\n\nevent: done\ndata: {}\n\n", frame)
	}))
	defer runtime.Close()
	execution := turnExecution{db: db, client: &runtimeClient{base: runtime.URL, token: "fixture", timeout: time.Second},
		turn: parent, connectMCP: connect}
	if _, err := execution.mcpCatalog(ctx, "Check order", nil); err != nil {
		t.Fatal(err)
	}
	store := agentTaskStore{db}
	first := newAgentTestCommand("create")
	first.Spec.Goal = "Check order"
	task, err := store.command(ctx, parent, first)
	if err != nil {
		t.Fatal(err)
	}
	work, cancel := context.WithCancel(ctx)
	done := make(chan error, 1)
	go func() { done <- execution.serveAgentAttempts(work, make(chan struct{}, 1), nil) }()
	defer func() {
		cancel()
		if err := <-done; err != nil {
			t.Error(err)
		}
	}()
	var callID string
	refs := []agentTaskRef{{task.ID, task.Version}}
	for {
		state, err := store.observe(ctx, parent, refs, 0)
		if err != nil {
			t.Fatal(err)
		}
		if state.Tasks[0].Status == "waiting_confirmation" {
			if err := db.QueryRow(ctx, `SELECT c.call_id FROM agent_mcp_confirmations c JOIN agent_decisions d
				ON d.model_call_id=c.call_id WHERE d.turn_id=$1`, parent.TurnID).Scan(&callID); err != nil {
				t.Fatal(err)
			}
			break
		}
		if !pause(ctx, 20*time.Millisecond) {
			t.Fatal("the first child did not request confirmation")
		}
	}
	route := chi.NewRouteContext()
	route.URLParams.Add("id", conversation)
	route.URLParams.Add("turnID", parent.TurnID)
	route.URLParams.Add("callID", callID)
	reqCtx := context.WithValue(ctx, chi.RouteCtxKey, route)
	service := &Service{db: db}
	list := func() []agentMCPConfirmation {
		t.Helper()
		response := httptest.NewRecorder()
		req := httptest.NewRequestWithContext(reqCtx, "GET", "/", nil)
		if err := service.listAgentMCPConfirmations(&request{Request: req, ResponseWriter: response,
			account: account{ID: agentTestAccount}}); err != nil {
			t.Fatal(err)
		}
		var data struct{ Calls []agentMCPConfirmation }
		if err := json.Unmarshal(response.Body.Bytes(), &data); err != nil {
			t.Fatal(err)
		}
		return data.Calls
	}
	if calls := list(); len(calls) != 1 || calls[0].ID != callID || calls[0].Agent != task.Name ||
		calls[0].SessionID == nil || *calls[0].SessionID != task.SessionID || calls[0].Tool != "Lookup order" ||
		!strings.Contains(string(calls[0].Arguments), "42") {
		t.Fatalf("confirmation shown in the main conversation: %+v", calls)
	}
	second, err := store.command(ctx, parent, newAgentTestCommand("create"))
	if err != nil {
		t.Fatal(err)
	}
	bystander, err := store.wait(ctx, parent, []agentTaskRef{{second.ID, second.Version}}, true, 0, time.Now().Add(4*time.Second))
	if err != nil || bystander.Reason != "ready" || bystander.Tasks[0].Status != "completed" || remoteCalls.Load() != 0 {
		t.Fatalf("pending confirmation blocked other work or dispatched prematurely: %+v, %v, %d", bystander, err, remoteCalls.Load())
	}
	if err := store.decideAgentMCP(ctx, "other-account", conversation, parent.TurnID, callID, "allow"); !errors.Is(err, conversationMissing) {
		t.Fatalf("cross-account confirmation: %v", err)
	}
	for range 2 {
		req := httptest.NewRequestWithContext(reqCtx, "POST", "/", strings.NewReader(`{"decision":"allow"}`))
		req.Header.Set("Content-Type", "application/json")
		response := httptest.NewRecorder()
		if err := service.submitAgentMCPConfirmation(&request{Request: req, ResponseWriter: response,
			account: account{ID: agentTestAccount}}); err != nil || response.Code != http.StatusOK {
			t.Fatalf("submit confirmation: %d %v", response.Code, err)
		}
	}
	if calls := list(); len(calls) != 0 {
		t.Fatalf("confirmed call still pending: %+v", calls)
	}
	if err := store.decideAgentMCP(ctx, agentTestAccount, conversation, parent.TurnID, callID, "skip"); !errors.Is(err, agentMCPStale) {
		t.Fatalf("conflicting decision: %v", err)
	}
	result, err := store.wait(ctx, parent, refs, true, 0, time.Now().Add(4*time.Second))
	if err != nil || result.Reason != "ready" || string(result.Tasks[0].Report) != `"Order 42 has 18 units."` || remoteCalls.Load() != 1 {
		t.Fatalf("same-child resume: %+v %v, calls=%d", result, err, remoteCalls.Load())
	}
}

func TestAgentMCPConfirmationSkipExpiryAndTaskChanges(t *testing.T) {
	db := integrationDB(t)
	conversation := insertAgentTestConversation(t, db)
	parent := startAgentTestTurn(t, db, conversation)
	ctx := t.Context()
	store := agentTaskStore{db}
	for _, action := range []string{"skip", "expired", "update", "interrupt"} {
		task, err := store.command(ctx, parent, newAgentTestCommand("create"))
		if err != nil {
			t.Fatal(err)
		}
		attempt, err := store.claim(ctx, parent)
		if err != nil || attempt == nil || attempt.Task.ID != task.ID {
			t.Fatalf("claim %s: %+v %v", action, attempt, err)
		}
		callID := uuid.NewString()
		expires := time.Now().Add(time.Minute)
		if action == "expired" {
			expires = time.Now().Add(-time.Second)
		}
		if _, err := db.Exec(ctx, `INSERT INTO agent_decisions(turn_id,attempt_id,position,model_call_id,instruction_cursor,action)
			VALUES($1,$2,1,$3,0,'{"kind":"mcp"}')`, parent.TurnID, attempt.ID, callID); err != nil {
			t.Fatal(err)
		}
		if _, err := db.Exec(ctx, `INSERT INTO agent_mcp_confirmations(call_id,invocation,target,expires_at)
			VALUES($1,'{}','example.com',$2)`, callID, expires); err != nil {
			t.Fatal(err)
		}
		switch action {
		case "skip":
			if err := store.decideAgentMCP(ctx, agentTestAccount, conversation, parent.TurnID, callID, "skip"); err != nil {
				t.Fatal(err)
			}
			if err := store.decideAgentMCP(ctx, agentTestAccount, conversation, parent.TurnID, callID, "skip"); err != nil {
				t.Fatalf("skip replay: %v", err)
			}
		case "update", "interrupt":
			command := newAgentTestCommand(action)
			command.TaskID, command.Version = task.ID, task.Version
			if action == "interrupt" {
				command.Spec = nil
			}
			if _, err := store.command(ctx, parent, command); err != nil {
				t.Fatal(err)
			}
		}
		if err := store.decideAgentMCP(ctx, agentTestAccount, conversation, parent.TurnID, callID, "allow"); !errors.Is(err, agentMCPStale) {
			t.Fatalf("approval after %s: %v", action, err)
		}
		if err := store.finishAttempt(ctx, parent, attempt.ID, nil, "TEST_FINISHED"); err != nil {
			t.Fatal(err)
		}
		if action == "update" {
			command := agentCommand{ID: uuid.NewString(), Kind: "interrupt", TaskID: task.ID, Version: task.Version + 1}
			if _, err := store.command(ctx, parent, command); err != nil {
				t.Fatal(err)
			}
		}
	}
}
