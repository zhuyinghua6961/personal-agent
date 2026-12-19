package backend

import (
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

var taskMissing = problem(404, "SCHEDULED_TASK_NOT_FOUND", "未找到定时任务。")
var taskBusy = problem(409, "SCHEDULED_TASK_BUSY", "该任务已有等待或正在执行的运行。")
var taskInvalid = invalid("请检查任务名称、执行内容、时间和模型。")

type taskInput struct {
	Name        string       `json:"name"`
	Instruction string       `json:"instruction"`
	Schedule    scheduleSpec `json:"schedule"`
	ModelID     string       `json:"modelId"`
	Revision    int64        `json:"revision,omitempty"`
}

type scheduledTask struct {
	taskInput
	ID                 string           `json:"id"`
	AccountID          string           `json:"-"`
	ConversationID     *string          `json:"conversationId"`
	State              string           `json:"state"`
	NextAt             *time.Time       `json:"nextAt"`
	EmailNotifications taskEmailOptions `json:"emailNotifications"`
	SuccessVersion     int64            `json:"-"`
	FailureVersion     int64            `json:"-"`
}

const taskColumns = "id,account_id,name,instruction,spec,model_id,conversation_id,state,next_at,revision,email_on_success,email_on_failure,email_success_version,email_failure_version"

func scanTask(row rowScanner) (scheduledTask, error) {
	var task scheduledTask
	err := row.Scan(&task.ID, &task.AccountID, &task.Name, &task.Instruction, &task.Schedule, &task.ModelID,
		&task.ConversationID, &task.State, &task.NextAt, &task.Revision, &task.EmailNotifications.OnSuccess, &task.EmailNotifications.OnFailure, &task.SuccessVersion, &task.FailureVersion)
	if errors.Is(err, pgx.ErrNoRows) {
		err = taskMissing
	}
	return task, err
}

func (s *Service) scheduledTaskRoutes(handle func(string, string, endpoint)) {
	const root = "/v1/scheduled-tasks"
	handle("GET", root, s.listTasks)
	handle("POST", root, s.saveTask)
	handle("POST", "/v1/conversations/{conversationID}/scheduled-tasks", s.saveTask)
	handle("POST", root+"/preview", previewTask)
	handle("POST", root+"/draft", func(r *request) error {
		if err := requireScheduled(r.Context(), s.db, false); err != nil {
			return err
		}
		return s.draftScheduledTask(r)
	})
	handle("PATCH", root+"/{id}", s.saveTask)
	handle("POST", root+"/{id}/pause", s.transitionTask("paused"))
	handle("POST", root+"/{id}/resume", s.transitionTask("active"))
	handle("DELETE", root+"/{id}", s.transitionTask("deleted"))
	handle("POST", root+"/{id}/runs", s.requestTaskRun)
	handle("GET", root+"/{id}/runs", s.listTaskRuns)
	handle("GET", root+"/{id}/runs/{runId}", s.getTaskRun)
	handle("POST", root+"/{id}/runs/{runId}/cancel", s.cancelTaskRun)
	handle("POST", root+"/{id}/runs/{runId}/retry", s.requestTaskRun)
	handle("POST", root+"/{id}/runs/{runId}/redeliver", s.redeliverTaskRun)
}

func previewTask(r *request) error {
	if _, err := r.body(8<<10, true, taskInvalid, llmTooLarge); err != nil {
		return err
	}
	var spec scheduleSpec
	if err := json.Unmarshal(r.rawBody, &spec); err != nil {
		return taskInvalid
	}
	next := time.Now()
	times := []time.Time{}
	for range 3 {
		var err error
		next, err = spec.next(next)
		if err != nil {
			return taskInvalid
		}
		if next.IsZero() {
			break
		}
		times = append(times, next)
	}
	return r.json(200, object{"times": times})
}

func (s *Service) listTasks(r *request) error {
	tasks, err := queryRows(r.Context(), s.db, "SELECT "+taskColumns+" FROM scheduled_tasks WHERE account_id=$1 AND state<>'deleted' ORDER BY created_at DESC,id DESC", scanTask, r.account.ID)
	if err != nil {
		return err
	}
	availability, err := s.taskEmailAvailability(r.Context(), s.db, r.account.ID)
	if err != nil {
		return err
	}
	return r.json(200, object{"tasks": tasks, "emailNotificationAvailability": availability})
}

func (s *Service) taskForUpdate(r *request, tx pgx.Tx) (scheduledTask, error) {
	id := r.param("id")
	if !uuidPattern.MatchString(id) {
		return scheduledTask{}, taskMissing
	}
	return scanTask(tx.QueryRow(r.Context(), "SELECT "+taskColumns+" FROM scheduled_tasks WHERE id=$1 AND account_id=$2 AND state<>'deleted' FOR UPDATE", id, r.account.ID))
}

func (s *Service) saveTask(r *request) error {
	if _, err := r.body(40<<10, true, taskInvalid, llmTooLarge); err != nil {
		return err
	}
	var input struct {
		taskInput
		EmailNotifications json.RawMessage `json:"emailNotifications"`
	}
	decoder := json.NewDecoder(strings.NewReader(string(r.rawBody)))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&input) != nil || !validText(input.Name, 120) || !validText(input.Instruction, 16<<10) ||
		!modelIDPattern.MatchString(input.ModelID) {
		return taskInvalid
	}
	var requested taskEmailOptions
	if input.EmailNotifications != nil {
		var err error
		requested, err = parseTaskEmailOptions(input.EmailNotifications)
		if err != nil {
			return err
		}
	}
	id := r.param("id")
	conversationID := r.param("conversationID")
	if conversationID != "" && !uuidPattern.MatchString(conversationID) {
		return conversationMissing
	}
	key := r.Request.Header.Get("Idempotency-Key")
	if id == "" && !validText(key, 200) {
		return taskInvalid
	}
	if conversationID != "" {
		key = strings.ToLower(conversationID) + ":" + key
	}
	ctx := r.Context()
	status := http.StatusOK
	task, err := transaction(ctx, s.db, pgx.TxOptions{}, func(tx pgx.Tx) (scheduledTask, error) {
		var current scheduledTask
		admission := requireScheduled(ctx, tx, true)
		if admission != nil && (admission != featureUnavailable || id != "") {
			return current, admission
		}
		var err error
		if id != "" {
			current, err = s.taskForUpdate(r, tx)
			if err != nil {
				return current, err
			}
		}
		account, err := accountByID(ctx, tx, r.account.ID, true)
		if err != nil {
			return scheduledTask{}, err
		}
		if account.Status != "active" {
			return scheduledTask{}, forbidden
		}
		if id == "" {
			existing, err := scanTask(tx.QueryRow(ctx, "SELECT "+taskColumns+" FROM scheduled_tasks WHERE account_id=$1 AND creation_key=$2", r.account.ID, key))
			if err == nil {
				return existing, nil
			}
			if !errors.Is(err, taskMissing) {
				return scheduledTask{}, err
			}
		}
		if admission != nil {
			return current, admission
		}
		next, err := input.Schedule.next(time.Now())
		if err != nil || next.IsZero() {
			return current, taskInvalid
		}
		if id != "" {
			if current.Revision != input.Revision {
				return current, problem(409, "SCHEDULED_TASK_REVISION", "任务已有更新，请刷新后重试。")
			}
			if current.State == "completed" || current.State == "failed" {
				return current, taskInvalid
			}
		}
		options := current.EmailNotifications
		if input.EmailNotifications != nil {
			options = requested
		}
		if options.OnSuccess && !current.EmailNotifications.OnSuccess || options.OnFailure && !current.EmailNotifications.OnFailure {
			availability, err := s.taskEmailAvailability(ctx, tx, account.ID)
			if err != nil {
				return current, err
			}
			switch availability {
			case "verified_email_required":
				return current, noVerifiedEmail
			case "unavailable":
				return current, mailUnavailable
			}
		}
		if id != "" {
			disableSuccess := current.EmailNotifications.OnSuccess && !options.OnSuccess
			disableFailure := current.EmailNotifications.OnFailure && !options.OnFailure
			if err := revokeTaskEmails(ctx, tx, current.ID, disableSuccess, disableFailure); err != nil {
				return current, err
			}
			return scanTask(tx.QueryRow(ctx, `UPDATE scheduled_tasks SET name=$2,instruction=$3,spec=$4,model_id=$5,
    next_at=$6,revision=revision+1,email_on_success=$7,email_on_failure=$8,
    email_success_version=email_success_version+$9::boolean::int,email_failure_version=email_failure_version+$10::boolean::int
    WHERE id=$1 RETURNING `+taskColumns,
				id, input.Name, input.Instruction, input.Schedule, input.ModelID, next,
				options.OnSuccess, options.OnFailure, disableSuccess, disableFailure))
		}
		var count int
		if err := tx.QueryRow(ctx, "SELECT count(*) FROM scheduled_tasks WHERE account_id=$1 AND state IN ('active','paused')", r.account.ID).Scan(&count); err != nil {
			return scheduledTask{}, err
		}
		if count >= 20 {
			return scheduledTask{}, problem(409, "SCHEDULED_TASK_LIMIT", "最多保留 20 个启用或暂停的任务。")
		}
		if conversationID != "" {
			var usable bool
			err := tx.QueryRow(ctx, `SELECT NOT archived AND NOT scheduled_execution
				FROM conversations WHERE id=$1 AND account_id=$2`, conversationID, r.account.ID).Scan(&usable)
			if errors.Is(err, pgx.ErrNoRows) {
				return scheduledTask{}, conversationMissing
			}
			if err != nil {
				return scheduledTask{}, err
			}
			if !usable {
				return scheduledTask{}, problem(409, "SCHEDULED_CONVERSATION_UNAVAILABLE", "请在未归档的对话中创建定时任务。")
			}
		}
		status = http.StatusCreated
		return scanTask(tx.QueryRow(ctx, `INSERT INTO scheduled_tasks (id,account_id,name,instruction,spec,model_id,conversation_id,next_at,creation_key,email_on_success,email_on_failure)
     VALUES ($1,$2,$3,$4,$5,$6,NULLIF($7,'')::uuid,$8,$9,$10,$11) RETURNING `+taskColumns,
			uuid.NewString(), r.account.ID, input.Name, input.Instruction, input.Schedule, input.ModelID, conversationID, next, key, options.OnSuccess, options.OnFailure))
	})
	if err != nil {
		return err
	}
	return r.json(status, task)
}

func (s *Service) transitionTask(state string) endpoint {
	return func(r *request) error {
		ctx := r.Context()
		changed, err := transaction(ctx, s.db, pgx.TxOptions{}, func(tx pgx.Tx) (scheduledTask, error) {
			if state == "active" {
				if err := requireScheduled(ctx, tx, true); err != nil {
					return scheduledTask{}, err
				}
			}
			task, err := s.taskForUpdate(r, tx)
			if err != nil || task.State == state {
				return task, err
			}
			if state != "deleted" && (task.State == "completed" || task.State == "failed") {
				return task, taskInvalid
			}
			next := task.NextAt
			if state == "active" {
				at, err := task.Schedule.next(time.Now())
				if err != nil || at.IsZero() {
					return task, taskInvalid
				}
				next = &at
			}
			if state == "paused" || state == "deleted" {
				if err := cancelPendingTaskRuns(ctx, tx, task, state == "deleted"); err != nil {
					return task, err
				}
			}
			if state == "deleted" {
				if err := revokeTaskEmails(ctx, tx, task.ID, true, true); err != nil {
					return task, err
				}
			}
			return scanTask(tx.QueryRow(ctx, "UPDATE scheduled_tasks SET state=$2,next_at=$3,revision=revision+1 WHERE id=$1 RETURNING "+taskColumns, task.ID, state, next))
		})
		if err != nil {
			return err
		}
		return r.json(200, changed)
	}
}

func (s *Service) requestTaskRun(r *request) error {
	key, original := r.Request.Header.Get("Idempotency-Key"), r.param("runId")
	if !validText(key, 200) || (original != "" && !uuidPattern.MatchString(original)) {
		return taskInvalid
	}
	ctx := r.Context()
	id, err := transaction(ctx, s.db, pgx.TxOptions{}, func(tx pgx.Tx) (string, error) {
		admission := requireScheduled(ctx, tx, true)
		if admission != nil && admission != featureUnavailable {
			return "", admission
		}
		task, err := s.taskForUpdate(r, tx)
		if err != nil {
			return "", err
		}
		trigger := "manual"
		var retry *string
		if original != "" {
			var status string
			err := tx.QueryRow(ctx, "SELECT status FROM scheduled_task_runs WHERE id=$1 AND task_id=$2", original, task.ID).Scan(&status)
			if errors.Is(err, pgx.ErrNoRows) {
				return "", taskMissing
			}
			if err != nil {
				return "", err
			}
			if !oneOf(status, "failed", "skipped", "cancelled", "succeeded") {
				return "", taskBusy
			}
			trigger, retry = "retry", &original
		}
		var existing string
		err = tx.QueryRow(ctx, "SELECT id FROM scheduled_task_runs WHERE task_id=$1 AND idempotency_key=$2", task.ID, "user:"+key).Scan(&existing)
		if err == nil {
			return existing, nil
		}
		if !errors.Is(err, pgx.ErrNoRows) {
			return "", err
		}
		if admission != nil {
			return "", admission
		}
		busy, err := taskHasActiveRun(ctx, tx, task.ID)
		if err != nil {
			return "", err
		}
		if busy {
			return "", taskBusy
		}
		return insertTaskRun(ctx, tx, task, trigger, nil, "user:"+key, "queued", retry)
	})
	if err != nil {
		return err
	}
	return r.json(202, object{"runId": id})
}

func (s *Service) listTaskRuns(r *request) error {
	id := r.param("id")
	if !uuidPattern.MatchString(id) {
		return taskMissing
	}
	limit, ok := pageLimit(r.query("limit"), 25, 3, false)
	if !ok {
		return taskInvalid
	}
	before := r.query("before")
	if before != nil && !uuidPattern.MatchString(*before) {
		return taskInvalid
	}
	rows, err := queryRows(r.Context(), s.db, taskRunProjection+`
     AND ($3::uuid IS NULL OR (r.requested_at,r.id) < (SELECT prev.requested_at,prev.id
          FROM scheduled_task_runs prev WHERE prev.id=$3 AND prev.task_id=$1))
   ORDER BY r.requested_at DESC,r.id DESC LIMIT $4`, scanTaskRunProjection, id, r.account.ID, before, limit+1)
	if err != nil {
		return err
	}
	result := page(rows, limit, func(item object) string { return textValue(item["id"]) })
	result["runs"] = result["items"]
	delete(result, "items")
	return r.json(200, result)
}

const taskRunProjection = `SELECT r.id,r.trigger,r.status,r.requested_at,r.started_at,r.finished_at,
   r.scheduled_at,r.error_code,d.status,d.error_code,r.turn_id,turn.conversation_id,d.destination_id,turn.assistant_message_id,
   CASE WHEN e.run_id IS NOT NULL THEN json_build_object('type',e.kind,'status',
     CASE WHEN e.status IN ('preparing','sending') THEN 'pending' ELSE e.status END,
     'errorCode',e.error_code,'finishedAt',e.finished_at) END
   FROM scheduled_task_runs r JOIN scheduled_tasks t ON t.id=r.task_id LEFT JOIN task_run_deliveries d ON d.run_id=r.id
   LEFT JOIN conversation_turns turn ON turn.id=r.turn_id LEFT JOIN scheduled_task_emails e ON e.run_id=r.id
   WHERE r.task_id=$1 AND t.account_id=$2 AND t.state<>'deleted'`

func scanTaskRunProjection(row rowScanner) (object, error) {
	var id, trigger, status string
	var requested time.Time
	var started, finished, scheduled *time.Time
	var code, delivery, deliveryCode, turn, execution, destination, messageID *string
	var email json.RawMessage
	err := row.Scan(&id, &trigger, &status, &requested, &started, &finished, &scheduled, &code, &delivery, &deliveryCode, &turn, &execution, &destination, &messageID, &email)
	var reason string
	if code != nil && (status == "failed" || *code == billingInsufficient.Code) {
		reason = publicTaskFailure(*code)
	} else if status == "failed" {
		reason = publicTaskFailure("")
	}
	return object{"id": id, "trigger": trigger, "status": status, "requestedAt": requested, "startedAt": started, "finishedAt": finished,
		"scheduledAt": scheduled, "errorCode": code, "failureReason": reason, "deliveryStatus": delivery, "deliveryErrorCode": deliveryCode, "turnId": turn,
		"executionConversationId": execution, "destinationConversationId": destination, "assistantMessageId": messageID, "emailNotification": email}, err
}

func (s *Service) getTaskRun(r *request) error {
	id, runID := r.param("id"), r.param("runId")
	if !uuidPattern.MatchString(id) || !uuidPattern.MatchString(runID) {
		return taskMissing
	}
	run, err := scanTaskRunProjection(s.db.QueryRow(r.Context(), taskRunProjection+" AND r.id=$3", id, r.account.ID, runID))
	if errors.Is(err, pgx.ErrNoRows) {
		return taskMissing
	}
	if err != nil {
		return err
	}
	// The detail view only exposes public failure descriptions.
	delete(run, "errorCode")
	delete(run, "deliveryErrorCode")
	return r.json(200, run)
}
