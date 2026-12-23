package backend

import (
	"context"
	"errors"
	"maps"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"
	"personal-agent/backend-go/internal/timeouts"
)

var agentMCPNetworkDenied = problem(409, "MCP_NETWORK_NOT_ALLOWED", "用户已要求本轮停止联网。")

func (e agentDecisionRun) currentAgentMCPCatalog() map[string]mcpInvocation {
	if e.mcpCatalog != nil {
		return e.mcpCatalog
	}
	return e.turn.mcpCatalog
}

func (e agentDecisionRun) agentMCPTools() []mcpIntentTool {
	catalog := e.currentAgentMCPCatalog()
	tools := make([]mcpIntentTool, 0, len(catalog))
	for _, id := range slices.Sorted(maps.Keys(catalog)) {
		call := catalog[id]
		tools = append(tools, mcpIntentTool{id, call.Name, call.Tool.Title, call.Tool.Description, call.Tool.Input})
	}
	return tools
}

func (e agentDecisionRun) agentMCPToolNames() []string {
	tools := e.agentMCPTools()
	names := make([]string, 0, len(tools))
	for _, tool := range tools {
		names = append(names, tool.ID)
	}
	return names
}

func (e agentDecisionRun) executeAgentMCP(ctx context.Context, callID string, request toolRequest, until time.Time) (object, string, error) {
	var pinned *mcpInvocation
	if err := e.db.QueryRow(ctx, `SELECT COALESCE(d.mcp_invocation,c.invocation) FROM agent_decisions d
		LEFT JOIN agent_mcp_confirmations c ON c.call_id=d.model_call_id WHERE d.model_call_id=$1`, callID).Scan(&pinned); err != nil {
		return nil, "", err
	}
	if pinned == nil {
		// Earlier rows and test fixtures may predate the pinned invocation column.
		call, valid := prepareMCPInvocation(e.currentAgentMCPCatalog(), request)
		if !valid {
			return nil, "MCP_INVALID_ARGUMENTS", nil
		}
		pinned = &call
	}
	call := *pinned
	var blocked string
	readConnection := func() (mcpConnection, error) {
		return transaction(ctx, e.db, pgx.TxOptions{}, func(tx pgx.Tx) (mcpConnection, error) {
			if err := e.lock(ctx, tx); err != nil {
				return mcpConnection{}, err
			}
			allowed, err := agentNetworkAllowed(ctx, tx, e.turn.TurnID)
			if err != nil {
				return mcpConnection{}, err
			}
			if !allowed {
				blocked = agentMCPNetworkDenied.Code
				return mcpConnection{}, nil
			}
			connection, reason, err := e.prepareMCPConnection(ctx, tx, call.Revision)
			blocked = reason
			return connection, err
		})
	}
	connection, err := readConnection()
	if err != nil || blocked != "" {
		return nil, blocked, err
	}
	if call.Revision.Template == 0 {
		decision, err := e.waitAgentMCPConfirmation(ctx, callID, call, connection.Endpoint, until)
		if err != nil {
			return nil, "", err
		}
		switch decision {
		case "allow", mcpAllowConversation:
		case "skip":
			return nil, "MCP_CONFIRMATION_SKIPPED", nil
		case "expired":
			return nil, "MCP_CONFIRMATION_EXPIRED", nil
		default:
			// A pending confirmation can have been revoked by a user instruction.
			if _, err := readConnection(); err != nil || blocked != "" {
				return nil, blocked, err
			}
			return nil, "MCP_CONNECTION_CHANGED", nil
		}
		// Do not use the review-time connection or credentials after a wait.
		connection, err = readConnection()
		if err != nil || blocked != "" {
			return nil, blocked, err
		}
	}
	work, stop := context.WithTimeout(ctx, timeouts.Current().Standard)
	defer stop()
	meta := object{"phase": "prepare"}
	var invalidated bool
	result, code, err := e.invokeMCP(work, connection, call, meta, func() error {
		_, err := transaction(ctx, e.db, pgx.TxOptions{}, func(tx pgx.Tx) (struct{}, error) {
			var empty struct{}
			if err := e.lock(ctx, tx); err != nil {
				return empty, err
			}
			allowed, err := agentNetworkAllowed(ctx, tx, e.turn.TurnID)
			if err != nil {
				return empty, err
			}
			if !allowed {
				return empty, agentMCPNetworkDenied
			}
			if _, reason, err := e.prepareMCPConnection(ctx, tx, call.Revision); err != nil || reason != "" {
				invalidated = reason != ""
				if invalidated {
					err = agentMCPStale
				}
				return empty, err
			}
			var approval *mcpInvocation
			if call.Revision.Template == 0 {
				approval = &call
			}
			if err := e.markAgentActionDispatch(ctx, tx, callID, "tool.started", call.Tool.Title, call.Name, approval); err != nil {
				return empty, err
			}
			if e.attempt == nil {
				return empty, writeStep(ctx, tx, e.turn, executionStep{key: "agent-mcp:" + callID, kind: "mcp_tool"},
					"running", "", "", object{"mcp": object{"name": call.Name, "tool": call.Tool.Title}})
			}
			return empty, nil
		})
		return err
	}, func(err error) string {
		code, _, _ := mcpFailure(work, err)
		return code
	})
	if errors.Is(err, agentMCPNetworkDenied) {
		return nil, agentMCPNetworkDenied.Code, nil
	}
	if invalidated {
		return nil, "MCP_CONNECTION_CHANGED", nil
	}
	if err != nil || code != "" {
		return nil, code, err
	}
	return object{"source": call.Name, "tool": call.Tool.Title, "result": result}, "", nil
}
