package backend

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

func TestMCPCallSettingsEnforcedOnHTTPAndSSE(t *testing.T) {
	db := integrationDB(t)
	ctx := t.Context()
	parent := startAgentTestTurn(t, db, insertAgentTestConversation(t, db))
	if _, err := db.Exec(ctx, "UPDATE accounts SET role='owner' WHERE id=$1", parent.accountID); err != nil {
		t.Fatal(err)
	}
	service := Service{db: db}
	save := func(role, body string) error {
		req := httptest.NewRequestWithContext(ctx, http.MethodPut, mcpCallSettingsPath, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		out := httptest.NewRecorder()
		return ownerOnly(service.updateMCPCallSettings)(&request{
			Request: req, ResponseWriter: out, id: uuid.NewString(), account: account{ID: parent.accountID, Role: role},
		})
	}
	if err := save("operator", `{"limit":512,"revision":1}`); !errors.Is(err, forbidden) {
		t.Fatalf("operator write: %v", err)
	}
	if err := save("owner", `{"limit":4097,"revision":1}`); err == nil {
		t.Fatal("configuration above maximum was accepted")
	}
	settings, err := readMCPCallSettings(ctx, db)
	if err != nil || settings.Limit != 1024 || settings.Revision != 1 {
		t.Fatalf("default settings: %+v %v", settings, err)
	}

	server := mcp.NewServer(&mcp.Implementation{Name: "fixture", Version: "1"}, nil)
	type args struct {
		Size int `json:"size"`
	}
	mcp.AddTool(server, &mcp.Tool{Name: "read"}, func(_ context.Context, _ *mcp.CallToolRequest, input args) (*mcp.CallToolResult, map[string]string, error) {
		return nil, map[string]string{"text": strings.Repeat("x", input.Size)}, nil
	})
	for _, jsonResponse := range []bool{true, false} {
		name := "SSE"
		if jsonResponse {
			name = "HTTP JSON"
		}
		t.Run(name, func(t *testing.T) {
			handler := mcp.NewStreamableHTTPHandler(func(*http.Request) *mcp.Server { return server }, &mcp.StreamableHTTPOptions{JSONResponse: jsonResponse})
			endpoint := httptest.NewTLSServer(handler)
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
				t.Fatalf("discover: %+v %v", tools, err)
			}
			id := uuid.NewString()
			if _, err = db.Exec(ctx, `INSERT INTO mcp_connections(id,account_id,name,endpoint,enabled,tools)
				VALUES($1,$2,'Fixture',$3,true,$4)`, id, parent.accountID, endpoint.URL, tools); err != nil {
				t.Fatal(err)
			}
			connection, err := readMCPConnection(ctx, db, parent.accountID, id)
			if err != nil {
				t.Fatal(err)
			}
			e := turnExecution{db: db, turn: parent, connectMCP: connect}
			invoke := func(size int, expect string) {
				t.Helper()
				payload, err := json.Marshal(args{Size: size})
				if err != nil {
					t.Fatal(err)
				}
				invocation := mcpInvocation{Revision: mcpRevision{ID: id, Version: connection.Revision}, Tool: tools[0], Args: payload}
				meta := object{}
				result, code, err := e.invokeMCP(ctx, ctx, connection, invocation, meta, func() error { return nil }, func(err error) string {
					code, _, _ := mcpFailure(ctx, err)
					return code
				})
				if err != nil || code != expect || (result == nil) != (expect != "") {
					t.Fatalf("size %d: code=%s result present=%v meta=%v error=%v", size, code, result != nil, meta, err)
				}
			}
			if jsonResponse {
				invoke((1<<20)-11, "")
				invoke((1<<20)-10, "MCP_RESULT_LIMIT")
				if err := save("owner", `{"limit":512,"revision":1}`); err != nil {
					t.Fatal(err)
				}
				if err := save("owner", `{"limit":1024,"revision":1}`); err == nil {
					t.Fatal("stale write took effect")
				}
			}
			invoke((512<<10)-11, "")
			invoke((512<<10)-10, "MCP_RESULT_LIMIT")
			invoke(2<<20, "MCP_RESPONSE_LIMIT")
		})
	}
	var changes int
	if err := db.QueryRow(ctx, "SELECT count(*) FROM admin_audit_events WHERE action='mcp.call.settings'").Scan(&changes); err != nil || changes != 1 {
		t.Fatalf("settings audit: %d %v", changes, err)
	}
}
