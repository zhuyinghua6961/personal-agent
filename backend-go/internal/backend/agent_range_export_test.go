package backend

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/minio/minio-go/v7"
	"github.com/minio/minio-go/v7/pkg/credentials"
	"github.com/modelcontextprotocol/go-sdk/mcp"
	"github.com/xuri/excelize/v2"
)

func TestAgentMCPRangeExportAppendsReconciliationSheet(t *testing.T) {
	t.Setenv("DOCUMENT_EXPORTS_ENABLED", "true")
	db := integrationDB(t)
	parent := startAgentTestTurn(t, db, insertAgentTestConversation(t, db))
	ctx, stop := context.WithDeadline(t.Context(), *parent.agentDeadline)
	defer stop()
	runSQL := func(query string, values ...any) {
		t.Helper()
		if _, err := db.Exec(ctx, query, values...); err != nil {
			t.Fatal(err)
		}
	}
	const request = "Export columns A:B of row 3 from orders.csv unchanged and check the quantity against MCP order 0007."
	fileID := uuid.NewString()
	runSQL("UPDATE conversation_messages SET content=$2 WHERE id=$1", parent.UserID, request)
	runSQL("INSERT INTO stored_objects(id,object_key,filename,content_type,size_bytes) VALUES($1,'data.csv','orders.csv','text/csv',80)", fileID)
	runSQL("INSERT INTO conversation_files(object_id,conversation_id,message_id) VALUES($1,$2,$3)", fileID, parent.conversationID, parent.UserID)
	runSQL("INSERT INTO attachment_documents(attachment_id,status,segment_count) VALUES($1,'ready',2)", fileID)
	runSQL(`INSERT INTO attachment_document_segments(attachment_id,ordinal,source_id,line_start,line_end,content,location)
		VALUES($1,1,'l1-1',1,1,'SKU,Quantity,Note',$2),($1,2,'l3-3',3,3,'0007,16,keep',$3)`, fileID,
		documentLocation{Row: 1, Header: true, Cells: []documentCell{{Column: "SKU", Value: "SKU"}, {Column: "Quantity", Value: "Quantity"}}},
		documentLocation{Row: 3, Cells: []documentCell{{Column: "SKU", Type: "text", Value: "0007"}, {Column: "Quantity", Type: "number", Value: "16"}}})
	parent.exportPlan = &documentExport{Format: "xlsx", Table: &exportTableRange{Attachment: 1, FirstRow: 3, LastRow: 3, FirstColumn: 1, LastColumn: 2}, TableFileID: fileID}
	parent.hasAttachments = true
	runSQL("UPDATE conversation_turns SET export_plan=$2,attachment_ids=ARRAY[$3::uuid] WHERE id=$1", parent.TurnID, parent.exportPlan, fileID)
	var uploaded bytes.Buffer
	const csv = "SKU,Quantity,Note\nseed,9,before\n0007,16,keep\nseed,20,after\n"
	objects := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("ETag", `"range-fixture"`)
		if r.Method == http.MethodPut && strings.HasPrefix(r.URL.Path, "/fixture/files/") {
			_, err := io.Copy(&uploaded, r.Body)
			if err != nil {
				t.Error(err)
			}
			return
		}
		http.ServeContent(w, r, "orders.csv", time.Unix(1, 0), strings.NewReader(csv))
	}))
	defer objects.Close()
	core, err := minio.NewCore(strings.TrimPrefix(objects.URL, "http://"), &minio.Options{
		Creds: credentials.NewStaticV4("fixture", "fixture", ""), Region: "us-east-1", BucketLookup: minio.BucketLookupPath,
	})
	if err != nil {
		t.Fatal(err)
	}
	storage := &objectStorage{Core: *core, bucket: "fixture"}

	var mcpCalls atomic.Int32
	server := mcp.NewServer(&mcp.Implementation{Name: "fixture", Version: "1"}, nil)
	mcp.AddTool(server, &mcp.Tool{Name: "lookup", Title: "Lookup inventory order"}, func(_ context.Context, _ *mcp.CallToolRequest, input struct {
		ID string `json:"id"`
	}) (*mcp.CallToolResult, map[string]string, error) {
		mcpCalls.Add(1)
		return nil, map[string]string{"order": input.ID, "quantity": "18"}, nil
	})
	endpoint := httptest.NewTLSServer(mcp.NewStreamableHTTPHandler(func(*http.Request) *mcp.Server { return server }, nil))
	defer endpoint.Close()
	connect := func(ctx context.Context, address, secret string) (*mcpSession, error) {
		return connectMCP(ctx, address, secret, endpoint.Client().Transport.(*http.Transport).Clone())
	}
	connection := uuid.NewString()
	session, err := connect(ctx, endpoint.URL, "")
	if err != nil {
		t.Fatal(err)
	}
	tools, err := session.tools(ctx, "")
	session.close()
	if err != nil || len(tools) != 1 {
		t.Fatalf("discover fixture: %+v %v", tools, err)
	}
	runSQL(`INSERT INTO mcp_connections(id,account_id,name,endpoint,automatic,enabled,tools)
		VALUES($1,$2,'Inventory',$3,true,true,$4)`, connection, parent.accountID, endpoint.URL, tools)
	parent.mcpSnapshot = []mcpRevision{{ID: connection, Version: 1}}
	parent.mcpSelection = &mcpSelection{Mode: "auto"}
	runSQL("UPDATE conversation_turns SET mcp_selection=$2,mcp_snapshot=$3 WHERE id=$1", parent.TurnID, parent.mcpSelection, parent.mcpSnapshot)

	var steps, finalCalls atomic.Int32
	runtime := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/internal/v1/models":
			_, _ = fmt.Fprint(w, `{"models":[{"id":"mock/chat","name":"Chat","providerId":"mock","providerName":"Mock","intentPriority":1}]}`)
		case "/internal/v1/llm/context":
			_, _ = fmt.Fprint(w, `{"contextWindow":32000,"outputReserve":1024,"tokenizer":"utf8","upstreamModel":"chat","systemPrompt":"system","summaryPrompt":"summary"}`)
		case "/internal/v1/llm/intent":
			var intent intentQuestion
			if err := json.NewDecoder(r.Body).Decode(&intent); err != nil || intent.ExportRange == nil ||
				*intent.ExportRange != *parent.exportPlan.Table {
				t.Errorf("Intent did not receive the selected export range: %+v %v", intent.ExportRange, err)
			}
			_ = json.NewEncoder(w).Encode(object{"text": `{"web":"none","attachment":false,"clarify":false,"links":[],"topic":"","skill":{"id":"table-transform"},"mcp":[{"name":"mcp_1","args":{"id":"0007"}}]}`})
		case "/internal/v1/llm/stream":
			var input chatInput
			if err := json.NewDecoder(r.Body).Decode(&input); err != nil {
				t.Error(err)
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			var output string
			if input.AgentStep == nil {
				finalCalls.Add(1)
				if input.OutputContract == nil || input.OutputContract.ID != "export_range_review" {
					t.Errorf("final answer missing export_range_review contract: %+v", input.OutputContract)
				}
				messages, _ := marshalJSON(input.Messages)
				if !strings.Contains(input.SkillInstructions, "exactly one reconciliation sheet") ||
					!strings.Contains(string(messages), `\"quantity\":\"18\"`) || !strings.Contains(string(messages), `\"sum\":\"16\"`) {
					t.Errorf("missing committed comparison evidence: %s", messages)
				}
				output = `{"title":"Check inventory","sheets":[{"name":"override","headers":["SKU","Table","MCP","Difference"],"rows":[[{"text":"0007"},{"number":16},{"number":18},{"number":2}]]}]}`
			} else {
				if input.OutputContract != nil && input.OutputContract.ID == "export_range_review" {
					t.Error("range review contract leaked into an Agent step")
				}
				switch steps.Add(1) {
				case 1:
					if !slices.ContainsFunc(input.Messages, func(msg message) bool {
						return strings.Contains(msg.Content, "MCP lookups identified for the current request") && strings.Contains(msg.Content, "0007")
					}) {
						t.Error("validated MCP lookup was not passed to the agent")
					}
					output = `{"kind":"mcp","tool":{"name":"mcp_1","args":{"id":"0007"}}}`
				case 2:
					output = `{"kind":"tool","tool":{"name":"table_group","args":{"range":{"file":1,"start":3,"end":3},"key":"SKU","amount":"Quantity","filters":[{"column":"SKU","operator":"eq","value":"0007"}]}}}`
				case 3:
					if strings.Contains(input.AgentStep.Instructions, "Available file formats") {
						t.Error("exact range review advertised separate file generation")
					}
					output = `{"kind":"skill","skill":{"id":"generate-file","format":"xlsx"}}`
				default:
					output = `{"kind":"finalize"}`
				}
			}
			writeAgentSkillFixtureReply(w, output)
		default:
			http.NotFound(w, r)
		}
	}))
	defer runtime.Close()
	client := &runtimeClient{base: runtime.URL, token: "fixture", timeout: 4 * time.Second}
	input, err := buildTurnContext(ctx, db, client, parent, storage)
	if err != nil || !input.exportRangeReview || input.agentFiles == nil {
		t.Fatalf("range plus MCP did not enter shared Harness: %v", err)
	}
	execution := turnExecution{db: db, turn: parent, client: client, storage: storage, connectMCP: connect}
	decisionDone := make(chan error, 1)
	go func() {
		_, err := (agentDecisionRun{turnExecution: execution}).runAgentDecisions(ctx, input, input.agentBudget, input.agentFiles)
		decisionDone <- err
	}()
	var callID string
	for ctx.Err() == nil {
		select {
		case err := <-decisionDone:
			t.Fatalf("agent returned before MCP confirmation: %v", err)
		default:
		}
		_ = db.QueryRow(ctx, `SELECT c.call_id FROM agent_mcp_confirmations c
			JOIN agent_decisions d ON d.model_call_id=c.call_id WHERE d.turn_id=$1 AND c.decision IS NULL`, parent.TurnID).Scan(&callID)
		if callID != "" {
			break
		}
		pause(ctx, 20*time.Millisecond)
	}
	if callID == "" || mcpCalls.Load() != 0 {
		t.Fatalf("MCP did not wait for confirmation: %q, calls=%d", callID, mcpCalls.Load())
	}
	if err := (agentTaskStore{db}).decideAgentMCP(ctx, parent.accountID, parent.conversationID, parent.TurnID, callID, "allow"); err != nil {
		t.Fatal(err)
	}
	if err := <-decisionDone; err != nil {
		t.Fatal(err)
	}
	// The normal Worker entry must use the already committed decisions and
	// attach the final typed workbook without repeating the external MCP call.
	if err := generateTurn(ctx, db, client, storage, parent, make(chan struct{}, 1)); err != nil {
		t.Fatal(err)
	}
	var state, code string
	var artifacts int
	err = db.QueryRow(ctx, `SELECT status,COALESCE(failure_code,''),(
		SELECT count(*) FROM conversation_files f WHERE f.conversation_id=t.conversation_id AND f.generated)
		FROM conversation_turns t WHERE t.id=$1`, parent.TurnID).Scan(&state, &code, &artifacts)
	if err != nil || state != "completed" || artifacts != 1 || mcpCalls.Load() != 1 || finalCalls.Load() != 1 || steps.Load() != 4 {
		t.Fatalf("turn=%s code=%s artifacts=%d mcp=%d final=%d steps=%d %v", state, code, artifacts, mcpCalls.Load(), finalCalls.Load(), steps.Load(), err)
	}

	book, err := excelize.OpenReader(bytes.NewReader(uploaded.Bytes()))
	if err != nil {
		t.Fatal(err)
	}
	defer book.Close()
	if !slices.Equal(book.GetSheetList(), []string{"Sheet1", "核对结果"}) {
		t.Fatalf("unexpected sheets: %v", book.GetSheetList())
	}
	raw, err := book.GetRows("Sheet1")
	if err != nil || !slices.EqualFunc(raw, [][]string{{"0007", "16"}}, slices.Equal[[]string]) {
		t.Fatalf("requested range was modified: %v %v", raw, err)
	}
	rows, err := book.GetRows("核对结果")
	if err != nil || !slices.EqualFunc(rows, [][]string{{"SKU", "Table", "MCP", "Difference"}, {"0007", "16", "18", "2"}}, slices.Equal[[]string]) {
		t.Fatalf("unexpected reconciliation: %v %v", rows, err)
	}
}
