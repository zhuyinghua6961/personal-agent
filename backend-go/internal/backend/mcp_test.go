package backend

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/modelcontextprotocol/go-sdk/mcp"
	"personal-agent/backend-go/internal/prompts"
)

func TestMCPStreamableHTTP(t *testing.T) {
	for _, version := range []string{"2026-07-28", "2025-11-25"} {
		t.Run(version, func(t *testing.T) {
			server := mcp.NewServer(&mcp.Implementation{Name: "fixture", Version: "1"}, &mcp.ServerOptions{SupportedProtocolVersions: []string{version}})
			type lookupResult struct {
				Order string `json:"order"`
				Count int    `json:"count"`
			}
			mcp.AddTool(server, &mcp.Tool{Name: "lookup"}, func(_ context.Context, _ *mcp.CallToolRequest, input struct {
				ID string `json:"id"`
			}) (*mcp.CallToolResult, lookupResult, error) {
				return nil, lookupResult{Order: input.ID, Count: 1}, nil
			})
			handler := mcp.NewStreamableHTTPHandler(func(*http.Request) *mcp.Server { return server }, &mcp.StreamableHTTPOptions{Stateless: version == "2026-07-28"})
			endpoint := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Header.Get("Authorization") != "Bearer fixture" {
					w.Header().Set("Retry-After", "30")
					w.WriteHeader(http.StatusUnauthorized)
					return
				}
				handler.ServeHTTP(w, r)
			}))
			defer endpoint.Close()
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			newTransport := func() *http.Transport { return endpoint.Client().Transport.(*http.Transport).Clone() }
			_, err := connectMCP(ctx, endpoint.URL, "invalid", newTransport())
			var auth *mcpHTTPError
			if !errors.As(err, &auth) || auth.status != 401 {
				t.Fatalf("want upstream 401, got %v", err)
			}
			session, err := connectMCP(ctx, endpoint.URL, "fixture", newTransport())
			if err != nil {
				t.Fatal(err)
			}
			defer session.close()
			tools, err := session.tools(ctx, "")
			if err != nil || len(tools) != 1 || tools[0].Name != "lookup" {
				t.Fatalf("discover: %v %v", tools, err)
			}
			reply, err := session.CallTool(ctx, &mcp.CallToolParams{Name: "lookup", Arguments: json.RawMessage(`{"id":"10482"}`)})
			if err != nil || reply.IsError {
				t.Fatalf("call: %v %v", reply, err)
			}
			value, code, _ := mcpResult(reply, tools[0], 1024<<10)
			if code != "" || value.(map[string]any)["order"] != "10482" || value.(map[string]any)["count"] != json.Number("1") {
				t.Fatalf("unexpected result: %v %s", value, code)
			}
		})
	}
}

func TestMCPConfirmationAndAuthorizationSnapshot(t *testing.T) {
	for _, decision := range []string{"skip", mcpAllowConversation} {
		t.Run(decision, func(t *testing.T) { checkMCPConfirmationAndAuthorizationSnapshot(t, decision) })
	}
}

func checkMCPConfirmationAndAuthorizationSnapshot(t *testing.T, decision string) {
	t.Helper()
	ctx := context.Background()
	db := integrationDB(t)
	t.Setenv("MCP_CREDENTIAL_KEY", base64.StdEncoding.EncodeToString(make([]byte, 32)))
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := db.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec("INSERT INTO accounts(id) VALUES ($1),('other')", evalAccount)
	version, err := prompts.DefaultVersion()
	if err != nil {
		t.Fatal(err)
	}
	ids := seedEvalTurn(t, db, harnessEvalCase{}, version)
	var conversationID string
	if err := db.QueryRow(ctx, "SELECT conversation_id FROM conversation_turns WHERE id=$1", ids.TurnID).Scan(&conversationID); err != nil {
		t.Fatal(err)
	}
	connection := uuid.NewString()
	tool := mcpTool{Name: "lookup", Title: "查订单", Input: json.RawMessage(`{"type":"object","required":["id"],"properties":{"id":{"type":"string"}}}`)}
	exec(`INSERT INTO mcp_connections(id,account_id,name,endpoint,automatic,enabled,tools)
		VALUES($1,$2,'订单','https://example.com/mcp',true,true,$3)`, connection, evalAccount, []mcpTool{tool})
	if _, err := readMCPConnection(ctx, db, "other", connection); !errors.Is(err, mcpMissing) {
		t.Fatalf("cross-account connection: %v", err)
	}
	submission := turnSubmission{mcpSelection: &mcpSelection{Mode: "auto"}}
	revisions, err := transaction(ctx, db, pgx.TxOptions{}, func(tx pgx.Tx) ([]mcpRevision, error) {
		return snapshotMCP(ctx, tx, evalAccount, conversationID, submission)
	})
	if err != nil || len(revisions) != 1 {
		t.Fatalf("snapshot: %v %v", revisions, err)
	}
	exec("UPDATE conversation_turns SET mcp_selection=$2,mcp_snapshot=$3 WHERE id=$1", ids.TurnID, submission.mcpSelection, revisions)
	claimed, err := claimTurn(ctx, db, time.Minute)
	if err != nil || claimed.turn == nil {
		t.Fatalf("claim: %v", err)
	}
	h := turnHarness{turnExecution: turnExecution{db: db, turn: claimed.turn}}
	tools, err := h.mcpCatalog(ctx, "查订单", nil)
	if err != nil || len(tools) != 1 {
		t.Fatalf("catalog: %v %v", tools, err)
	}
	intent := turnIntent{MCP: []toolRequest{{Name: tools[0].ID, Args: json.RawMessage(`{"id":"10482"}`)}}}
	if _, err := h.planMCP(ctx, intent); err != nil || h.turn.mcpPlan == nil {
		t.Fatalf("confirmation: %v", err)
	}
	_, err = transaction(ctx, db, pgx.TxOptions{}, func(tx pgx.Tx) (struct{}, error) {
		return struct{}{}, finishLocked(ctx, tx, h.turn, nil)
	})
	if err != nil {
		t.Fatal(err)
	}
	var trace string
	if err := db.QueryRow(ctx, "SELECT "+publicTurnStepsJSON+" FROM conversation_turns t WHERE t.id=$1", ids.TurnID).Scan(&trace); err != nil ||
		!strings.Contains(trace, "mcp_confirmation") || strings.Contains(trace, "10482") {
		t.Fatalf("trace: %s %v", trace, err)
	}
	plan, err := readMCPPlan(ctx, db, evalAccount, conversationID, ids.TurnID, false)
	if err != nil || len(plan.Calls) != 1 || string(plan.Calls[0].Args) != `{"id":"10482"}` {
		t.Fatalf("frozen plan: %v %v", plan, err)
	}
	reply := turnSubmission{
		model: evalModel, key: "confirm-test", thinkingMode: "default", timeZone: "UTC",
		mcpSelection: &mcpSelection{Reply: &mcpReply{TurnID: ids.TurnID, Decision: decision}},
	}
	continued, err := transaction(ctx, db, pgx.TxOptions{}, func(tx pgx.Tx) (turnIDs, error) {
		return queueTurn(ctx, tx, evalAccount, conversationID, "mcp-test", reply, turnConfig{promptVersion: version})
	})
	if err != nil {
		t.Fatal(err)
	}
	repeated, err := checkSubmission(ctx, db, conversation{ID: conversationID}, reply)
	if err != nil || repeated == nil || *repeated != continued {
		t.Fatalf("confirmation replay: %v %v", repeated, err)
	}
	continuation, err := claimTurn(ctx, db, time.Minute)
	if err != nil || continuation.turn == nil || continuation.turn.TurnID != continued.TurnID {
		t.Fatalf("claim continuation: %v", err)
	}
	plan, err = readMCPPlan(ctx, db, evalAccount, conversationID, ids.TurnID, true)
	if err != nil {
		t.Fatal(err)
	}
	resumed := turnHarness{turnExecution: turnExecution{db: db, turn: continuation.turn}}
	attempts := 0
	resumed.connectMCP = func(context.Context, string, string) (*mcpSession, error) {
		attempts++
		return nil, upstreamError
	}
	input := chatInput{Messages: []message{{"user", "查订单"}}}
	if err := resumed.runMCP(ctx, modelBudget{ContextWindow: 8192, OutputReserve: 1024}, &input, nil, plan, decision); err != nil {
		t.Fatal(err)
	}
	if decision == "skip" && (attempts != 0 || len(input.Messages) != 2 || !strings.Contains(input.Messages[0].Content, "用户跳过")) {
		t.Fatalf("skip evidence: %v, attempts=%d", input.Messages, attempts)
	}
	if decision == mcpAllowConversation && attempts != 1 {
		t.Fatalf("resumed call attempts=%d", attempts)
	}
	_, err = transaction(ctx, db, pgx.TxOptions{}, func(tx pgx.Tx) (struct{}, error) {
		return struct{}{}, finishLocked(ctx, tx, continuation.turn, nil)
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := readMCPPlan(ctx, db, evalAccount, conversationID, ids.TurnID, true); !errors.Is(err, mcpStale) {
		t.Fatalf("finished confirmation retained: %v", err)
	}
	if decision == mcpAllowConversation {
		next := startAgentTestTurn(t, db, conversationID)
		next.mcpCatalog = h.turn.mcpCatalog
		nextHarness := turnHarness{turnExecution: turnExecution{db: db, turn: next}}
		planned, err := nextHarness.planMCP(ctx, intent)
		if err != nil || next.mcpPlan != nil || len(planned.Calls) != 1 {
			t.Fatalf("legacy turn requested approval again: %+v %v", planned, err)
		}
	}
	exec("UPDATE mcp_connections SET revision=revision+1 WHERE id=$1", connection)
	tools, err = h.mcpCatalog(ctx, "查订单", nil)
	if err != nil || len(tools) != 0 || !h.turn.mcpConnectionChanged {
		t.Fatalf("revision change: %v %v", tools, err)
	}
	_, err = transaction(ctx, db, pgx.TxOptions{}, func(tx pgx.Tx) (struct{}, error) {
		reply := turnSubmission{mcpSelection: &mcpSelection{Reply: &mcpReply{TurnID: ids.TurnID, Decision: "allow"}}}
		return struct{}{}, prepareMCPReply(ctx, tx, evalAccount, conversationID, &reply)
	})
	if !errors.Is(err, mcpStale) {
		t.Fatalf("stale authorization: %v", err)
	}
}
