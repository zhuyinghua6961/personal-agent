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
	if _, err := db.Exec(ctx, `INSERT INTO agent_local_tool_calls(call_id,decision_call_id,item_index,turn_id,tool,arguments,expires_at)
		VALUES ($1,$1,0,$2,'local_delete','{"paths":["fixture.txt"]}',clock_timestamp()+interval '1 minute')`, callID, turn.TurnID); err != nil {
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

func TestLocalBashAndParallelBatchValidation(t *testing.T) {
	yes := true
	ws := &localWorkspace{Files: true, Commands: true, BashReadonly: true, ParallelRead: true, Bound: &yes}
	if !ws.allows(localBashTool) {
		t.Fatal("expected local_bash allowed when commands and bashReadonly are true")
	}
	for _, valid := range []toolRequest{
		{Name: localBashTool, Args: json.RawMessage(`{"command":"git status --short"}`)},
		{Name: localBashTool, Args: json.RawMessage(`{"command":"rg -n foo src | head -n 20","cwd":"src","label":"查找 foo"}`)},
		{Name: localBashTool, Args: json.RawMessage(`{"command":"ls","cwd":"."}`)},
	} {
		if !ws.allowsCall(valid) || !ws.allowsBatchItem(valid) {
			t.Fatalf("expected valid local_bash call %s", valid.Args)
		}
	}
	for _, invalid := range []toolRequest{
		{Name: localBashTool, Args: json.RawMessage(`{"command":""}`)},
		{Name: localBashTool, Args: json.RawMessage(`{"command":"ls","cwd":"/etc"}`)},
		{Name: localBashTool, Args: json.RawMessage(`{"command":"ls","cwd":"../outside"}`)},
		{Name: localBashTool, Args: json.RawMessage(`{"command":"ls","cwd":"a/../../outside"}`)},
		{Name: localBashTool, Args: json.RawMessage(`{"command":"ls","extra":true}`)},
		{Name: localBashTool, Args: json.RawMessage(`{"command":"ls","label":"` + strings.Repeat("a", 121) + `"}`)},
	} {
		if ws.allowsCall(invalid) || ws.allowsBatchItem(invalid) {
			t.Fatalf("accepted invalid local_bash call %s", invalid.Args)
		}
	}
	// Batch forbids mutating tools and non-read tools.
	for _, forbidden := range []toolRequest{
		{Name: "local_create", Args: json.RawMessage(`{"path":"a.txt","content":"x"}`)},
		{Name: "local_delete", Args: json.RawMessage(`{"paths":["a.txt"]}`)},
		{Name: "local_command", Args: json.RawMessage(`{"tool":"read","input":"a.txt"}`)},
		{Name: localBrowserTool, Args: json.RawMessage(`{"linkId":"0123456789abcdef0123456789abcdef"}`)},
	} {
		if ws.allowsBatchItem(forbidden) {
			t.Fatalf("local_batch unexpectedly allowed %s", forbidden.Name)
		}
	}
	// Allowed mixed readonly batch items.
	for _, allowed := range []toolRequest{
		{Name: "local_list", Args: json.RawMessage(`{"path":"."}`)},
		{Name: "local_search", Args: json.RawMessage(`{"path":".","query":"go"}`)},
		{Name: "local_read", Args: json.RawMessage(`{"path":"README.md"}`)},
		{Name: localBashTool, Args: json.RawMessage(`{"command":"git log -n 3 --oneline"}`)},
	} {
		if !ws.allowsBatchItem(allowed) {
			t.Fatalf("local_batch rejected valid readonly tool %s", allowed.Name)
		}
	}
	// Without bashReadonly (e.g. non-macOS or older client), local_bash is blocked while file reads still batch.
	filesOnly := &localWorkspace{Files: true, Commands: false, BashReadonly: false, ParallelRead: true}
	if filesOnly.allowsCall(toolRequest{Name: localBashTool, Args: json.RawMessage(`{"command":"ls"}`)}) {
		t.Fatal("local_bash allowed without bashReadonly")
	}
	if !filesOnly.allowsBatchItem(toolRequest{Name: "local_read", Args: json.RawMessage(`{"path":"README.md"}`)}) {
		t.Fatal("local_read rejected in files-only parallel workspace")
	}

	// parseAgentAction & allowedAgentAction scope checks.
	rawBatch := `{"kind":"local_batch","tools":[{"name":"local_bash","args":{"command":"git status --short"}},{"name":"local_read","args":{"path":"README.md"}}]}`
	action, err := parseAgentAction(rawBatch)
	if err != nil || action.Kind != "local_batch" || len(action.Tools) != 2 {
		t.Fatalf("parseAgentAction local_batch failed: %+v %v", action, err)
	}
	if _, err := parseAgentAction(`{"kind":"local_batch","tools":[]}`); err == nil {
		t.Fatal("accepted empty local_batch")
	}
	tooMany := make([]string, localBatchMaxTools+1)
	for i := range tooMany {
		tooMany[i] = `{"name":"local_read","args":{"path":"a.txt"}}`
	}
	if _, err := parseAgentAction(`{"kind":"local_batch","tools":[` + strings.Join(tooMany, ",") + `]}`); err == nil {
		t.Fatal("accepted >6 items in local_batch")
	}
	mainRun := agentDecisionRun{turnExecution: turnExecution{turn: &turn{localWorkspace: ws}}}
	if !mainRun.allowedAgentAction(action) {
		t.Fatal("main local run rejected valid local_batch")
	}
	cloudRun := agentDecisionRun{turnExecution: turnExecution{turn: &turn{}}}
	if cloudRun.allowedAgentAction(action) {
		t.Fatal("cloud run accepted local_batch")
	}
	childRun := agentDecisionRun{turnExecution: turnExecution{turn: &turn{localWorkspace: ws}}, attempt: &agentAttempt{}}
	if childRun.allowedAgentAction(action) {
		t.Fatal("child run accepted local_batch")
	}

	// 1 MiB evidence bound keeps large results under 1 MiB and clips above 1 MiB safely.
	large := strings.Repeat("x", 300<<10)
	threeUnder1MiB := []toolResult{
		{Name: localBashTool, Status: "succeeded", Result: object{"stdout": large}},
		{Name: "local_read", Status: "succeeded", Result: object{"text": large}},
		{Name: localBashTool, Status: "succeeded", Result: object{"stdout": large}},
	}
	kept := boundLocalToolResults(threeUnder1MiB, localBatchEvidenceLimit)
	if encoded, err := marshalJSON(kept); err != nil || len(encoded) < 900<<10 || len(encoded) > localBatchEvidenceLimit {
		t.Fatalf("expected ~900 KiB batch evidence preserved under 1 MiB cap, got len=%d err=%v", len(encoded), err)
	}
	huge := strings.Repeat("汉", 400<<10) // > 1.2 MiB UTF-8
	over1MiB := []toolResult{
		{Name: localBashTool, Status: "succeeded", Result: object{"stdout": huge}},
		{Name: "local_read", Status: "succeeded", Result: object{"text": "small"}},
	}
	clipped := boundLocalToolResults(over1MiB, localBatchEvidenceLimit)
	if encoded, err := marshalJSON(clipped); err != nil || len(encoded) > localBatchEvidenceLimit {
		t.Fatalf("clipped batch evidence still exceeded 1 MiB: len=%d err=%v", len(encoded), err)
	}
	firstObj, ok := clipped[0].Result.(object)
	if !ok || firstObj["truncated"] != true {
		t.Fatalf("expected oversized item clipped with truncated=true, got %#v", clipped[0].Result)
	}
}

func TestLocalParallelBatchExecutionReplayAndReceipts(t *testing.T) {
	db := integrationDB(t)
	ctx := t.Context()
	id, device := insertAgentTestConversation(t, db), uuid.NewString()
	if _, err := db.Exec(ctx, "UPDATE conversations SET local_device_id=$2 WHERE id=$1", id, device); err != nil {
		t.Fatal(err)
	}
	turn := startAgentTestTurn(t, db, id)
	yes := true
	turn.localWorkspace = &localWorkspace{Files: true, Commands: true, BashReadonly: true, ParallelRead: true, Bound: &yes}
	decisionID := uuid.NewString()
	if _, err := db.Exec(ctx, `INSERT INTO agent_decisions (turn_id,position,model_call_id,instruction_cursor,action)
		VALUES ($1,1,$2,0,$3)`, turn.TurnID, decisionID,
		`{"kind":"local_batch","tools":[{"name":"local_bash","args":{"command":"echo first"}},{"name":"local_read","args":{"path":"README.md"}}]}`); err != nil {
		t.Fatal(err)
	}
	run := agentDecisionRun{turnExecution: turnExecution{db: db, turn: turn}}
	tools := []toolRequest{
		{Name: localBashTool, Args: json.RawMessage(`{"command":"echo first"}`)},
		{Name: "local_read", Args: json.RawMessage(`{"path":"README.md"}`)},
	}
	service := Service{db: db}
	local := context.WithValue(ctx, localDeviceKey{}, device)

	done := make(chan []toolResult, 1)
	errCh := make(chan error, 1)
	go func() {
		res, err := run.executeLocalBatch(ctx, decisionID, tools, time.Now().Add(15*time.Second))
		if err != nil {
			errCh <- err
			return
		}
		done <- res
	}()

	var pending []localToolRequest
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		var err error
		pending, err = pendingLocalCalls(local, db, id)
		if err != nil {
			t.Fatal(err)
		}
		if len(pending) == 2 {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if len(pending) != 2 {
		t.Fatalf("expected 2 pending batch calls, got %d", len(pending))
	}
	if pending[0].DecisionCallID != decisionID || pending[0].ItemIndex != 0 || pending[1].DecisionCallID != decisionID || pending[1].ItemIndex != 1 {
		t.Fatalf("unexpected pending batch metadata: %+v", pending)
	}
	// Submit receipts out of order (index 1 first, then index 0 with >64 KiB payload to verify 1 MiB receipt acceptance).
	bigOut := strings.Repeat("a", 80<<10)
	for _, item := range []struct {
		callID string
		result string
	}{
		{pending[1].CallID, `{"output":{"text":"readme body"}}`},
		{pending[0].CallID, `{"command":{"stdout":"` + bigOut + `","exitCode":0,"end":"exited"}}`},
	} {
		body := `{"callId":"` + item.callID + `","status":"succeeded","result":` + item.result + `}`
		req := httptest.NewRequestWithContext(local, "POST", "/", strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		if err := service.submitLocalToolReceipt(&request{Request: req, ResponseWriter: httptest.NewRecorder(),
			account: account{ID: agentTestAccount}}, id, turn.TurnID); err != nil {
			t.Fatalf("submit receipt %s failed: %v", item.callID, err)
		}
	}

	select {
	case err := <-errCh:
		t.Fatalf("executeLocalBatch failed: %v", err)
	case results := <-done:
		if len(results) != 2 || results[0].Name != localBashTool || results[0].Status != "succeeded" ||
			results[1].Name != "local_read" || results[1].Status != "succeeded" {
			t.Fatalf("unexpected batch results: %+v", results)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("executeLocalBatch timed out waiting for receipts")
	}

	// Replaying executeLocalBatch after takeover returns the committed receipts idempotently without duplicating rows.
	replayed, err := run.executeLocalBatch(ctx, decisionID, tools, time.Now().Add(15*time.Second))
	if err != nil || len(replayed) != 2 || replayed[0].Status != "succeeded" || replayed[1].Status != "succeeded" {
		t.Fatalf("replay executeLocalBatch failed: %+v %v", replayed, err)
	}
	var count int
	if err := db.QueryRow(ctx, `SELECT count(*) FROM agent_local_tool_calls WHERE decision_call_id=$1`, decisionID).Scan(&count); err != nil || count != 2 {
		t.Fatalf("expected 2 rows for decision_call_id, got %d (%v)", count, err)
	}
}

func TestLocalBrowserPageParsingBudgetAndSubmission(t *testing.T) {
	validPayload := map[string]any{
		"url":        "http://localhost:5173/dashboard",
		"title":      "Dashboard",
		"zone":       "loopback",
		"text":       "Total users: 42",
		"clipped":    false,
		"capturedAt": "2027-01-02T15:00:00Z",
		"consoleErrors": []any{
			map[string]any{"level": "error", "message": "TypeError: map is not a function", "source": "http://localhost:5173/App.tsx", "line": float64(42)},
		},
	}
	parsed, ok := parseLocalBrowserPage(validPayload)
	if !ok || parsed == nil || parsed.URL != "http://localhost:5173/dashboard" || parsed.Zone != "loopback" || len(parsed.ConsoleErrors) != 1 || parsed.ConsoleErrors[0].Line != 42 {
		t.Fatalf("expected valid localBrowserPage, got ok=%v page=%+v", ok, parsed)
	}

	// Blank white-screen page (empty text + empty consoleErrors) is valid when URL and zone are valid.
	if blank, ok := parseLocalBrowserPage(map[string]any{"url": "http://192.168.1.5:8080", "zone": "private"}); !ok || blank == nil {
		t.Fatalf("expected blank page with valid URL to parse, got ok=%v", ok)
	}

	// Reject invalid URLs, credentials, unknown fields, invalid zones, oversized text, and too many console entries.
	tooManyErrors := make([]any, localBrowserConsoleMaxEntries+1)
	for i := range tooManyErrors {
		tooManyErrors[i] = map[string]any{"level": "error", "message": "err"}
	}
	for name, bad := range map[string]map[string]any{
		"file scheme":     {"url": "file:///etc/passwd", "zone": "loopback"},
		"url credentials": {"url": "https://user:pass@example.com", "zone": "public"},
		"bad zone":        {"url": "https://example.com", "zone": "other"},
		"unknown field":   {"url": "https://example.com", "zone": "public", "extra": true},
		"oversized text":  {"url": "https://example.com", "zone": "public", "text": strings.Repeat("a", localBrowserPageTextLimit+1)},
		"too many logs":   {"url": "https://example.com", "zone": "public", "consoleErrors": tooManyErrors},
		"bad timestamp":   {"url": "https://example.com", "zone": "public", "capturedAt": "not-a-time"},
	} {
		if _, ok := parseLocalBrowserPage(bad); ok {
			t.Fatalf("accepted invalid browserPage (%s)", name)
		}
	}

	// Idempotency comparison must detect browserPage differences.
	wsA := &localWorkspace{Files: true, Commands: true, BrowserPage: parsed}
	parsedCopy := *parsed
	parsedCopy.ConsoleErrors = append([]localBrowserConsoleEntry(nil), parsed.ConsoleErrors...)
	wsB := &localWorkspace{Files: true, Commands: true, BrowserPage: &parsedCopy}
	if !sameLocalWorkspace(wsA, wsB) {
		t.Fatal("sameLocalWorkspace failed for equal browserPage values")
	}
	parsedDiff := parsedCopy
	parsedDiff.Title = "Other"
	if sameLocalWorkspace(wsA, &localWorkspace{Files: true, Commands: true, BrowserPage: &parsedDiff}) {
		t.Fatal("sameLocalWorkspace matched distinct browserPage titles")
	}

	// Tight budget trims long page text while preserving URL, title, and console errors as untrusted user evidence.
	longPage := &localBrowserPage{
		URL:           "http://localhost:5173/app",
		Title:         "Local App",
		Zone:          "loopback",
		Text:          strings.Repeat("Visible page paragraph. ", 400),
		ConsoleErrors: []localBrowserConsoleEntry{{Level: "error", Message: "Uncaught ReferenceError: foo is not defined", Line: 12}},
	}
	input := chatInput{Messages: []message{{Role: "user", Content: "帮我修这个报错"}}}
	budget := modelBudget{ContextWindow: 1800, OutputReserve: 128}
	if !addLocalBrowserPageEvidence(budget, &input, nil, longPage) {
		t.Fatal("expected trimmed browserPage evidence to fit budget")
	}
	if len(input.Messages) != 2 || !strings.HasPrefix(input.Messages[0].Content, localBrowserContextPrefix) ||
		!strings.Contains(input.Messages[0].Content, "Uncaught ReferenceError") || !strings.Contains(input.Messages[0].Content, `"clipped":true`) {
		t.Fatalf("unexpected injected browserPage message: %+v", input.Messages)
	}

	// readTurnSubmission accepts browserPage + up to 2 image attachmentIds on local device, rejects >2 attachments.
	deviceCtx := context.WithValue(context.Background(), localDeviceKey{}, uuid.NewString())
	makeSubmissionReq := func(body string) error {
		req := httptest.NewRequestWithContext(deviceCtx, "POST", "/v1/conversations", strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Idempotency-Key", uuid.NewString())
		_, err := readTurnSubmission(&request{Request: req, ResponseWriter: httptest.NewRecorder()})
		return err
	}
	img1, img2, img3 := uuid.NewString(), uuid.NewString(), uuid.NewString()
	okBody := `{"modelId":"deepseek/chat","content":"看下截图和报错","attachmentIds":["` + img1 + `","` + img2 + `"],"localWorkspace":{"instructions":"","files":true,"commands":true,"bound":true,"browserRead":true,"browserPage":{"url":"http://localhost:5173","title":"Vite","zone":"loopback","text":"hello","consoleErrors":[{"level":"error","message":"boom","line":3}]}}}`
	if err := makeSubmissionReq(okBody); err != nil {
		t.Fatalf("expected local submission with browserPage and 2 attachments to succeed: %v", err)
	}
	tooManyImgBody := `{"modelId":"deepseek/chat","content":"看下截图","attachmentIds":["` + img1 + `","` + img2 + `","` + img3 + `"],"localWorkspace":{"instructions":"","files":true,"commands":true,"bound":true}}`
	if err := makeSubmissionReq(tooManyImgBody); err == nil {
		t.Fatal("expected >2 attachments on local turn to be rejected")
	}
}
