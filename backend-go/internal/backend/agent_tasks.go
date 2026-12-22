package backend

import (
	"context"
	"encoding/json"
	"errors"
	"math/rand/v2"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

const activeAgentTasks = "'queued','running','stopping'"

var (
	agentCapacity        = problem(409, "AGENT_CAPACITY", "此对话的未结束子 Agent 已达到上限。")
	agentConflict        = problem(409, "AGENT_TASK_CONFLICT", "子任务的版本或状态已变化。")
	agentMissing         = problem(404, "AGENT_NOT_FOUND", "找不到对应的子 Agent 或任务。")
	agentCommandConflict = problem(409, "AGENT_COMMAND_CONFLICT", "此操作标识已用于其他指令。")
	agentCommandInvalid  = problem(400, "AGENT_COMMAND_INVALID", "无效的子 Agent 指令。")
)

type agentTaskSpec struct {
	Goal             string            `json:"goal"`
	ModelID          string            `json:"modelId,omitempty"`
	ReportFormat     string            `json:"reportFormat"`
	ReportKind       string            `json:"reportKind,omitempty"`
	AttachmentIDs    []string          `json:"attachmentIds,omitempty"`
	ReportFields     []string          `json:"reportFields,omitempty"`
	ReportFieldTypes map[string]string `json:"reportFieldTypes,omitempty"`
	RequireSources   bool              `json:"requireSources,omitempty"`
	Input            json.RawMessage   `json:"input,omitempty"`
}

func (s *agentTaskSpec) valid() bool {
	if s == nil || !validText(s.Goal, 16384) || !validText(s.ReportFormat, 8192) ||
		s.ModelID != "" && !modelIDPattern.MatchString(s.ModelID) ||
		len(s.Input) > 128<<10 || len(s.Input) != 0 && !json.Valid(s.Input) {
		return false
	}
	if len(s.AttachmentIDs) > 20 {
		return false
	}
	for _, id := range s.AttachmentIDs {
		if !uuidPattern.MatchString(id) {
			return false
		}
	}
	return validAgentReportFields(s.ReportKind, s.ReportFields, s.ReportFieldTypes)
}

type agentCommand struct {
	ID        string         `json:"-"`
	Kind      string         `json:"kind"`
	SessionID string         `json:"sessionId,omitempty"`
	TaskID    string         `json:"taskId,omitempty"`
	Version   int            `json:"version,omitempty"`
	Spec      *agentTaskSpec `json:"spec,omitempty"`
	Hint      string         `json:"hint,omitempty"`
}

func (c agentCommand) valid() bool {
	if !uuidPattern.MatchString(c.ID) {
		return false
	}
	switch c.Kind {
	case "create", "wake":
		sessionOK := c.SessionID == "" && c.Kind == "create" || c.Kind == "wake" && uuidPattern.MatchString(c.SessionID)
		return sessionOK && c.TaskID == "" && c.Version == 0 && c.Hint == "" && c.Spec.valid()
	case "update", "retry", "hint", "interrupt":
		if !uuidPattern.MatchString(c.TaskID) || c.Version < 1 || c.SessionID != "" {
			return false
		}
		switch c.Kind {
		case "update":
			return c.Spec.valid() && c.Hint == ""
		case "hint":
			return c.Spec == nil && validText(c.Hint, 4096)
		default:
			return c.Spec == nil && c.Hint == ""
		}
	default:
		return false
	}
}

type agentTask struct {
	ID        string `json:"taskId"`
	SessionID string `json:"sessionId"`
	Name      string `json:"name"`
	Version   int    `json:"version"`
	Status    string `json:"status"`
}

type agentAttempt struct {
	Resuming bool
	ID       string
	Task     agentTask
	Spec     agentTaskSpec
}

type agentTaskStore struct {
	db transactionalDatabase
}

// The active turn lock serializes commands, including the conversation's
// capacity check. The existing single-active-turn index scopes it to a session.
func (s agentTaskStore) command(ctx context.Context, t *turn, c agentCommand) (agentTask, error) {
	if !c.valid() {
		return agentTask{}, agentCommandInvalid
	}
	return transaction(ctx, s.db, pgx.TxOptions{}, func(tx pgx.Tx) (agentTask, error) {
		if err := lockAgentExecution(ctx, tx, t); err != nil {
			return agentTask{}, err
		}
		var result agentTask
		var sameRequest bool
		err := tx.QueryRow(ctx, `SELECT request=$3::jsonb,result FROM agent_commands WHERE turn_id=$1 AND id=$2`,
			t.TurnID, c.ID, c).Scan(&sameRequest, &result)
		if err == nil {
			if !sameRequest {
				return agentTask{}, agentCommandConflict
			}
			return result, nil
		}
		if !errors.Is(err, pgx.ErrNoRows) {
			return result, err
		}
		var frozen bool
		if err := tx.QueryRow(ctx, "SELECT agent_inputs_frozen_at IS NOT NULL FROM conversation_turns WHERE id=$1", t.TurnID).
			Scan(&frozen); err != nil {
			return result, err
		}
		if frozen {
			return result, agentInputClosed
		}
		if oneOf(c.Kind, "create", "wake") {
			result, err = dispatchAgentTask(ctx, tx, t, c)
		} else {
			result, err = changeAgentTask(ctx, tx, t, c)
		}
		if err != nil {
			return result, err
		}
		if _, err := tx.Exec(ctx, "INSERT INTO agent_commands(turn_id,id,request,result) VALUES ($1,$2,$3,$4)",
			t.TurnID, c.ID, c, result); err != nil {
			return result, err
		}
		return result, recordAgentEvent(ctx, tx, t, result, c.Kind, object{"commandId": c.ID})
	})
}

func checkAgentSessionIdle(ctx context.Context, tx pgx.Tx, id string) error {
	var occupied bool
	err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT FROM agent_tasks WHERE session_id=$1 AND status IN (`+activeAgentTasks+`))`,
		id).Scan(&occupied)
	if err == nil && occupied {
		return agentConflict
	}
	return err
}

func dispatchAgentTask(ctx context.Context, tx pgx.Tx, t *turn, c agentCommand) (agentTask, error) {
	task := agentTask{ID: uuid.NewString(), SessionID: c.SessionID, Version: 1, Status: "queued"}
	if err := checkAgentCapacity(ctx, tx, t.conversationID); err != nil {
		return task, err
	}
	if c.Kind == "wake" {
		err := tx.QueryRow(ctx, "SELECT name FROM agent_sessions WHERE id=$1 AND conversation_id=$2",
			c.SessionID, t.conversationID).Scan(&task.Name)
		if errors.Is(err, pgx.ErrNoRows) {
			return task, agentMissing
		}
		if err != nil {
			return task, err
		}
		if err := checkAgentSessionIdle(ctx, tx, task.SessionID); err != nil {
			return task, err
		}
	} else {
		task.SessionID = uuid.NewString()
		names := [...]string{"alex", "casey", "harper", "jobs", "mark", "river", "sam", "taylor"}
		base := names[rand.IntN(len(names))]
		for index := 1; ; index++ {
			task.Name = base
			if index > 1 {
				task.Name += "-" + strconv.Itoa(index)
			}
			tag, err := tx.Exec(ctx, `INSERT INTO agent_sessions(id,conversation_id,name)
				VALUES ($1,$2,$3) ON CONFLICT (conversation_id,name) DO NOTHING`,
				task.SessionID, t.conversationID, task.Name)
			if err != nil {
				return task, err
			}
			if tag.RowsAffected() == 1 {
				break
			}
		}
	}
	if _, err := tx.Exec(ctx, `INSERT INTO agent_tasks(id,session_id,conversation_id,turn_id,status)
		VALUES ($1,$2,$3,$4,$5)`, task.ID, task.SessionID, t.conversationID, t.TurnID, task.Status); err != nil {
		return task, err
	}
	return task, saveAgentTaskVersion(ctx, tx, task, c.Spec)
}

const agentTaskColumns = "a.id,a.session_id,s.name,a.version,a.status"
const agentTaskFrom = " FROM agent_tasks a JOIN agent_sessions s ON s.id=a.session_id"

func scanAgentTask(row rowScanner) (agentTask, error) {
	var a agentTask
	err := row.Scan(&a.ID, &a.SessionID, &a.Name, &a.Version, &a.Status)
	return a, err
}

func changeAgentTask(ctx context.Context, tx pgx.Tx, t *turn, c agentCommand) (agentTask, error) {
	task, err := scanAgentTask(tx.QueryRow(ctx, "SELECT "+agentTaskColumns+agentTaskFrom+
		" WHERE a.id=$1 AND a.turn_id=$2", c.TaskID, t.TurnID))
	if errors.Is(err, pgx.ErrNoRows) {
		return task, agentMissing
	}
	if err != nil {
		return task, err
	}
	if task.Version != c.Version {
		return task, agentConflict
	}
	if c.Kind == "retry" {
		if !oneOf(task.Status, "failed", "interrupted") {
			return task, agentConflict
		}
		if err := checkAgentSessionIdle(ctx, tx, task.SessionID); err != nil {
			return task, err
		}
		if err := checkAgentCapacity(ctx, tx, t.conversationID); err != nil {
			return task, err
		}
	} else if !oneOf(task.Status, "queued", "running") {
		return task, agentConflict
	}
	if oneOf(c.Kind, "update", "interrupt") {
		var pending string
		err := tx.QueryRow(ctx, `SELECT id FROM agent_task_attempts WHERE task_id=$1 AND version=$2
			AND finished_at IS NULL AND resume_pending`, task.ID, task.Version).Scan(&pending)
		if err == nil {
			outcome := "interrupted"
			if c.Kind == "update" {
				outcome = "superseded"
			}
			if err := closeAgentAttempt(ctx, tx, pending, outcome, nil, "AGENT_"+strings.ToUpper(outcome)); err != nil {
				return task, err
			}
			if err := recordAgentEvent(ctx, tx, t, task, "attempt."+outcome, object{"attemptId": pending}); err != nil {
				return task, err
			}
		} else if !errors.Is(err, pgx.ErrNoRows) {
			return task, err
		}
	}
	switch c.Kind {
	case "hint":
		return task, nil
	case "update":
		if err := recordAgentEvent(ctx, tx, t, task, "superseded", object{"nextVersion": task.Version + 1}); err != nil {
			return task, err
		}
		task.Version++
		if err := saveAgentTaskVersion(ctx, tx, task, c.Spec); err != nil {
			return task, err
		}
		task.Status = "queued"
	case "retry":
		task.Status = "queued"
	case "interrupt":
		var inFlight bool
		if err := tx.QueryRow(ctx, "SELECT EXISTS (SELECT FROM agent_task_attempts WHERE task_id=$1 AND finished_at IS NULL)",
			task.ID).Scan(&inFlight); err != nil {
			return task, err
		}
		task.Status = "interrupted"
		if inFlight {
			task.Status = "stopping"
		}
	}
	_, err = tx.Exec(ctx, `UPDATE agent_tasks SET version=$2,status=$3,
		queued_at=CASE WHEN $3='queued' THEN clock_timestamp() ELSE queued_at END WHERE id=$1`,
		task.ID, task.Version, task.Status)
	return task, err
}

func saveAgentTaskVersion(ctx context.Context, tx pgx.Tx, task agentTask, spec *agentTaskSpec) error {
	_, err := tx.Exec(ctx, "INSERT INTO agent_task_versions(task_id,version,spec) VALUES ($1,$2,$3)",
		task.ID, task.Version, spec)
	return err
}

func (s agentTaskStore) claim(ctx context.Context, t *turn) (*agentAttempt, error) {
	return transaction(ctx, s.db, pgx.TxOptions{}, func(tx pgx.Tx) (*agentAttempt, error) {
		if err := lockAgentExecution(ctx, tx, t); err != nil {
			return nil, err
		}
		task, err := scanAgentTask(tx.QueryRow(ctx, "SELECT "+agentTaskColumns+agentTaskFrom+`
			WHERE a.turn_id=$1 AND a.status='queued' AND NOT EXISTS (
				SELECT FROM agent_task_attempts x WHERE x.task_id=a.id AND x.finished_at IS NULL AND NOT x.resume_pending)
			ORDER BY a.queued_at,a.id LIMIT 1`, t.TurnID))
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, nil
		}
		if err != nil {
			return nil, err
		}
		task.Status = "running"
		attempt := &agentAttempt{Task: task}
		err = tx.QueryRow(ctx, `UPDATE agent_task_attempts SET resume_pending=false
			WHERE task_id=$1 AND version=$2 AND finished_at IS NULL AND resume_pending RETURNING id`,
			task.ID, task.Version).Scan(&attempt.ID)
		if errors.Is(err, pgx.ErrNoRows) {
			attempt.ID = uuid.NewString()
		} else if err != nil {
			return nil, err
		} else {
			attempt.Resuming = true
		}
		if err := tx.QueryRow(ctx, "SELECT spec FROM agent_task_versions WHERE task_id=$1 AND version=$2",
			task.ID, task.Version).Scan(&attempt.Spec); err != nil {
			return nil, err
		}
		if !attempt.Resuming {
			if _, err := tx.Exec(ctx, "INSERT INTO agent_task_attempts(id,task_id,version) VALUES ($1,$2,$3)",
				attempt.ID, task.ID, task.Version); err != nil {
				return nil, err
			}
		}
		if _, err := tx.Exec(ctx, "UPDATE agent_tasks SET status='running' WHERE id=$1", task.ID); err != nil {
			return nil, err
		}
		kind := "started"
		if attempt.Resuming {
			kind = "attempt.resumed"
		}
		return attempt, recordAgentEvent(ctx, tx, t, task, kind, object{"attemptId": attempt.ID})
	})
}

// The caller holds the parent turn lock for changes involving the attempt.
func lockAgentAttempt(ctx context.Context, tx pgx.Tx, t *turn, attemptID string) error {
	var active bool
	err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT FROM agent_task_attempts x JOIN agent_tasks a ON a.id=x.task_id
		WHERE x.id=$1 AND a.turn_id=$2 AND a.version=x.version AND a.status='running' AND x.finished_at IS NULL)`,
		attemptID, t.TurnID).Scan(&active)
	if err == nil && !active {
		return agentConflict
	}
	return err
}

// Commit before sending. Even if the client crashes before it receives this
// commit, recovery must treat the marked attempt as possibly sent.
func (s agentTaskStore) dispatch(ctx context.Context, t *turn, id string) error {
	if !uuidPattern.MatchString(id) {
		return agentCommandInvalid
	}
	_, err := transaction(ctx, s.db, pgx.TxOptions{}, func(tx pgx.Tx) (struct{}, error) {
		var zero struct{}
		if err := lockAgentExecution(ctx, tx, t); err != nil {
			return zero, err
		}
		tag, err := tx.Exec(ctx, `UPDATE agent_task_attempts x SET dispatched_at=clock_timestamp()
			FROM agent_tasks a WHERE x.id=$1 AND a.id=x.task_id AND a.turn_id=$2 AND a.version=x.version
			AND a.status='running' AND x.dispatched_at IS NULL AND x.finished_at IS NULL`, id, t.TurnID)
		if err == nil && tag.RowsAffected() != 1 {
			return zero, agentConflict
		}
		return zero, err
	})
	return err
}

func (s agentTaskStore) finishAttempt(ctx context.Context, t *turn, id string, report json.RawMessage, code string) error {
	return s.finishReportedAttempt(ctx, t, id, report, code, nil)
}

func (s agentTaskStore) finishReportedAttempt(ctx context.Context, t *turn, id string, report json.RawMessage,
	code string, details *agentReportDetails) error {
	if !uuidPattern.MatchString(id) || (len(report) == 0) == (code == "") || len(report) > 128<<10 ||
		(len(report) != 0 && !json.Valid(report)) || (code != "" && !validText(code, 128)) {
		return agentCommandInvalid
	}
	_, err := transaction(ctx, s.db, pgx.TxOptions{}, func(tx pgx.Tx) (struct{}, error) {
		var zero struct{}
		if details != nil && len(details.RequestedIDs) > 0 {
			if err := lockContextEvidence(ctx, tx, t.conversationID); err != nil {
				return zero, err
			}
		}
		if err := lockAgentExecution(ctx, tx, t); err != nil {
			return zero, err
		}
		var task agentTask
		var version int
		var sent bool
		err := tx.QueryRow(ctx, "SELECT "+agentTaskColumns+",x.version,x.dispatched_at IS NOT NULL"+agentTaskFrom+
			` JOIN agent_task_attempts x ON a.id=x.task_id WHERE a.turn_id=$1 AND x.id=$2 AND x.finished_at IS NULL`,
			t.TurnID, id).Scan(&task.ID, &task.SessionID, &task.Name, &task.Version, &task.Status, &version, &sent)
		if errors.Is(err, pgx.ErrNoRows) {
			return zero, agentConflict
		}
		if err != nil {
			return zero, err
		}
		outcome := "completed"
		switch {
		case task.Status == "stopping":
			outcome, report, code = "interrupted", nil, "AGENT_INTERRUPTED"
			task.Status = "interrupted"
		case task.Version != version:
			outcome, report, code = "superseded", nil, ""
		case task.Status != "running" || !sent && len(report) > 0:
			return zero, agentConflict
		case code != "":
			outcome, task.Status = "failed", "failed"
		default:
			task.Status = "completed"
		}
		if details != nil && oneOf(outcome, "completed", "failed") {
			if code == "" {
				if err := verifyAgentReportSources(ctx, tx, t, id, details); err != nil {
					return zero, err
				}
				if len(details.Issues) != 0 {
					outcome, task.Status, report, code = "failed", "failed", nil, agentReportInvalid.Code
				}
			}
			if _, err := tx.Exec(ctx, "UPDATE agent_task_attempts SET report_details=$2 WHERE id=$1", id, details); err != nil {
				return zero, err
			}
		}
		if err := closeAgentAttempt(ctx, tx, id, outcome, report, code); err != nil {
			return zero, err
		}
		if _, err := tx.Exec(ctx, "UPDATE agent_tasks SET status=$2 WHERE id=$1", task.ID, task.Status); err != nil {
			return zero, err
		}
		current := task
		task.Version = version
		if err := recordAgentEvent(ctx, tx, t, task, outcome, object{"attemptId": id, "errorCode": code}); err != nil {
			return zero, err
		}
		if current.Version != version && current.Status == "interrupted" {
			return zero, recordAgentEvent(ctx, tx, t, current, "interrupted", object{"errorCode": code})
		}
		return zero, nil
	})
	return err
}

func closeAgentAttempt(ctx context.Context, tx pgx.Tx, id, outcome string, report json.RawMessage, code string) error {
	_, err := tx.Exec(ctx, `UPDATE agent_task_attempts SET finished_at=clock_timestamp(),resume_pending=false,outcome=$2,report=$3,
		error_code=NULLIF($4,'') WHERE id=$1`, id, outcome, report, code)
	if err != nil {
		return err
	}
	delivery := "failed"
	if outcome == "completed" {
		delivery = "delivered"
	}
	return markBillingDelivery(ctx, tx, "agent_report", id, delivery, code)
}

func trimAgentGoalSummary(goal string) string {
	cleaned := strings.Join(strings.Fields(goal), " ")
	runes := []rune(cleaned)
	if len(runes) <= 240 {
		return cleaned
	}
	return string(runes[:240]) + "…"
}

func syncAgentTaskStep(ctx context.Context, tx pgx.Tx, t *turn, taskID, errorCode string) error {
	var sessionID, name, status, goal string
	var version int
	err := tx.QueryRow(ctx, `SELECT s.id,s.name,`+agentSessionStatus+`,a.version,COALESCE(v.spec->>'goal','')
		FROM agent_tasks a JOIN agent_sessions s ON s.id=a.session_id
		LEFT JOIN agent_task_versions v ON v.task_id=a.id AND v.version=a.version
		WHERE a.id=$1 AND a.turn_id=$2`, taskID, t.TurnID).
		Scan(&sessionID, &name, &status, &version, &goal)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	stepStatus := "running"
	stepCode := ""
	switch status {
	case "completed":
		stepStatus = "completed"
	case "failed", "interrupted":
		stepStatus = "failed"
		stepCode = errorCode
	}
	agentSummary := object{
		"sessionId": sessionID,
		"taskId":    taskID,
		"name":      name,
		"status":    status,
		"version":   version,
	}
	if summary := trimAgentGoalSummary(goal); summary != "" {
		agentSummary["goal"] = summary
	}
	return writeStep(ctx, tx, t, executionStep{key: "agent-task:" + taskID, kind: "agent"},
		stepStatus, "", stepCode, object{"agent": agentSummary})
}

func recordAgentEvent(ctx context.Context, tx pgx.Tx, t *turn, task agentTask, kind string, details object) error {
	_, err := recordAgentActivity(ctx, tx, t, task, kind, details)
	return err
}

func recordAgentActivity(ctx context.Context, tx pgx.Tx, t *turn, task agentTask, kind string, details object) (int64, error) {
	var id int64
	var at time.Time
	details["status"] = task.Status
	if err := tx.QueryRow(ctx, `INSERT INTO agent_task_events(task_id,version,kind,data)
		VALUES ($1,$2,$3,$4) RETURNING id,at`, task.ID, task.Version, kind, details).Scan(&id, &at); err != nil {
		return 0, err
	}
	if oneOf(kind, "create", "wake", "update", "started", "tool.confirmation", "tool.started",
		"retry", "queued", "interrupt", "completed", "failed", "interrupted",
		"attempt.resumed", "attempt.resume_pending") {
		if err := syncAgentTaskStep(ctx, tx, t, task.ID, textValue(details["errorCode"])); err != nil {
			return 0, err
		}
	}
	payload := t.event()
	payload["agent"] = task
	payload["activityId"] = strconv.FormatInt(id, 10)
	payload["activity"] = kind
	payload["at"] = isoTime(at)
	return id, appendEvent(ctx, tx, t.accountID, "turn.agent", payload)
}
