package backend

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"personal-agent/backend-go/internal/timeouts"
)

func TestLocalWorkspaceIntentPreservesBuiltinsAndRoutesDecisions(t *testing.T) {
	for _, tc := range []struct {
		name, question, intent               string
		wantDecision, wantClock, rejectRetry bool
	}{
		{"greeting", "你好", `"needsLocalWorkspace":false`, false, false, false},
		{"weekday", "今天是星期几", `"needsLocalWorkspace":false,"tools":[{"name":"current_time","args":{}}]`, false, true, false},
		{"mixed", "今天是星期几，顺便列一下项目文件", `"needsLocalWorkspace":true,"tools":[{"name":"current_time","args":{}}]`, true, true, false},
		{"older intent", "列一下项目文件", `"tools":[]`, true, false, false},
		{"two rejected decisions", "日期和项目文件", `"needsLocalWorkspace":true,"tools":[{"name":"current_time","args":{}}]`, true, true, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			db := integrationDB(t)
			turn := startAgentTestTurn(t, db, insertAgentTestConversation(t, db))
			deadline := turn.agentDeadline
			turn.agentDeadline = nil
			turn.queuedAt = time.Date(2026, 12, 25, 17, 0, 0, 0, time.UTC)
			turn.timeZone = "Asia/Shanghai"
			turn.localWorkspace = &localWorkspace{Files: true, Commands: true}
			turn.mcpMode = "auto"
			if _, err := db.Exec(t.Context(), "UPDATE conversation_messages SET content=$2 WHERE id=$1", turn.UserID, tc.question); err != nil {
				t.Fatal(err)
			}
			var decisions atomic.Int32
			runtime := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/internal/v1/models":
					_, _ = fmt.Fprint(w, `{"models":[{"id":"mock/chat","name":"Chat","providerId":"mock","providerName":"Mock","intentPriority":1}]}`)
				case "/internal/v1/llm/context":
					_, _ = fmt.Fprint(w, `{"contextWindow":32000,"outputReserve":1024,"tokenizer":"utf8","upstreamModel":"chat","systemPrompt":"system","summaryPrompt":"summary"}`)
				case "/internal/v1/llm/intent":
					var request intentQuestion
					if err := json.NewDecoder(r.Body).Decode(&request); err != nil || request.LocalWorkspace == nil ||
						!request.LocalWorkspace.Files || !request.LocalWorkspace.Commands || request.TimeZone != turn.timeZone {
						t.Errorf("missing desktop intent context: %+v, %v", request.LocalWorkspace, err)
					}
					_ = json.NewEncoder(w).Encode(object{"text": `{"web":"none","attachment":false,"clarify":false,"links":[],"topic":"",` + tc.intent + "}"})
				case "/internal/v1/llm/stream":
					var request chatInput
					if err := json.NewDecoder(r.Body).Decode(&request); err != nil || request.AgentStep == nil {
						t.Errorf("missing desktop decision request: %v", err)
						w.WriteHeader(http.StatusBadRequest)
						return
					}
					if !strings.Contains(request.AgentStep.Instructions, "- current_time:") {
						t.Error("desktop decision does not describe the built-in clock")
					}
					retry := decisions.Add(1) > 1
					if retry && !strings.Contains(request.AgentStep.Instructions, "previous decision was rejected") {
						t.Error("the retry lacks the correction instruction")
					}
					if !retry || tc.rejectRetry {
						w.Header().Set("Content-Type", "text/event-stream")
						_, _ = fmt.Fprint(w, "event: error\ndata: {\"code\":\"MODEL_OUTPUT_INVALID\"}\n\n")
						return
					}
					writeAgentSkillFixtureReply(w, `{"kind":"finalize"}`)
				default:
					http.NotFound(w, r)
				}
			}))
			defer runtime.Close()

			client := &runtimeClient{base: runtime.URL, token: "fixture", timeout: timeouts.Current().Control}
			input, err := buildTurnContext(t.Context(), db, client, turn, nil)
			if err != nil || (input.agentFiles != nil) != tc.wantDecision {
				t.Fatalf("desktop decision route: got %t, want %t, err %v", input.agentFiles != nil, tc.wantDecision, err)
			}
			hasClock := func(messages []message) bool {
				return slices.ContainsFunc(messages, func(msg message) bool {
					return strings.Contains(msg.Content, toolContextPrefix) && strings.Contains(msg.Content, `"date":"2026-12-26"`) &&
						strings.Contains(msg.Content, `"weekday":"Saturday"`) && strings.Contains(msg.Content, `"zone":"Asia/Shanghai"`)
				})
			}
			if hasClock(input.Messages) != tc.wantClock {
				t.Fatalf("built-in clock evidence = %t, want %t", hasClock(input.Messages), tc.wantClock)
			}
			if !tc.wantDecision {
				return
			}
			turn.agentDeadline = deadline
			ctx, stop := context.WithDeadline(t.Context(), *deadline)
			defer stop()
			result, err := (agentDecisionRun{turnExecution: turnExecution{db: db, turn: turn, client: client}}).
				runAgentDecisions(ctx, input, input.agentBudget, input.agentFiles)
			if err != nil || decisions.Load() != 2 || hasClock(result.input.Messages) != tc.wantClock {
				t.Fatalf("desktop decision retry: calls=%d clock=%t err=%v", decisions.Load(), hasClock(result.input.Messages), err)
			}
			if tc.rejectRetry && !slices.ContainsFunc(result.input.Messages, func(msg message) bool {
				return strings.Contains(msg.Content, "requested local operations did not run")
			}) {
				t.Fatal("the fallback answer lacks the disclosure of unexecuted local operations")
			}
		})
	}
}

func TestLocalWorkspaceAnswersWithEnabledSkillCatalog(t *testing.T) {
	db := integrationDB(t)
	ctx := t.Context()
	turn := startAgentTestTurn(t, db, insertAgentTestConversation(t, db))
	turn.agentDeadline = nil
	turn.localWorkspace = &localWorkspace{Files: true}
	const question = "列一下你现在能读取的 skills"
	const personalName = "对账检查"
	const personalInstructions = "Compare invoice totals with the supplied evidence."
	if _, err := db.Exec(ctx, "UPDATE conversation_messages SET content=$2 WHERE id=$1", turn.UserID, question); err != nil {
		t.Fatal(err)
	}
	personalID := uuid.NewString()
	if _, err := db.Exec(ctx, `INSERT INTO marketplace_skills
		(id,owner_id,version,name,description,input_hint,instructions)
		VALUES ($1,$2,'fixture',$3,'核对票据合计','提供票据',$4)`, personalID, turn.accountID, personalName, personalInstructions); err != nil {
		t.Fatal(err)
	}
	if err := writeSkillState(ctx, db, turn.accountID, personalID, skillEnabled); err != nil {
		t.Fatal(err)
	}
	if err := writeSkillState(ctx, db, turn.accountID, "material-comparison", skillDisabled); err != nil {
		t.Fatal(err)
	}
	catalog, _, err := queuedSkillCatalog(ctx, db, turn.accountID, turnSubmission{content: question, localWorkspace: turn.localWorkspace})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(ctx, "UPDATE conversation_turns SET skill_catalog=$2 WHERE id=$1", turn.TurnID, catalog); err != nil {
		t.Fatal(err)
	}

	runtime := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/internal/v1/models":
			_, _ = fmt.Fprint(w, `{"models":[{"id":"mock/chat","name":"Chat","providerId":"mock","providerName":"Mock","intentPriority":1}]}`)
		case "/internal/v1/llm/context":
			_, _ = fmt.Fprint(w, `{"contextWindow":32000,"outputReserve":1024,"tokenizer":"utf8","upstreamModel":"chat","systemPrompt":"system","summaryPrompt":"summary"}`)
		case "/internal/v1/llm/intent":
			var request intentQuestion
			if err := json.NewDecoder(r.Body).Decode(&request); err != nil || request.LocalWorkspace == nil || len(request.Skills) == 0 {
				t.Errorf("intent did not receive desktop context and built-in candidates: %v", err)
			}
			_ = json.NewEncoder(w).Encode(object{"text": `{"web":"none","attachment":false,"clarify":false,"links":[],"topic":"","needsLocalWorkspace":false,"listSkills":true}`})
		default:
			http.NotFound(w, r)
		}
	}))
	defer runtime.Close()

	client := &runtimeClient{base: runtime.URL, token: "fixture", timeout: timeouts.Current().Control}
	input, err := buildTurnContext(ctx, db, client, turn, nil)
	if err != nil || input.agentFiles != nil || turn.clarification != nil {
		t.Fatalf("expected a direct answer without reopening the workspace: %v", err)
	}
	data, err := marshalJSON(input.Messages)
	if err != nil {
		t.Fatal(err)
	}
	answerContext := string(data)
	if !strings.Contains(answerContext, "文档总结") || !strings.Contains(answerContext, personalName) {
		t.Fatalf("answer model did not receive the enabled built-in and installed personal skill: %s", answerContext)
	}
	if strings.Contains(answerContext, "资料对比") || strings.Contains(answerContext, personalInstructions) {
		t.Fatalf("answer model received a disabled skill or unrequested instructions: %s", answerContext)
	}
}

func TestLocalDateCommandRequiresDesktopCapabilityAndFixedArguments(t *testing.T) {
	workspace := &localWorkspace{Commands: true, DateCommand: true}
	date := toolRequest{Name: "local_command", Args: json.RawMessage(`{"tool":"date","input":"."}`)}
	if !workspace.allowsCall(date) || (&localWorkspace{Commands: true}).allowsCall(date) || (&localWorkspace{DateCommand: true}).allowsCall(date) {
		t.Fatal("desktop date capability was not enforced")
	}
	for _, args := range []string{`{"tool":"date","input":"-u"}`, `{"tool":"date","input":".","deletePath":"file"}`} {
		date.Args = json.RawMessage(args)
		if workspace.allowsCall(date) {
			t.Fatalf("accepted unsupported date arguments: %s", args)
		}
	}
}

func TestLocalWorkspaceRoutesReceiptsAndTraceByDevice(t *testing.T) {
	db := integrationDB(t)
	ctx := t.Context()
	id, device := insertAgentTestConversation(t, db), uuid.NewString()
	if _, err := db.Exec(ctx, "UPDATE conversations SET local_device_id=$2 WHERE id=$1", id, device); err != nil {
		t.Fatal(err)
	}
	turn := startAgentTestTurn(t, db, id)
	local := context.WithValue(ctx, localDeviceKey{}, device)
	other := context.WithValue(ctx, localDeviceKey{}, uuid.NewString())
	for _, inaccessible := range []context.Context{ctx, other} {
		if _, err := ownedConversation(inaccessible, db, agentTestAccount, id, false); !errors.Is(err, conversationMissing) {
			t.Fatalf("local session visible outside originating device: %v", err)
		}
	}
	if _, err := ownedConversation(local, db, agentTestAccount, id, false); err != nil {
		t.Fatalf("originating device cannot load local session: %v", err)
	}
	callID := uuid.NewString()
	if _, err := db.Exec(ctx, "INSERT INTO agent_decisions (turn_id,position,model_call_id,instruction_cursor) VALUES ($1,1,$2,0)",
		turn.TurnID, callID); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(ctx, `INSERT INTO agent_local_tool_calls(call_id,turn_id,tool,arguments,expires_at)
		VALUES ($1,$2,'local_delete','{"paths":["fixture.txt"]}',clock_timestamp()+interval '1 minute')`, callID, turn.TurnID); err != nil {
		t.Fatal(err)
	}
	service := Service{db: db}
	receipt := func(scope context.Context, status string) error {
		body := `{"callId":"` + callID + `","status":"` + status + `","trace":[{"state":"denied"}]}`
		req := httptest.NewRequestWithContext(scope, "POST", "/", strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		return service.submitLocalToolReceipt(&request{Request: req, ResponseWriter: httptest.NewRecorder(),
			account: account{ID: agentTestAccount}}, id, turn.TurnID)
	}
	if err := receipt(other, "succeeded"); !errors.Is(err, conversationMissing) {
		t.Fatalf("receipt from another device: %v", err)
	}
	for range 2 {
		if err := receipt(local, "denied"); err != nil {
			t.Fatalf("identical receipt failed: %v", err)
		}
	}
	if err := receipt(local, "succeeded"); !errors.Is(err, localToolClosed) {
		t.Fatalf("accepted a conflicting result: %v", err)
	}
	if calls, err := pendingLocalCalls(local, db, id); err != nil || len(calls) != 0 {
		t.Fatalf("completed call redispatched: %v %v", calls, err)
	}
	if events, err := service.eventPage(ctx, agentTestAccount, 0); err != nil || len(events) != 0 {
		t.Fatalf("desktop events leaked to cloud: %v %v", events, err)
	}
	if events, err := service.eventPage(local, agentTestAccount, 0); err != nil || len(events) == 0 {
		t.Fatalf("desktop events missing: %v %v", events, err)
	}
	req := withTestID(httptest.NewRequestWithContext(ctx, "GET", "/?channel=desktop&conversationId="+id, nil), id)
	out := httptest.NewRecorder()
	err := ownerOnly(service.listTurnTraces)(&request{Request: req, ResponseWriter: out, account: account{ID: agentTestAccount, Role: "owner"}})
	var listing struct {
		Items []struct{ Channel, ConversationID string }
	}
	if err != nil || json.Unmarshal(out.Body.Bytes(), &listing) != nil || len(listing.Items) != 1 ||
		listing.Items[0].Channel != "desktop" || listing.Items[0].ConversationID != id {
		t.Fatalf("desktop trace filter: %s %v", out.Body, err)
	}
}

func TestLocalToolResultPreviewInConversationDetail(t *testing.T) {
	db := integrationDB(t)
	ctx := t.Context()
	id, device := insertAgentTestConversation(t, db), uuid.NewString()
	if _, err := db.Exec(ctx, "UPDATE conversations SET local_device_id=$2 WHERE id=$1", id, device); err != nil {
		t.Fatal(err)
	}
	turn := startAgentTestTurn(t, db, id)
	for index, fixture := range []struct {
		kind, key, status string
		result            object
	}{
		{"skill", "agent-skill:", "completed", object{"skill": object{"content": "actual skill output"}}},
		{"mcp_tool", "agent-mcp:", "completed", object{"mcp": object{"result": object{"text": strings.Repeat("研", 6100)}}}},
		{"mcp_tool", "agent-mcp:", "failed", object{"mcp": object{"result": "failed private output"}}},
	} {
		call := uuid.NewString()
		if _, err := db.Exec(ctx, `INSERT INTO agent_decisions (turn_id,position,model_call_id,instruction_cursor,action,action_result)
			VALUES ($1,$2,$3,0,'{}',$4)`, turn.TurnID, index+1, call, fixture.result); err != nil {
			t.Fatal(err)
		}
		if err := recordStep(ctx, db, turn, executionStep{key: fixture.key + call, kind: fixture.kind}, fixture.status, "", ""); err != nil {
			t.Fatal(err)
		}
	}
	var public string
	if err := db.QueryRow(ctx, "SELECT "+publicTurnStepsJSON+" FROM conversation_turns t WHERE t.id=$1", turn.TurnID).Scan(&public); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(public, "localResultPreview") {
		t.Fatalf("tool preview leaked through the shared projection: %s", public)
	}
	service := Service{db: db}
	local := context.WithValue(ctx, localDeviceKey{}, device)
	req := withTestID(httptest.NewRequestWithContext(local, "GET", "/?limit=4", nil), id)
	out := httptest.NewRecorder()
	err := service.conversationDetail(&request{Request: req, ResponseWriter: out, account: account{ID: agentTestAccount}})
	var detail struct {
		Messages []struct {
			Steps []struct {
				Kind, Status       string
				LocalResultPreview *struct {
					Content   string
					Truncated bool
				}
			}
		}
	}
	if err != nil || json.Unmarshal(out.Body.Bytes(), &detail) != nil {
		t.Fatalf("local conversation detail: %v %s", err, out.Body)
	}
	count := 0
	for _, message := range detail.Messages {
		for _, step := range message.Steps {
			preview := step.LocalResultPreview
			switch {
			case step.Kind == "skill":
				if preview == nil || preview.Content != "actual skill output" || preview.Truncated {
					t.Fatalf("unexpected skill preview: %v", preview)
				}
				count++
			case step.Kind == "mcp_tool" && step.Status == "completed":
				if preview == nil || len([]rune(preview.Content)) != 6000 || !preview.Truncated {
					t.Fatal("MCP preview was not correctly bounded")
				}
				count++
			case preview != nil:
				t.Fatal("unexpected preview on a failed or unrelated step")
			}
		}
	}
	if count != 2 {
		t.Fatalf("missing local result previews: %d", count)
	}
}

func TestLocalWorkspaceBoundEqualityAndOutputContract(t *testing.T) {
	yes, no := true, false
	legacy := &localWorkspace{Files: true, Commands: false}
	boundTrue := &localWorkspace{Files: true, Commands: false, Bound: &yes}
	boundFalse := &localWorkspace{Files: true, Commands: false, Bound: &no}

	if !legacy.isBound() || !boundTrue.isBound() || boundFalse.isBound() {
		t.Fatalf("unexpected isBound: legacy=%v boundTrue=%v boundFalse=%v", legacy.isBound(), boundTrue.isBound(), boundFalse.isBound())
	}
	yesCopy := true
	if !sameLocalWorkspace(boundTrue, &localWorkspace{Files: true, Commands: false, Bound: &yesCopy}) {
		t.Fatal("sameLocalWorkspace failed on distinct bool pointers with equal value")
	}
	if sameLocalWorkspace(boundTrue, boundFalse) || sameLocalWorkspace(boundTrue, legacy) {
		t.Fatal("sameLocalWorkspace matched distinct bound states")
	}

	run := agentDecisionRun{
		turnExecution: turnExecution{
			turn: &turn{
				localWorkspace: &localWorkspace{Files: true, Commands: true, ProjectCommands: true, Bound: &yes},
			},
		},
		mcpCatalog: map[string]mcpInvocation{
			"mcp_1": {Tool: mcpTool{Name: "lookup"}},
		},
	}
	contract := run.decisionOutputContract(agentDecisionScopeMain)
	if !contract.LocalFiles || !contract.LocalCommands || !contract.ProjectCommands || len(contract.MCPTools) != 1 {
		t.Fatalf("decisionOutputContract lost local capabilities after MCP catalog update: %+v", contract)
	}

	raw := `{"web":"none","attachment":false,"clarify":false,"links":[],"topic":"","export":{"format":"pdf","target":"current"}}`
	got, err := parseTurnIntent(raw, intentQuestion{
		Question:       "帮我把目录里的简历整理成 PDF",
		ExportFormats:  []string{"pdf"},
		LocalWorkspace: &localIntentCapabilities{Bound: true, Files: true, Commands: false},
	})
	if err != nil {
		t.Fatalf("parseTurnIntent rejected local workspace request: %v", err)
	}
	if got.Export != nil {
		t.Fatalf("local workspace intent unexpectedly kept cloud export plan: %+v", got.Export)
	}
}
