package backend

import (
	"context"
	"encoding/json"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

const publicContextBudgetSQL = `(SELECT jsonb_object_agg(key,value) FROM jsonb_each(t.context_budget)
	WHERE key IN ('contextWindow','outputReserve','inputLimit','inputTokensEstimate','tokenizer','summaryStatus',
	'baseTokens','historyTokens','attachmentTokens','webTokens','compressionBeforeTokens','submitted','inputTokensActual','outputTokensActual'))`

func exposeTurnBudget(ctx context.Context, tx pgx.Tx, t *turn) error {
	var budget json.RawMessage
	if err := tx.QueryRow(ctx, `SELECT `+publicContextBudgetSQL+` FROM conversation_turns t WHERE t.id=$1`, t.TurnID).Scan(&budget); err != nil {
		return err
	}
	if len(budget) == 0 {
		return nil
	}
	payload := t.event()
	payload["contextBudget"] = budget
	return appendEvent(ctx, tx, t.accountID, "turn.context", payload)
}

func markSubmitted(ctx context.Context, db *pgxpool.Pool, t *turn, references []object) error {
	_, err := transaction(ctx, db, pgx.TxOptions{}, func(tx pgx.Tx) (bool, error) {
		active, err := lockGenerating(ctx, tx, t)
		if err != nil || !active {
			return false, err
		}
		if _, err := tx.Exec(ctx, `UPDATE conversation_turns SET context_budget=context_budget || '{"submitted":true}'::jsonb WHERE id=$1`, t.TurnID); err != nil {
			return false, err
		}
		if err := exposeTurnBudget(ctx, tx, t); err != nil || references == nil {
			return false, err
		}
		step := executionStep{key: "web-evidence", kind: "web_evidence"}
		if err := writeStep(ctx, tx, t, step, "completed", "", "", object{"usedCount": len(references), "sources": references}); err != nil {
			return false, err
		}
		var web json.RawMessage
		if err := tx.QueryRow(ctx, `UPDATE conversation_messages SET web=jsonb_set(web,'{sources}',$2) WHERE id=$1 RETURNING web`,
			t.AssistantID, references).Scan(&web); err != nil {
			return false, err
		}
		payload := t.event()
		payload["web"] = web
		return true, appendEvent(ctx, tx, t.accountID, "message.web", payload)
	})
	return err
}

func saveProviderUsage(ctx context.Context, db *pgxpool.Pool, t *turn, frame object) error {
	usage, _ := frame["usage"].(map[string]any)
	input, hasInput := usage["inputTokens"].(float64)
	if !hasInput || input < 0 || input > 100_000_000 || input != float64(int(input)) {
		return nil
	}
	values := object{"inputTokensActual": int(input)}
	if output, ok := usage["outputTokens"].(float64); ok && output >= 0 && output <= 100_000_000 && output == float64(int(output)) {
		values["outputTokensActual"] = int(output)
	}
	_, err := transaction(ctx, db, pgx.TxOptions{}, func(tx pgx.Tx) (bool, error) {
		active, err := lockGenerating(ctx, tx, t)
		if err != nil || !active {
			return false, err
		}
		if _, err := tx.Exec(ctx, `UPDATE conversation_turns SET context_budget=context_budget || $2 WHERE id=$1`, t.TurnID, values); err != nil {
			return false, err
		}
		return true, exposeTurnBudget(ctx, tx, t)
	})
	return err
}
