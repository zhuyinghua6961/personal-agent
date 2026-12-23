package backend

import (
	"context"
	"errors"
	"net"
	"net/http"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

var agentDecisionTimeout = problem(http.StatusGatewayTimeout, "AGENT_DECISION_TIMEOUT", "子 Agent 协调时间已用完。")

// The decision context has expired. The caller passes a short context bounded
// by the live turn so only the already committed work can reach finalization.
func (e agentDecisionRun) finalizeAgentAtDeadline(ctx context.Context, after int64) (agentDecisionResult, []agentInstruction, int, error) {
	store := agentTaskStore{e.db}
	var pending []agentInstruction
	for ctx.Err() == nil {
		refs, err := queryRows(ctx, e.db, `SELECT id,version FROM agent_tasks WHERE turn_id=$1 ORDER BY created_at,id`,
			func(row rowScanner) (agentTaskRef, error) {
				var ref agentTaskRef
				err := row.Scan(&ref.TaskID, &ref.Version)
				return ref, err
			}, e.turn.TurnID)
		if err != nil {
			return agentDecisionResult{}, nil, 0, err
		}
		state, err := store.observe(ctx, e.turn, refs, after)
		if err != nil {
			return agentDecisionResult{}, nil, 0, err
		}
		completed := completedAgentReports(state.Tasks)
		if len(completed) == 0 {
			return agentDecisionResult{}, nil, 0, agentDecisionTimeout
		}
		pending = append(pending, state.Instructions...)
		if len(pending) != 0 {
			after = pending[len(pending)-1].ID
		}
		position, err := transaction(ctx, e.db, pgx.TxOptions{}, func(tx pgx.Tx) (int, error) {
			if err := e.lock(ctx, tx); err != nil {
				return 0, err
			}
			action := agentAction{Kind: "finalize", Tasks: completed, RecoveryCode: agentDecisionTimeout.Code}
			var position int
			err := tx.QueryRow(ctx, `INSERT INTO agent_decisions (turn_id,position,model_call_id,instruction_cursor,action)
				SELECT $1,COALESCE(max(position),0)+1,$2,$3,$4 FROM agent_decisions WHERE turn_id=$1 AND attempt_id IS NULL
				RETURNING position`, e.turn.TurnID, uuid.NewString(), after, action).Scan(&position)
			return position, err
		})
		if err != nil {
			return agentDecisionResult{}, nil, 0, err
		}
		result, err := e.executeAgentDecision(ctx, position, nil, time.Time{}, chatInput{}, modelBudget{})
		if err != nil {
			return result, nil, 0, err
		}
		if result.Final {
			return result, pending, len(refs), nil
		}
		if result.Error != agentInputPending.Code && result.Error != agentConflict.Code && result.Error != skillEvidenceChanged.Code {
			return result, nil, 0, agentDecisionTimeout
		}
	}
	return agentDecisionResult{}, nil, 0, context.Cause(ctx)
}

func agentDecisionBudgetExhausted(ctx context.Context, err error) bool {
	deadline, ok := ctx.Deadline()
	if !ok || time.Now().Before(deadline) || ctx.Err() == context.Canceled {
		return false
	}
	// pgx may report the socket deadline before the context timer is observed.
	var network net.Error
	return errors.Is(err, context.DeadlineExceeded) || errors.As(err, &network) && network.Timeout()
}
