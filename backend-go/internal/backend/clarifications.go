package backend

import (
	"context"
	"encoding/json"
	"errors"
	"regexp"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5"
)

const maxClarificationQuestions = 4
const maxClarificationText = 600

var clarificationID = regexp.MustCompile(`^[a-z][a-z0-9_]{0,39}$`)
var invalidClarification = problem(400, "INVALID_CLARIFICATION", "请检查澄清选项和补充内容。")
var staleClarification = problem(409, "CLARIFICATION_CHANGED", "这组澄清已更新，请查看对话中的最新问题。")

type clarificationOption struct {
	ID    string `json:"id"`
	Label string `json:"label"`
}

type clarificationQuestion struct {
	ID                   string                `json:"id"`
	Prompt               string                `json:"prompt"`
	Options              []clarificationOption `json:"options,omitempty"`
	Recommended          string                `json:"recommended,omitempty"`
	RecommendationReason string                `json:"recommendationReason,omitempty"`
	Required             bool                  `json:"required"`
}

type clarificationAnswer struct {
	QuestionID string `json:"questionId"`
	OptionID   string `json:"optionId,omitempty"`
	Text       string `json:"text,omitempty"`
	Skipped    bool   `json:"skipped,omitempty"`
}

type clarificationReply struct {
	TurnID  string                `json:"turnId"`
	Answers []clarificationAnswer `json:"answers,omitempty"`
}

type clarificationResolution struct {
	QuestionID string                 `json:"questionId"`
	Prompt     string                 `json:"prompt"`
	Selection  string                 `json:"selection,omitempty"`
	OptionID   string                 `json:"optionId,omitempty"`
	Text       string                 `json:"text,omitempty"`
	Skipped    bool                   `json:"skipped,omitempty"`
	Required   bool                   `json:"required,omitempty"`
	Original   *clarificationQuestion `json:"original,omitempty"`
}

type turnClarification struct {
	RootTurnID    string                    `json:"rootTurnId"`
	Round         int                       `json:"round"`
	Questions     []clarificationQuestion   `json:"questions"`
	Deferred      bool                      `json:"deferred,omitempty"`
	Resolved      []clarificationResolution `json:"resolved,omitempty"`
	Notes         []string                  `json:"notes,omitempty"`
	AttachmentIDs []string                  `json:"attachmentIds,omitempty"`
}

type clarificationContext struct {
	Resolved []clarificationResolution `json:"resolved,omitempty"`
	Notes    []string                  `json:"notes,omitempty"`
	Pending  []clarificationQuestion   `json:"pending,omitempty"`
}

func (c turnClarification) public() turnClarification {
	c.Resolved, c.Notes, c.AttachmentIDs = nil, nil, nil
	return c
}

func validClarificationQuestions(questions []clarificationQuestion) bool {
	if len(questions) > maxClarificationQuestions {
		return false
	}
	seen := map[string]bool{}
	for _, question := range questions {
		if !clarificationID.MatchString(question.ID) || seen[question.ID] || !validText(question.Prompt, 240) || len(question.Options) > 5 {
			return false
		}
		seen[question.ID] = true
		options := map[string]bool{}
		for _, option := range question.Options {
			if !clarificationID.MatchString(option.ID) || options[option.ID] || !validText(option.Label, 160) {
				return false
			}
			options[option.ID] = true
		}
		if question.Recommended == "" {
			if question.RecommendationReason != "" {
				return false
			}
		} else if !options[question.Recommended] || !validText(question.RecommendationReason, 160) {
			return false
		}
	}
	return true
}

func parseClarificationReply(raw any, content string) (*clarificationReply, error) {
	data, err := marshalJSON(raw)
	if err != nil {
		return nil, invalidClarification
	}
	var reply clarificationReply
	decoder := json.NewDecoder(strings.NewReader(string(data)))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&reply) != nil || !uuidPattern.MatchString(reply.TurnID) ||
		len(reply.Answers) > maxClarificationQuestions || len(reply.Answers) == 0 && !validText(content, maxClarificationText) ||
		len(reply.Answers) > 0 && content != "" {
		return nil, invalidClarification
	}
	seen := map[string]bool{}
	for _, answer := range reply.Answers {
		if !clarificationID.MatchString(answer.QuestionID) || seen[answer.QuestionID] ||
			(answer.OptionID != "" && !clarificationID.MatchString(answer.OptionID)) ||
			(answer.Text != "" && !validText(answer.Text, maxClarificationText)) ||
			answer.Skipped == (answer.OptionID != "" || answer.Text != "") {
			return nil, invalidClarification
		}
		seen[answer.QuestionID] = true
	}
	slices.SortFunc(reply.Answers, func(a, b clarificationAnswer) int {
		return strings.Compare(a.QuestionID, b.QuestionID)
	})
	return &reply, nil
}

func sameClarificationReply(a, b *clarificationReply) bool {
	if a == nil || b == nil {
		return a == b
	}
	return a.TurnID == b.TurnID && slices.Equal(a.Answers, b.Answers)
}

func readClarification(ctx context.Context, db database, conversationID, turnID string) (turnClarification, error) {
	var request turnClarification
	err := db.QueryRow(ctx, `SELECT clarification FROM conversation_turns
		WHERE id=$1 AND conversation_id=$2 AND status='completed' AND clarification IS NOT NULL`,
		turnID, conversationID).Scan(&request)
	if errors.Is(err, pgx.ErrNoRows) {
		return request, staleClarification
	}
	return request, err
}

func (c turnClarification) apply(reply *clarificationReply, text string) (clarificationContext, error) {
	result := clarificationContext{Resolved: slices.Clone(c.Resolved), Notes: slices.Clone(c.Notes), Pending: slices.Clone(c.Questions)}
	if len(reply.Answers) == 0 {
		result.Notes = append(result.Notes, text)
		if c.Deferred {
			result.Resolved = slices.DeleteFunc(result.Resolved, func(r clarificationResolution) bool {
				return r.Skipped && slices.ContainsFunc(c.Questions, func(q clarificationQuestion) bool { return q.ID == r.QuestionID })
			})
		}
		return result, nil
	}
	for _, answer := range reply.Answers {
		index := slices.IndexFunc(result.Pending, func(q clarificationQuestion) bool { return q.ID == answer.QuestionID })
		if index < 0 {
			return clarificationContext{}, staleClarification
		}
		question := result.Pending[index]
		resolution := clarificationResolution{
			QuestionID: question.ID, Prompt: question.Prompt, Required: question.Required,
			Text: answer.Text, Skipped: answer.Skipped,
		}
		if answer.Skipped && question.Required {
			resolution.Original = &question
		}
		if answer.OptionID != "" {
			index := slices.IndexFunc(question.Options, func(o clarificationOption) bool { return o.ID == answer.OptionID })
			if index < 0 {
				return clarificationContext{}, staleClarification
			}
			resolution.Selection = question.Options[index].Label
			if question.ID == "session_image" {
				resolution.OptionID = answer.OptionID
			}
		}
		result.Pending = slices.Delete(result.Pending, index, index+1)
		prior := slices.IndexFunc(result.Resolved, func(r clarificationResolution) bool { return r.QuestionID == answer.QuestionID })
		if prior >= 0 {
			result.Resolved[prior] = resolution
		} else {
			result.Resolved = append(result.Resolved, resolution)
		}
	}
	return result, nil
}

func (c turnClarification) replyContent(reply *clarificationReply) string {
	var lines []string
	for _, question := range c.Questions {
		for _, answer := range reply.Answers {
			if question.ID != answer.QuestionID {
				continue
			}
			parts := []string{}
			for _, option := range question.Options {
				if option.ID == answer.OptionID {
					parts = append(parts, option.Label)
				}
			}
			if answer.Text != "" {
				parts = append(parts, answer.Text)
			}
			if answer.Skipped {
				parts = append(parts, "已跳过")
			}
			lines = append(lines, question.Prompt+" "+strings.Join(parts, "，"))
		}
	}
	return strings.Join(lines, "\n")
}

func validateClarificationSubmission(ctx context.Context, tx pgx.Tx, conversationID string, submission *turnSubmission) error {
	reply := submission.clarificationReply
	request, err := readClarification(ctx, tx, conversationID, reply.TurnID)
	if err != nil {
		return err
	}
	var alreadyAnswered bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM conversation_turns
		WHERE conversation_id=$1 AND clarification_reply IS NOT NULL
		AND clarification_reply->>'turnId'=$2 AND status <> 'failed')`, conversationID, reply.TurnID).Scan(&alreadyAnswered); err != nil {
		return err
	}
	if alreadyAnswered {
		return staleClarification
	}
	if _, err := request.apply(reply, submission.content); err != nil {
		return err
	}
	if len(reply.Answers) > 0 {
		submission.content = request.replyContent(reply)
	}
	var inherited int
	err = tx.QueryRow(ctx, `SELECT COALESCE(NULLIF(requested_skill_id,''),named_skill_id,''),requested_export,attachment_ids::text[],
		(SELECT count(*) FROM conversation_files WHERE conversation_id=$2 AND object_id=ANY($3::text[]::uuid[]))
		FROM conversation_turns WHERE id=$1 AND conversation_id=$2`,
		request.RootTurnID, conversationID, request.AttachmentIDs).Scan(&submission.resumeSkillID, &submission.resumeExport, &submission.resumeAttachmentIDs, &inherited)
	if err == nil && inherited+len(submission.attachments) > maxTurnAttachments {
		return problem(422, "TOO_MANY_ATTACHMENTS", "已有附件和新增附件合计最多 24 个。")
	}
	return err
}

func clarificationAllowsWeb(context *clarificationContext) bool {
	if context == nil {
		return true
	}
	for _, answer := range context.Resolved {
		if noWeb.MatchString(quotedText.ReplaceAllString(answer.Text, "")) {
			return false
		}
	}
	for _, note := range context.Notes {
		if noWeb.MatchString(quotedText.ReplaceAllString(note, "")) {
			return false
		}
	}
	return true
}

func (e turnExecution) resumeClarification(ctx context.Context, replyText string) (turnClarification, clarificationContext, string, error) {
	reply := e.turn.clarificationReply
	request, err := readClarification(ctx, e.db, e.turn.conversationID, reply.TurnID)
	if err != nil {
		return request, clarificationContext{}, "", err
	}
	answers, err := request.apply(reply, replyText)
	if err != nil {
		return request, answers, "", err
	}
	var content string
	err = e.db.QueryRow(ctx, `SELECT m.content FROM conversation_turns t JOIN conversation_messages m ON m.id=t.user_message_id
		WHERE t.id=$1 AND t.conversation_id=$2`, request.RootTurnID, e.turn.conversationID).Scan(&content)
	return request, answers, content, err
}

func clarificationFallback(reason string) []clarificationQuestion {
	switch reason {
	case "missing_link", "unsupported_url":
		return []clarificationQuestion{{ID: "source_link", Prompt: "请提供要查看的公开网页链接。", Required: true}}
	case "missing_topic":
		return []clarificationQuestion{{ID: "search_scope", Prompt: "请补充要查的主题或范围，例如城市、产品或机构。", Required: true}}
	case "ambiguous_link", "ambiguous_snapshot":
		return []clarificationQuestion{{ID: "source_link", Prompt: "你指的是哪个网页？请填写网页标题或链接。", Required: true}}
	}
	return nil
}

func nextClarification(root string, prior turnClarification, answers *clarificationContext, intent turnIntent, reason string, files []turnAttachment) *turnClarification {
	questions := slices.Clone(intent.Questions)
	if len(questions) == 0 && (answers == nil || !slices.ContainsFunc(answers.Resolved, func(a clarificationResolution) bool {
		return a.Skipped && a.Required
	})) {
		questions = clarificationFallback(reason)
	}
	next := &turnClarification{RootTurnID: root, Round: prior.Round + 1}
	for _, file := range files {
		next.AttachmentIDs = append(next.AttachmentIDs, file.id)
	}
	if answers == nil {
		if len(questions) == 0 {
			return nil
		}
		next.Questions = questions
		return next
	}
	next.RootTurnID, next.Resolved, next.Notes = prior.RootTurnID, answers.Resolved, answers.Notes
	// A structured partial submission keeps the unanswered items. After a natural
	// language reply the classifier re-evaluates which items the text resolved.
	if len(next.Notes) == len(prior.Notes) {
		next.Questions = slices.Clone(answers.Pending)
	}
	var skipped []clarificationQuestion
	for _, question := range questions {
		previous := slices.IndexFunc(next.Resolved, func(r clarificationResolution) bool { return r.QuestionID == question.ID })
		if previous >= 0 && next.Resolved[previous].Skipped {
			if question.Required || next.Resolved[previous].Required {
				question.Required = true
				skipped = append(skipped, question)
			}
			continue
		}
		if index := slices.IndexFunc(next.Questions, func(q clarificationQuestion) bool { return q.ID == question.ID }); index >= 0 {
			next.Questions[index] = question
		} else if len(next.Questions) < maxClarificationQuestions {
			next.Questions = append(next.Questions, question)
		}
	}
	if len(next.Questions) == 0 {
		for _, resolution := range next.Resolved {
			if !resolution.Skipped || !resolution.Required {
				continue
			}
			if !slices.ContainsFunc(skipped, func(q clarificationQuestion) bool { return q.ID == resolution.QuestionID }) {
				question := clarificationQuestion{ID: resolution.QuestionID, Prompt: resolution.Prompt, Required: true}
				if resolution.Original != nil {
					question = *resolution.Original
				}
				skipped = append(skipped, question)
			}
		}
		if len(skipped) == 0 {
			return nil
		}
		next.Deferred = true
		next.Questions = skipped[:min(maxClarificationQuestions, len(skipped))]
	}
	return next
}
