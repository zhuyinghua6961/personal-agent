package backend

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

// The queries using this predicate bind x (attempt), v (version), a (task)
// and scope (the owning conversation). Revoked evidence stays in trace history.
const agentReportEvidenceCurrent = `NOT EXISTS (
	SELECT FROM jsonb_array_elements_text(COALESCE(v.spec->'attachmentIds','[]')) AS ref(id)
	WHERE NOT EXISTS (SELECT FROM conversation_files f WHERE f.conversation_id=a.conversation_id AND f.object_id::text=ref.id)
) AND NOT EXISTS (
	SELECT FROM agent_decisions d WHERE d.attempt_id=x.id AND d.action_result ? 'mcp'
	AND NOT (` + agentSourceConnectionCurrent + `)
) AND NOT EXISTS (
	SELECT FROM jsonb_array_elements(COALESCE(x.report_details->'sources','[]')) AS ref(source)
	JOIN agent_decisions d ON d.model_call_id::text=ref.source->>'callId'
	WHERE d.action_result ? 'artifact' AND NOT EXISTS (SELECT FROM agent_artifacts p WHERE p.call_id=d.model_call_id)
)`

type agentMemoryItem struct {
	Goal      string              `json:"goal"`
	Report    json.RawMessage     `json:"report"`
	Details   *agentReportDetails `json:"details,omitempty"`
	CreatedAt time.Time           `json:"observedAt"`
}

func (e turnExecution) agentMemory(ctx context.Context, attempt *agentAttempt) ([]agentMemoryItem, error) {
	items, err := queryRows(ctx, e.db, `SELECT v.spec->>'goal',x.report,x.report_details,x.finished_at
		FROM agent_tasks a JOIN agent_task_attempts x ON a.id=x.task_id
		JOIN agent_task_versions v ON v.task_id=x.task_id AND v.version=x.version
		JOIN conversations scope ON scope.id=a.conversation_id
		JOIN conversation_turns original ON original.id=a.turn_id
		WHERE a.session_id=$1 AND a.id<>$2 AND scope.account_id=$3 AND x.outcome='completed'
		AND NOT original.skill_evidence_invalid AND (`+agentReportEvidenceCurrent+`)
		ORDER BY x.finished_at DESC,x.id DESC LIMIT 40`, func(row rowScanner) (agentMemoryItem, error) {
		var item agentMemoryItem
		err := row.Scan(&item.Goal, &item.Report, &item.Details, &item.CreatedAt)
		return item, err
	}, attempt.Task.SessionID, attempt.Task.ID, e.turn.accountID)
	if err != nil {
		return nil, err
	}
	terms := documentSearchTerms(attempt.Spec.Goal + " " + string(attempt.Spec.Input))
	type rankedMemory struct {
		agentMemoryItem
		score int
	}
	relevant := make([]rankedMemory, 0, len(items))
	for _, item := range items {
		historical := strings.ToLower(item.Goal + " " + string(item.Report))
		score := 0
		if item.Details != nil {
			historical += " " + strings.ToLower(strings.Join(item.Details.Unresolved, " "))
		}
		for _, term := range terms {
			if strings.Contains(historical, term) {
				score++
			}
		}
		if score > 0 {
			relevant = append(relevant, rankedMemory{item, score})
		}
	}
	slices.SortStableFunc(relevant, func(a, b rankedMemory) int { return b.score - a.score })
	chosen := make([]agentMemoryItem, 0, len(relevant))
	for _, item := range relevant {
		chosen = append(chosen, item.agentMemoryItem)
	}
	return chosen, nil
}

// Preserve the stored report and its billing history while keeping unavailable
// evidence out of live observations and replayed decision inputs.
func recheckObservedAgentReports(ctx context.Context, db database, turnID string, tasks []agentTaskSnapshot) (bool, error) {
	var attempts []string
	for _, task := range tasks {
		if len(task.Report) != 0 {
			attempts = append(attempts, task.AttemptID)
		}
	}
	if len(attempts) == 0 {
		return true, nil
	}
	current, err := queryRows(ctx, db, `SELECT x.id FROM agent_task_attempts x JOIN agent_tasks a ON a.id=x.task_id
		JOIN agent_task_versions v ON v.task_id=a.id AND v.version=x.version
		JOIN conversations scope ON scope.id=a.conversation_id
		WHERE a.turn_id=$1 AND x.id=ANY($2::text[]::uuid[]) AND x.outcome='completed'
		AND (`+agentReportEvidenceCurrent+`)`, func(row rowScanner) (string, error) {
		var id string
		err := row.Scan(&id)
		return id, err
	}, turnID, attempts)
	if err != nil {
		return false, err
	}
	allCurrent := true
	for i := range tasks {
		task := &tasks[i]
		if len(task.Report) != 0 && !slices.Contains(current, task.AttemptID) {
			allCurrent = false
			task.Report, task.Artifacts, task.SkillReviews, task.Recovery = nil, nil, nil, nil
			task.ErrorCode = skillEvidenceChanged.Code
			task.ReportDetails = &agentReportDetails{Issues: []string{"报告来源已失效，请使用当前可用资料重新核对。"}}
		}
	}
	return allCurrent, nil
}

// Record the exact accepted attempts included in the final answer input. The
// caller holds the evidence lock and the current parent execution lease.
func recordAgentReportUses(ctx context.Context, tx pgx.Tx, t *turn, callID string) error {
	var decision agentDecisionResult
	err := tx.QueryRow(ctx, `SELECT action_result FROM agent_decisions WHERE turn_id=$1 AND attempt_id IS NULL
		AND action->>'kind'='finalize' AND action_result->>'final'='true' ORDER BY position DESC LIMIT 1`,
		t.TurnID).Scan(&decision)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	if decision.State == nil {
		return nil
	}
	for _, report := range decision.State.Tasks {
		var attachmentIDs []string
		err := tx.QueryRow(ctx, `SELECT ARRAY(SELECT jsonb_array_elements_text(COALESCE(v.spec->'attachmentIds','[]')))
			FROM agent_task_attempts x JOIN agent_tasks a ON a.id=x.task_id
			JOIN agent_task_versions v ON v.task_id=a.id AND v.version=x.version
			JOIN conversations scope ON scope.id=a.conversation_id
			WHERE x.id=$1 AND x.task_id=$2 AND a.turn_id=$3 AND x.outcome='completed' AND x.version=a.version
			AND (`+agentReportEvidenceCurrent+`)`, report.AttemptID, report.ID, t.TurnID).Scan(&attachmentIDs)
		if errors.Is(err, pgx.ErrNoRows) {
			return skillEvidenceChanged
		}
		if err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, "INSERT INTO agent_report_uses(answer_call_id,attempt_id) VALUES($1,$2)",
			callID, report.AttemptID); err != nil {
			return err
		}
		if len(attachmentIDs) != 0 {
			if _, err := tx.Exec(ctx, `UPDATE conversation_turns SET skill_attachment_ids=ARRAY(
				SELECT DISTINCT unnest(skill_attachment_ids || $2::text[]::uuid[])) WHERE id=$1`, t.TurnID, attachmentIDs); err != nil {
				return err
			}
		}
		if err := recordAgentEvent(ctx, tx, t, report.agentTask, "report.adopted", object{
			"attemptId": report.AttemptID, "callId": callID,
		}); err != nil {
			return err
		}
	}
	return nil
}

const agentAdoptedEvidenceRevoked = `EXISTS (
	SELECT FROM agent_report_uses u JOIN agent_task_attempts x ON x.id=u.attempt_id
	JOIN agent_tasks a ON a.id=x.task_id
	JOIN agent_task_versions v ON v.task_id=x.task_id AND v.version=x.version
	JOIN conversations scope ON scope.id=a.conversation_id
	WHERE u.answer_call_id=t.agent_answer_call_id AND NOT (` + agentReportEvidenceCurrent + `)
)`
