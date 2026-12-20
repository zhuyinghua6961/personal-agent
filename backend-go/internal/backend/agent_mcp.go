package backend

import (
	"context"
	"maps"
	"slices"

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

func (e agentDecisionRun) executeAgentMCP(ctx context.Context, callID string, request toolRequest) (object, string, error) {
	call, valid := prepareMCPInvocation(e.turn.mcpCatalog, request)
	if !valid {
		return nil, "MCP_INVALID_ARGUMENTS", nil
	}
	// Preserve the existing consent rule. A custom connection requires a
	// same-turn approval before it can use the shared remote executor.
	if call.Revision.Template == 0 {
		return nil, "MCP_CONFIRMATION_REQUIRED", nil
	}
	var blocked string
	connection, err := transaction(ctx, e.db, pgx.TxOptions{}, func(tx pgx.Tx) (mcpConnection, error) {
		if err := e.lock(ctx, tx); err != nil {
			return mcpConnection{}, err
		}
		connection, reason, err := e.prepareMCPConnection(ctx, tx, call.Revision)
		blocked = reason
		return connection, err
	})
	if err != nil || blocked != "" {
		return nil, blocked, err
	}
	work, stop := context.WithTimeout(ctx, timeouts.Current().Standard)
	defer stop()
	meta := object{"phase": "prepare"}
	result, code, err := e.invokeMCP(ctx, work, connection, call, meta, func() error {
		_, err := transaction(ctx, e.db, pgx.TxOptions{}, func(tx pgx.Tx) (struct{}, error) {
			var empty struct{}
			if err := e.lock(ctx, tx); err != nil {
				return empty, err
			}
			tag, err := tx.Exec(ctx, `UPDATE agent_decisions SET action_started_at=clock_timestamp()
				WHERE model_call_id=$1 AND action_started_at IS NULL AND action_result IS NULL`, callID)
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
	if err != nil || code != "" {
		return nil, code, err
	}
	return object{"source": call.Name, "tool": call.Tool.Title, "result": result}, "", nil
}
