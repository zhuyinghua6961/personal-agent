package backend

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/modelcontextprotocol/go-sdk/mcp"
	"personal-agent/backend-go/internal/skills"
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
		result, err := run.executeAgentDecision(ctx, position, nil, time.Now(), chatInput{}, modelBudget{})
		if err != nil || result.Error != test.code || result.MCP != nil {
			t.Fatalf("MCP decision %d: %+v %v", position, result, err)
		}
	}
	var dispatched int
	if err := db.QueryRow(ctx, "SELECT count(*) FROM agent_decisions WHERE turn_id=$1 AND action_started_at IS NOT NULL",
		parent.TurnID).Scan(&dispatched); err != nil || dispatched != 0 {
		t.Fatalf("a blocked MCP call was marked for dispatch: count=%d err=%v", dispatched, err)
	}
	// Older calls may only have their connection snapshot on the approval.
	// The saved payload remains readable while the exact connection is active.
	position, callID := len(calls)+1, uuid.NewString()
	pinned := mcpInvocation{Revision: parent.mcpSnapshot[0], Name: "Orders", Tool: tool, Args: json.RawMessage(`{"id":"42"}`)}
	if _, err := db.Exec(ctx, `INSERT INTO agent_decisions(turn_id,position,model_call_id,instruction_cursor,action,action_result)
		VALUES ($1,$2,$3,0,$4,'{"mcp":{"result":{"quantity":18}}}')`, parent.TurnID, position, callID, calls[0].action); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(ctx, `INSERT INTO agent_mcp_confirmations(call_id,invocation,target,expires_at,decision)
		VALUES ($1,$2,'example.com',$3,'allow')`, callID, pinned, parent.agentDeadline); err != nil {
		t.Fatal(err)
	}
	replay := func() agentDecisionResult {
		t.Helper()
		result, err := run.executeAgentDecision(ctx, position, nil, time.Now(), chatInput{}, modelBudget{})
		if err != nil {
			t.Fatal(err)
		}
		return result
	}
	if result := replay(); result.Error != "" || result.MCP == nil {
		t.Fatalf("valid saved MCP result missing: %+v", result)
	}
	if _, err := db.Exec(ctx, "UPDATE mcp_connections SET enabled=false WHERE id=$1", connectionID); err != nil {
		t.Fatal(err)
	}
	if result := replay(); result.Error != "MCP_CONNECTION_CHANGED" || result.MCP != nil {
		t.Fatalf("revoked MCP source still in decision context: %+v", result)
	}

}

func TestAgentMCPConversationApproval(t *testing.T) {
	db := integrationDB(t)
	ctx := t.Context()
	conversation := insertAgentTestConversation(t, db)
	parent := startAgentTestTurn(t, db, conversation)
	addCall := func(parent *turn, position int) (string, mcpInvocation) {
		t.Helper()
		id, connection := uuid.NewString(), uuid.NewString()
		call := mcpInvocation{Revision: mcpRevision{ID: connection, Version: 1}, Name: "Orders",
			Tool: mcpTool{Name: "lookup", Title: "Lookup order"}, Args: json.RawMessage(`{}`)}
		if _, err := db.Exec(ctx, `INSERT INTO mcp_connections(id,account_id,name,endpoint,enabled)
			VALUES($1,$2,'Orders','https://example.com/mcp',true)`, connection, parent.accountID); err != nil {
			t.Fatal(err)
		}
		if _, err := db.Exec(ctx, `INSERT INTO agent_decisions(turn_id,position,model_call_id,instruction_cursor,action,mcp_invocation)
			VALUES($1,$2,$3,0,'{"kind":"mcp","tool":{"name":"mcp_1","args":{}}}',$4)`, parent.TurnID, position, id, call); err != nil {
			t.Fatal(err)
		}
		return id, call
	}
	first, _ := addCall(parent, 1)
	second, secondCall := addCall(parent, 2)
	skipped, _ := addCall(parent, 3)
	if _, err := db.Exec(ctx, `INSERT INTO agent_mcp_confirmations(call_id,invocation,target,expires_at,decision)
		SELECT model_call_id,mcp_invocation,'example.com',$2,CASE WHEN model_call_id=$3 THEN 'skip' END
		FROM agent_decisions WHERE turn_id=$1`, parent.TurnID, parent.agentDeadline, skipped); err != nil {
		t.Fatal(err)
	}
	store := agentTaskStore{db}
	if err := store.decideAgentMCP(ctx, parent.accountID, conversation, parent.TurnID, first, mcpAllowConversation); err != nil {
		t.Fatal(err)
	}
	run := agentDecisionRun{turnExecution: turnExecution{db: db, turn: parent}}
	if decision, err := run.waitAgentMCPConfirmation(ctx, second, secondCall, "https://example.com/mcp", *parent.agentDeadline); err != nil || decision != "allow" {
		t.Fatalf("concurrent call to another connection: %q %v", decision, err)
	}
	var prior string
	if err := db.QueryRow(ctx, `SELECT decision FROM agent_mcp_confirmations WHERE call_id=$1`, skipped).Scan(&prior); err != nil || prior != "skip" {
		t.Fatalf("earlier skip was overwritten: %q %v", prior, err)
	}
	if err := cancelConversationTurn(ctx, db, parent.accountID, conversation, parent.TurnID); err != nil {
		t.Fatal(err)
	}
	for _, sameConversation := range []bool{true, false} {
		id := conversation
		if !sameConversation {
			id = insertAgentTestConversation(t, db)
		}
		next := startAgentTestTurn(t, db, id)
		callID, call := addCall(next, 1)
		wait, cancel := context.WithCancel(ctx)
		run := agentDecisionRun{turnExecution: turnExecution{db: db, turn: next}, park: func() func(context.Context) error {
			cancel() // Reaching the wait loop means the call requested confirmation.
			return func(ctx context.Context) error { return ctx.Err() }
		}}
		decision, err := run.waitAgentMCPConfirmation(wait, callID, call, "https://example.com/mcp", *next.agentDeadline)
		cancel()
		if sameConversation && (decision != "allow" || err != nil) || !sameConversation && !errors.Is(err, context.Canceled) {
			t.Fatalf("MCP on later turn (same conversation=%v): %q %v", sameConversation, decision, err)
		}
	}
}

func TestAgentMCPConfirmationResumesChildWithSharedWorkerSlot(t *testing.T) {
	for _, tc := range []struct{ format, decision string }{{"markdown", mcpAllowConversation}, {"xlsx", "allow"}} {
		t.Run(tc.format, func(t *testing.T) {
			checkAgentMCPConfirmationAndFile(t, tc.format, tc.decision)
		})
	}
}

func checkAgentMCPConfirmationAndFile(t *testing.T, format, approvalDecision string) {
	t.Helper()
	t.Setenv("DOCUMENT_EXPORTS_ENABLED", "true")
	db := integrationDB(t)
	conversation := insertAgentTestConversation(t, db)
	parent := startAgentTestTurn(t, db, conversation)
	ctx, stop := context.WithTimeout(t.Context(), 12*time.Second)
	defer stop()
	var published bytes.Buffer
	storage := newEvalStorage(t, &published)
	toolFile := turnAttachment{id: uuid.NewString(), name: "orders.csv", mime: "text/csv", status: "ready"}
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := db.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec("INSERT INTO stored_objects(id,object_key,filename,content_type,size_bytes) VALUES($1,$1::uuid::text,$2,$3,50)",
		toolFile.id, toolFile.name, toolFile.mime)
	exec("INSERT INTO conversation_files(object_id,conversation_id) VALUES($1,$2)", toolFile.id, conversation)
	exec("INSERT INTO attachment_documents(attachment_id,status,segment_count) VALUES($1,'ready',2)", toolFile.id)
	exec(`INSERT INTO attachment_document_segments(attachment_id,ordinal,source_id,line_start,line_end,content,location)
		VALUES ($1,1,'l1-1',1,1,'SKU,Quantity',$2),($1,2,'l2-2',2,2,'42,16',$3)`, toolFile.id,
		documentLocation{Row: 1, Header: true, Cells: []documentCell{{Column: "SKU", Value: "SKU"}, {Column: "Quantity", Value: "Quantity"}}},
		documentLocation{Row: 2, Cells: []documentCell{{Column: "SKU", Type: "text", Value: "42"}, {Column: "Quantity", Type: "number", Value: "16"}}})
	skill, _ := skills.Find(skills.GenerateID)
	exec("UPDATE conversation_turns SET skill_catalog=$2 WHERE id=$1", parent.TurnID, []pinnedSkill{{skill, skill.Prompt}})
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
		if strings.Contains(input.AgentStep.Instructions, "The user requested a "+format+" file") {
			var fileID string
			var taskID string
			if err := db.QueryRow(r.Context(), `SELECT p.object_id,x.task_id FROM agent_artifacts p
				JOIN agent_decisions d ON d.model_call_id=p.call_id JOIN agent_task_attempts x ON x.id=d.attempt_id
				WHERE d.turn_id=$1`, parent.TurnID).Scan(&fileID, &taskID); err != nil {
				t.Error(err)
				w.WriteHeader(http.StatusInternalServerError)
				return
			}
			value = fmt.Sprintf(`{"kind":"finalize","tasks":[{"taskId":%q,"version":1}],"artifactId":%q}`, taskID, fileID)
		} else if input.AgentStep.Kind == "report" {
			value = "The other task finished."
			if strings.Contains(string(messages), "Check order") {
				if !strings.Contains(string(messages), `\"quantity\":\"18\"`) ||
					!strings.Contains(string(messages), `\"sum\":\"16\"`) {
					t.Errorf("missing committed MCP or table result: %s", messages)
				}
				if input.SkillInstructions != "" {
					value = "# Order 42\n\n| SKU | MCP stock | Uploaded count | Difference |\n| --- | --- | --- | --- |\n| 42 | 18 | 16 | 2 |"
				} else {
					if !strings.Contains(string(messages), fmt.Sprintf(`\"format\":\"%s\"`, format)) {
						t.Errorf("report missed the published file: %s", messages)
					}
					value = "Order 42 has 18 units."
				}
			}
		} else if strings.Contains(string(messages), "Check order") {
			switch {
			case !strings.Contains(string(messages), "Committed action and result"):
				value = `{"kind":"mcp","tool":{"name":"mcp_1","args":{"id":"42"}}}`
			case !strings.Contains(string(messages), "table_group"):
				value = `{"kind":"tool","tool":{"name":"table_group","args":{"range":{"file":1,"start":2,"end":2},"key":"SKU","amount":"Quantity","filters":[{"column":"SKU","operator":"eq","value":"42"}]}}}`
			case !strings.Contains(string(messages), `\"artifact\"`) && !strings.Contains(string(messages), "generate-file"):
				value = fmt.Sprintf(`{"kind":"skill","skill":{"id":"generate-file","format":%q}}`, format)
			}
		}
		if input.AgentStep.ReportEnvelope {
			report, _ := marshalJSON(object{"reportVersion": 1, "report": value, "sourceCallIds": []string{}, "unresolved": []string{}})
			value = string(report)
		}
		frame, _ := marshalJSON(object{"text": value})
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprintf(w, "event: delta\ndata: %s\n\nevent: done\ndata: {}\n\n", frame)
	}))
	defer runtime.Close()
	execution := turnExecution{db: db, client: &runtimeClient{base: runtime.URL, token: "fixture", timeout: time.Second},
		turn: parent, storage: storage, connectMCP: connect}
	if _, err := execution.mcpCatalog(ctx, "Check order", nil); err != nil {
		t.Fatal(err)
	}
	store := agentTaskStore{db}
	first := newAgentTestCommand("create")
	first.Spec.Goal = "Check order"
	first.Spec.AttachmentIDs = []string{toolFile.id}
	task, err := store.command(ctx, parent, first)
	if err != nil {
		t.Fatal(err)
	}
	work, cancel := context.WithCancel(ctx)
	done := make(chan error, 1)
	go func() { done <- execution.serveAgentAttempts(work, make(chan struct{}, 1), []turnAttachment{toolFile}) }()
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
		var data struct {
			Calls             []agentMCPConfirmation
			AllowConversation bool
		}
		if err := json.Unmarshal(response.Body.Bytes(), &data); err != nil {
			t.Fatal(err)
		}
		if !data.AllowConversation {
			t.Fatal("confirmation endpoint did not advertise conversation approval")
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
		req := httptest.NewRequestWithContext(reqCtx, "POST", "/", strings.NewReader(fmt.Sprintf(`{"decision":%q}`, approvalDecision)))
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
	if err != nil || len(result.Tasks) != 1 {
		t.Fatalf("no task result: %+v %v", result, err)
	}
	if result.Reason != "ready" || string(result.Tasks[0].Report) != `"Order 42 has 18 units."` || remoteCalls.Load() != 1 {
		rows, _ := queryRows(ctx, db, `SELECT concat(position,':',action,' => ',action_result,' ',error_code)
			FROM agent_decisions WHERE attempt_id=$1 ORDER BY position LIMIT 5`, func(row rowScanner) (string, error) {
			var step string
			err := row.Scan(&step)
			return step, err
		}, result.Tasks[0].AttemptID)
		t.Fatalf("same-child resume: %+v %v, calls=%d, decisions=%v", result, err, remoteCalls.Load(), rows)
	}
	artifacts := result.Tasks[0].Artifacts
	if len(artifacts) != 1 || artifacts[0].Format != format {
		t.Fatalf("unexpected published work: %+v", artifacts)
	}
	const expectedRow = "| 42 | 18 | 16 | 2 |"
	if format == "markdown" && !strings.Contains(published.String(), expectedRow) {
		t.Fatalf("unexpected Markdown content: %s", published.String())
	}
	if format == "xlsx" {
		checkAgentReconciliationWorkbook(t, published.Bytes())
	}
	attestation := func(path string, handler func(*request) error) []storedFile {
		t.Helper()
		out := httptest.NewRecorder()
		req := httptest.NewRequestWithContext(reqCtx, "GET", path, nil)
		if err := handler(&request{Request: req, ResponseWriter: out, account: account{ID: agentTestAccount}}); err != nil {
			t.Fatal(err)
		}
		var data struct{ Files []storedFile }
		if err := json.Unmarshal(out.Body.Bytes(), &data); err != nil {
			t.Fatal(err)
		}
		return data.Files
	}
	sidebar := attestation("/", service.listFiles)
	library := attestation("/?source=generated", service.listAccountFiles)
	if len(sidebar) != 2 || len(library) != 1 || sidebar[1].ID != artifacts[0].ID || library[0].ID != artifacts[0].ID ||
		sidebar[1].AgentSource == nil || library[0].AgentSource == nil || *sidebar[1].AgentSource != *library[0].AgentSource ||
		library[0].AgentSource.SessionID != task.SessionID || library[0].AgentSource.ActivityID == "" {
		t.Fatalf("incorrect file provenance: %+v %+v", sidebar, library)
	}
	route.URLParams.Add("agentID", task.SessionID)
	req := httptest.NewRequestWithContext(reqCtx, "GET", "/?at="+library[0].AgentSource.ActivityID, nil)
	response := httptest.NewRecorder()
	if err := service.getAgentSession(&request{Request: req, ResponseWriter: response, account: account{ID: agentTestAccount}}); err != nil {
		t.Fatal(err)
	}
	var trace struct{ Items []agentActivity }
	if err := json.Unmarshal(response.Body.Bytes(), &trace); err != nil || len(trace.Items) == 0 || trace.Items[0].Artifact == nil ||
		trace.Items[0].Artifact.ID != artifacts[0].ID || trace.Items[0].ID != library[0].AgentSource.ActivityID {
		t.Fatalf("source thread: %s %v", response.Body.String(), err)
	}
	parent.exportPlan = &documentExport{Format: format}
	main := agentDecisionRun{turnExecution: execution}
	decision, err := main.runAgentDecisions(ctx, chatInput{
		contextInput: contextInput{ModelID: "mock/chat"},
		Messages:     []message{{Role: "user", Content: "核对库存并生成 " + format + " 文件。"}},
	}, modelBudget{ContextWindow: 16000, OutputReserve: 1024}, []turnAttachment{toolFile})
	if err != nil || decision.AdoptedArtifact == nil || decision.AdoptedArtifact.ID != artifacts[0].ID {
		t.Fatalf("main Agent did not adopt the same file: %+v %v", decision, err)
	}
}

func checkAgentReconciliationWorkbook(t *testing.T, data []byte) {
	t.Helper()
	workbook, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		t.Fatal(err)
	}
	readEntry := func(name string) []byte {
		t.Helper()
		entry, err := workbook.Open(name)
		if err != nil {
			t.Fatal(err)
		}
		defer entry.Close()
		content, err := io.ReadAll(entry)
		if err != nil {
			t.Fatal(err)
		}
		return content
	}
	var stringsTable struct {
		Items []string `xml:"si>t"`
	}
	if err := xml.Unmarshal(readEntry("xl/sharedStrings.xml"), &stringsTable); err != nil {
		t.Fatal(err)
	}
	var sheet struct {
		Rows []struct {
			Cells []struct {
				Type string `xml:"t,attr"`
				Text string `xml:"v"`
			} `xml:"c"`
		} `xml:"sheetData>row"`
	}
	if err := xml.Unmarshal(readEntry("xl/worksheets/sheet1.xml"), &sheet); err != nil {
		t.Fatal(err)
	}
	var rows [][]string
	for _, row := range sheet.Rows {
		values := make([]string, 0, len(row.Cells))
		for _, cell := range row.Cells {
			value := cell.Text
			if cell.Type == "s" {
				index, err := strconv.Atoi(value)
				if err != nil || index < 0 || index >= len(stringsTable.Items) {
					t.Fatalf("invalid shared string reference %q", value)
				}
				value = stringsTable.Items[index]
			}
			values = append(values, value)
		}
		rows = append(rows, values)
	}
	expected := [][]string{{"SKU", "MCP stock", "Uploaded count", "Difference"}, {"42", "18", "16", "2"}}
	if !slices.EqualFunc(rows, expected, slices.Equal[[]string]) {
		t.Fatalf("unexpected reconciled workbook cells: %v", rows)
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

func TestAgentNetworkStopRevokesPendingMCP(t *testing.T) {
	for _, prior := range []string{"pending", "allow"} {
		t.Run(prior, func(t *testing.T) {
			db := integrationDB(t)
			conversation := insertAgentTestConversation(t, db)
			parent := startAgentTestTurn(t, db, conversation)
			ctx := t.Context()
			store := agentTaskStore{db}
			tool := mcpTool{Name: "lookup", Title: "Lookup", Input: json.RawMessage(`{"type":"object"}`)}
			connection := uuid.NewString()
			if _, err := db.Exec(ctx, `INSERT INTO mcp_connections(id,account_id,name,endpoint,automatic,enabled,tools)
				VALUES($1,$2,'orders','https://example.com/mcp',true,true,$3)`, connection, parent.accountID, []mcpTool{tool}); err != nil {
				t.Fatal(err)
			}
			callID := uuid.NewString()
			invocation := mcpInvocation{Revision: mcpRevision{ID: connection, Version: 1}, Name: "orders", Tool: tool, Args: json.RawMessage(`{}`)}
			if _, err := db.Exec(ctx, `INSERT INTO agent_decisions(turn_id,position,model_call_id,instruction_cursor,action,mcp_invocation)
				VALUES($1,1,$2,0,'{"kind":"mcp","tool":{"name":"mcp_1","args":{}}}',$3)`, parent.TurnID, callID, invocation); err != nil {
				t.Fatal(err)
			}
			if _, err := db.Exec(ctx, `INSERT INTO agent_mcp_confirmations(call_id,invocation,target,expires_at)
				VALUES($1,$2,'example.com',$3)`, callID, invocation, *parent.agentDeadline); err != nil {
				t.Fatal(err)
			}
			if prior == "allow" {
				if err := store.decideAgentMCP(ctx, parent.accountID, conversation, parent.TurnID, callID, "allow"); err != nil {
					t.Fatal(err)
				}
			}
			if _, err := store.submitInstruction(ctx, parent.accountID, conversation, parent.TurnID, uuid.NewString(), "不要联网"); err != nil {
				t.Fatal(err)
			}
			err := store.decideAgentMCP(ctx, parent.accountID, conversation, parent.TurnID, callID, "allow")
			if (prior == "pending" && !errors.Is(err, agentMCPStale)) || (prior == "allow" && err != nil) {
				t.Fatalf("confirmation receipt after stop (%s): %v", prior, err)
			}
			execution := agentDecisionRun{turnExecution: turnExecution{db: db, turn: parent, connectMCP: func(context.Context, string, string) (*mcpSession, error) {
				t.Error("MCP transport started after the user stopped networking")
				return nil, upstreamError
			}}}
			result, err := execution.executeAgentDecision(ctx, 1, nil, *parent.agentDeadline, chatInput{}, modelBudget{})
			if err != nil || result.Error != agentMCPNetworkDenied.Code || result.MCP != nil {
				t.Fatalf("stopped MCP action: %+v %v", result, err)
			}
		})
	}
}
