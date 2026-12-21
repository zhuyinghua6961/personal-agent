package backend

import (
	"context"
	"encoding/json"
	"errors"
	"slices"

	"github.com/jackc/pgx/v5"
	"personal-agent/backend-go/internal/skills"
)

var agentSkillReviewMissing = problem(409, "AGENT_SKILL_REVIEW_MISSING", "找不到本轮可采用的技能确认请求。")

func agentReviewedSkill(id string) bool {
	return oneOf(id, skills.TableTransformID, skills.CreatorID)
}

type agentTableSkillContext struct {
	Focus    string            `json:"focus,omitempty"`
	Evidence []json.RawMessage `json:"evidence,omitempty"`
}

type agentSkillReview struct {
	CallID        string   `json:"callId"`
	ID            string   `json:"id"`
	Name          string   `json:"name"`
	Focus         string   `json:"focus,omitempty"`
	AttachmentIDs []string `json:"attachmentIds,omitempty"`
}

func (e agentDecisionRun) requestAgentSkillReview(ctx context.Context, callID string, action agentSkillRequest,
	files []turnAttachment) (*agentSkillReview, error) {
	available, _, err := e.agentSkills(ctx)
	if err != nil {
		return nil, err
	}
	index := slices.IndexFunc(available, func(item pinnedSkill) bool { return item.ID == action.ID })
	if index < 0 {
		return nil, skillUnavailable
	}
	ids := action.AttachmentIDs
	if action.ID == skills.TableTransformID && len(ids) == 0 {
		ids = turnAttachmentIDs(files)
	}
	for _, id := range ids {
		if !slices.ContainsFunc(files, func(file turnAttachment) bool { return file.id == id }) {
			return nil, transformSourceMissing
		}
	}
	return &agentSkillReview{CallID: callID, ID: action.ID, Name: available[index].Name,
		Focus: trim(action.Focus), AttachmentIDs: ids}, nil
}

// Adoption is restricted to this turn's main Agent or the selected, accepted
// child report attempts. The resulting draft still needs the existing user action.
func (e agentDecisionRun) adoptAgentSkillReview(ctx context.Context, tx pgx.Tx, callID string,
	reports []agentTaskSnapshot) (*agentSkillReview, error) {
	attempts := make([]string, 0, len(reports))
	for _, report := range reports {
		attempts = append(attempts, report.AttemptID)
	}
	var review agentSkillReview
	err := tx.QueryRow(ctx, `SELECT action_result->'skillReview' FROM agent_decisions d
		WHERE model_call_id=$1 AND turn_id=$2 AND action->>'kind'='skill' AND action_result ? 'skillReview'
		AND (attempt_id IS NULL OR EXISTS (
			SELECT 1 FROM agent_task_attempts x JOIN agent_tasks a ON a.id=x.task_id
			WHERE x.id=d.attempt_id AND x.id::text=ANY($3::text[]) AND x.version=a.version
			AND x.report IS NOT NULL AND a.status='completed'
		))`, callID, e.turn.TurnID, attempts).Scan(&review)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, agentSkillReviewMissing
	}
	if err != nil {
		return nil, err
	}
	return &review, nil
}

func (e turnExecution) prepareAgentSkillReview(ctx context.Context, input *chatInput, budget modelBudget,
	review *agentSkillReview, files []turnAttachment, evidence, userInstructions []string) error {
	catalog, err := e.skillCatalog(ctx)
	if err != nil {
		return err
	}
	index := slices.IndexFunc(catalog, func(definition pinnedSkill) bool { return definition.ID == review.ID })
	if index < 0 {
		return skillUnavailable
	}
	if err := checkAvailableSkill(ctx, e.db, e.turn.accountID, review.ID); err != nil {
		return err
	}
	definition := catalog[index]
	revision := input.agentEvidenceRevision
	h := turnHarness{turnExecution: e, calls: []harnessCall{}, priorClarify: input.agentClarification,
		answers: input.agentClarificationAnswers}
	ctx = context.WithValue(ctx, skillRevisionKey{}, revision)
	input.exportWorkbook, input.exportDocument = false, false
	input.OutputContract = nil
	if review.ID == skills.CreatorID {
		if e.turn.requestedSkill != skills.CreatorID {
			return skillUnavailable
		}
		if review.Focus != "" && !addTurnEvidence(budget, input, nil,
			"Selected agent guidance for the skill draft (data):\n"+review.Focus) {
			return contextTooLarge
		}
		input.createSkill, input.SkillInstructions = true, definition.Instructions
		input.OutputContract = answerOutputContract(*input)
		return h.saveSkill(ctx, object{"id": definition.ID, "version": definition.Version, "name": definition.Name,
			"activation": "explicit", "status": "running"}, nil, revision)
	}
	picked := make([]turnAttachment, 0, len(review.AttachmentIDs))
	for _, id := range review.AttachmentIDs {
		index := slices.IndexFunc(files, func(file turnAttachment) bool { return file.id == id })
		if index < 0 {
			return transformSourceMissing
		}
		picked = append(picked, files[index])
	}
	question := input.Messages[len(input.Messages)-1]
	if len(userInstructions) > 0 {
		data, err := marshalJSON(userInstructions)
		if err != nil {
			return err
		}
		question.Content += "\n\nAdditional user instructions (in order): " + string(data)
	}
	h.agentSkillContext = &agentTableSkillContext{Focus: review.Focus}
	for _, item := range evidence {
		h.agentSkillContext.Evidence = append(h.agentSkillContext.Evidence, json.RawMessage(item))
	}
	activation := "automatic"
	if e.turn.requestedSkill == review.ID {
		activation = "explicit"
	}
	// The ordinary table-transform path owns mapping, dry-run, revision
	// checks and the later explicit confirmation. It is the only executor.
	e.turn.exportPlan = nil
	return h.runTableTransformPlan(ctx, e.storage, budget, input, question, picked, definition, activation, h.answers, h.priorClarify, false)
}
