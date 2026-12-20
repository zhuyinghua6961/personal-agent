package backend

import (
	"context"
	"maps"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"
	"personal-agent/backend-go/internal/timeouts"
)

func (e agentDecisionRun) agentMCPTools() []mcpIntentTool {
	catalog := e.turn.mcpCatalog
	tools := make([]mcpIntentTool, 0, len(catalog))
	for _, id := range slices.Sorted(maps.Keys(catalog)) {
		call := catalog[id]
		tools = append(tools, mcpIntentTool{id, call.Name, call.Tool.Title, call.Tool.Description, call.Tool.Input})
	}
	return tools
}

func (e agentDecisionRun) executeAgentMCP(ctx context.Context, callID string, request toolRequest, until time.Time) (object, string, error) {
	call, valid := prepareMCPInvocation(e.turn.mcpCatalog, request)
	if !valid {
		return nil, "MCP_INVALID_ARGUMENTS", nil
	}
	var blocked string
	readConnection := func() (mcpConnection, error) {
		return transaction(ctx, e.db, pgx.TxOptions{}, func(tx pgx.Tx) (mcpConnection, error) {
			if err := e.lock(ctx, tx); err != nil {
				return mcpConnection{}, err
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
		case "allow":
		case "skip":
			return nil, "MCP_CONFIRMATION_SKIPPED", nil
		case "expired":
			return nil, "MCP_CONFIRMATION_EXPIRED", nil
		default:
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
	result, code, err := e.invokeMCP(ctx, work, connection, call, meta, func() error {
		_, err := transaction(ctx, e.db, pgx.TxOptions{}, func(tx pgx.Tx) (struct{}, error) {
			var empty struct{}
			if err := e.lock(ctx, tx); err != nil {
				return empty, err
			}
			if _, reason, err := e.prepareMCPConnection(ctx, tx, call.Revision); err != nil || reason != "" {
				invalidated = reason != ""
				if invalidated {
					err = agentMCPStale
				}
				return empty, err
			}
			tag, err := tx.Exec(ctx, `UPDATE agent_decisions SET action_started_at=clock_timestamp()
				WHERE model_call_id=$1 AND action_started_at IS NULL AND action_result IS NULL
				AND ($2 OR EXISTS (SELECT FROM agent_mcp_confirmations WHERE call_id=$1 AND decision='allow'
					AND invocation=$3::jsonb))`, callID, call.Revision.Template != 0, call)
			if err == nil && tag.RowsAffected() != 1 {
				err = agentConflict
			}
			if err == nil && e.attempt != nil {
				err = recordAgentEvent(ctx, tx, e.turn, e.attempt.Task, "tool.started",
					object{"attemptId": e.attempt.ID, "callId": callID, "tool": call.Tool.Title})
			}
			return empty, err
		})
		return err
	}, func(err error) string {
		code, _, _ := mcpFailure(work, err)
		return code
	})
	if invalidated {
		return nil, "MCP_CONNECTION_CHANGED", nil
	}
	if err != nil || code != "" {
		return nil, code, err
	}
	return object{"source": call.Name, "tool": call.Tool.Title, "result": result}, "", nil
}
