package backend

import (
	"context"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

var agentAnswerInterrupted = problem(502, "AGENT_ANSWER_OUTCOME_UNKNOWN", "最终回答生成中断，已保留子 Agent 的结果和可见正文。")

func enterAgentTurn(ctx context.Context, db *pgxpool.Pool, client *runtimeClient, storage *objectStorage, t *turn, input chatInput, slots []chan struct{}) (chatInput, error) {
	if len(slots) == 0 {
		return input, agentCommandInvalid
	}
	if t.agentDeadline != nil {
		var dispatched bool
		if err := db.QueryRow(ctx, "SELECT agent_answer_dispatched_at IS NOT NULL FROM conversation_turns WHERE id=$1",
			t.TurnID).Scan(&dispatched); err != nil {
			return input, err
		}
		if dispatched {
			return input, agentAnswerInterrupted
		}
	}
	active, err := beginAgentExecution(ctx, db, t)
	if err != nil {
		return input, err
	}
	*t = *active
	execution := turnExecution{db: db, client: client, storage: storage, turn: t}
	result, err := execution.runAgentTurn(ctx, slots[0], input, input.agentBudget, input.agentFiles)
	if err != nil {
		return input, err
	}
	answer := result.input
	if result.AdoptedArtifact != nil {
		t.exportPlan = nil
		answer.exportWorkbook, answer.exportDocument = false, false
		answer.SkillInstructions = input.agentAnswerSkill
	}
	answer.billingInput = meteredInputBound(input.agentBudget, answer.Messages) + answer.imageTokens()
	return answer, nil
}

func markAgentAnswerDispatch(ctx context.Context, db transactionalDatabase, t *turn) error {
	_, err := transaction(ctx, db, pgx.TxOptions{}, func(tx pgx.Tx) (struct{}, error) {
		var empty struct{}
		if err := lockAgentExecution(ctx, tx, t); err != nil {
			return empty, err
		}
		tag, err := tx.Exec(ctx, `UPDATE conversation_turns SET agent_answer_dispatched_at=clock_timestamp()
			WHERE id=$1 AND agent_answer_dispatched_at IS NULL AND agent_inputs_frozen_at IS NOT NULL`, t.TurnID)
		if err == nil && tag.RowsAffected() != 1 {
			err = agentAnswerInterrupted
		}
		return empty, err
	})
	return err
}
