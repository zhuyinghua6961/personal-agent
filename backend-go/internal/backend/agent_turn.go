package backend

import (
	"context"

	"github.com/jackc/pgx/v5/pgxpool"
)

var agentAnswerInterrupted = problem(502, "AGENT_ANSWER_OUTCOME_UNKNOWN", "最终回答生成中断，已保留子 Agent 的结果和可见正文。")

func enterAgentTurn(ctx context.Context, db *pgxpool.Pool, client *runtimeClient, storage *objectStorage, t *turn, input chatInput, slots []chan struct{}) (chatInput, error) {
	if len(slots) == 0 {
		return input, agentCommandInvalid
	}
	active, err := beginAgentExecution(ctx, db, t)
	if err != nil {
		return input, err
	}
	*t = *active
	execution := turnExecution{db: db, client: client, storage: storage, turn: t}
	prior, err := execution.recoverableAgentAnswer(ctx)
	if err != nil {
		return input, err
	}
	t.answerPriorCallID = prior.ID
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
	if prior.Completed {
		t.answerCallID, t.answerReplayedCompleted = prior.ID, true
		if t.exportPlan != nil && prior.Workbook != nil {
			t.exportPlan.workbook = *prior.Workbook
		}
		if t.exportPlan != nil && prior.Document != nil {
			document := &generatedDocument{body: *prior.Document}
			if prior.Description != nil {
				document.description = *prior.Description
			}
			t.exportPlan.document = document
		}
	}
	if err := execution.decideAgentAnswerRecovery(ctx, prior, answer, input.agentBudget); err != nil {
		return input, err
	}
	return answer, nil
}
