package backend

import (
	"context"

	"github.com/jackc/pgx/v5/pgxpool"
	"personal-agent/backend-go/internal/skills"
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
	if result.SkillReview != nil && !prior.Completed {
		if err := execution.prepareAgentSkillReview(ctx, &answer, input.agentBudget, result.SkillReview, input.agentFiles, result.skillEvidence, result.skillInstructions); err != nil {
			return input, err
		}
	}
	if result.AdoptedArtifact != nil {
		t.exportPlan = nil
		answer.exportWorkbook, answer.exportDocument = false, false
		answer.SkillInstructions = input.agentAnswerSkill
	}
	budget := input.agentBudget
	if result.SkillReview != nil && result.SkillReview.ID == skills.CreatorID && input.SkillInstructions != answer.SkillInstructions {
		budget.SystemPrompt += "\n\n" + answer.SkillInstructions
	}
	if !prior.Completed && result.SkillReview == nil && uuidPattern.MatchString(input.agentPreferredSkill) {
		harness := turnHarness{turnExecution: execution}
		definition, _, _, err := harness.selectedSkill(ctx, nil)
		if err != nil {
			return input, err
		}
		if err := applyCustomSkill(&answer, definition); err != nil {
			return input, err
		}
	}
	answerBudget := budget.forAnswer(answer)
	if !answerBudget.fits(answer) {
		return input, contextTooLarge
	}
	answer.billingInput = meteredInputBound(answerBudget, answer.Messages) + answer.imageTokens()
	answer.billingOutput = answerBudget.OutputReserve
	if prior.Completed {
		t.answerCallID, t.answerReplayedCompleted = prior.ID, true
		t.skillDraft = prior.SkillDraft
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
	if err := execution.decideAgentAnswerRecovery(ctx, prior, answer, budget); err != nil {
		return input, err
	}
	return answer, nil
}
