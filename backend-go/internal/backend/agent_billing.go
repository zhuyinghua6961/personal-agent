package backend

import (
	"context"

	"github.com/jackc/pgx/v5"
	"personal-agent/backend-go/internal/timeouts"
)

// Protect the primary answer within its configured input bound before a
// sub-agent can commit a wallet reservation. The normal answer stream reuses
// the same billing request once the final evidence is known.
func (e turnExecution) reserveAgentAnswer(ctx context.Context, input chatInput, budget modelBudget) (string, error) {
	deadline, ok := ctx.Deadline()
	if !ok {
		return "", generationInterrupted
	}
	return reserveMeteredRequest(ctx, e.db, "turn", e.turn.TurnID, budget.inputLimit()+input.imageTokens(), budget.OutputReserve, deadline)
}

// The report attempt is the stable billing source. Register only the report
// generation call, and close it in the same transaction as report acceptance.
func (e turnExecution) reserveAgentReport(ctx context.Context, attempt *agentAttempt, input chatInput, budget modelBudget) (string, error) {
	deadline, ok := ctx.Deadline()
	if !ok || e.turn.agentDeadline == nil || input.AgentStep == nil || input.AgentStep.Kind != "report" {
		return "", agentCommandInvalid
	}
	_, err := transaction(ctx, e.db, pgx.TxOptions{}, func(tx pgx.Tx) (struct{}, error) {
		var result struct{}
		if err := lockAgentExecution(ctx, tx, e.turn); err != nil {
			return result, err
		}
		if err := lockAgentAttempt(ctx, tx, e.turn, attempt.ID); err != nil {
			return result, err
		}
		var protected bool
		err := tx.QueryRow(ctx, `SELECT NOT EXISTS(SELECT FROM billing_requests WHERE turn_id=$1 AND state<>'reserved')`,
			e.turn.TurnID).Scan(&protected)
		if err != nil {
			return result, err
		}
		if !protected {
			return result, billingUnavailable
		}
		phase, err := newBillingPhase(ctx, tx, e.turn.accountID, true)
		if err != nil {
			return result, err
		}
		delivery := e.turn.agentDeadline.Add(2 * timeouts.Current().Control)
		err = registerMeteredUsage(ctx, tx, "web", attempt.ID, e.turn.accountID, input.ModelID, phase,
			nil, &e.turn.TurnID, input.Version, &delivery)
		return result, err
	})
	if err != nil {
		return "", err
	}
	return reserveMeteredRequest(ctx, e.db, "web", attempt.ID,
		meteredInputBound(budget, input.Messages)+input.imageTokens(), input.AgentStep.MaxOutputTokens, deadline)
}
