package backend

import (
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

var taskMissing = problem(404, "SCHEDULED_TASK_NOT_FOUND", "未找到定时任务。")
var taskBusy = problem(409, "SCHEDULED_TASK_BUSY", "该任务已有等待或正在执行的运行。")
var taskInvalid = invalid("请检查任务名称、时间、模型和交付对话。")

type taskInput struct {
	Name        string       `json:"name"`
	Instruction string       `json:"instruction"`
	Schedule    scheduleSpec `json:"schedule"`
	ModelID     string       `json:"modelId"`
	Destination string       `json:"destinationConversationId"`
	Revision    int64        `json:"revision,omitempty"`
}

type scheduledTask struct {
	taskInput
	ID        string     `json:"id"`
	AccountID string     `json:"-"`
	Execution string     `json:"-"`
	State     string     `json:"state"`
	NextAt    *time.Time `json:"nextAt"`
}

const taskColumns = "id,account_id,name,instruction,spec,model_id,destination_id,execution_id,state,next_at,revision"

func scanTask(row rowScanner) (scheduledTask, error) {
	var task scheduledTask
	err := row.Scan(&task.ID, &task.AccountID, &task.Name, &task.Instruction, &task.Schedule, &task.ModelID, &task.Destination,
		&task.Execution, &task.State, &task.NextAt, &task.Revision)
	if errors.Is(err, pgx.ErrNoRows) {
		err = taskMissing
	}
	return task, err
}

func (s *Service) scheduledTaskRoutes(handle func(string, string, endpoint)) {
	const root = "/v1/scheduled-tasks"
	if os.Getenv("SCHEDULED_TASKS_ENABLED") != "true" {
		return
	}
	handle("GET", root, s.listTasks)
	handle("POST", root, s.saveTask)
	handle("POST", root+"/preview", previewTask)
	handle("POST", root+"/draft", s.draftScheduledTask)
	handle("PATCH", root+"/{id}", s.saveTask)
	handle("POST", root+"/{id}/pause", s.transitionTask("paused"))
	handle("POST", root+"/{id}/resume", s.transitionTask("active"))
	handle("DELETE", root+"/{id}", s.transitionTask("deleted"))
	handle("POST", root+"/{id}/runs", s.requestTaskRun)
	handle("GET", root+"/{id}/runs", s.listTaskRuns)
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
	return r.json(200, object{"tasks": tasks})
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
	var input taskInput
	decoder := json.NewDecoder(strings.NewReader(string(r.rawBody)))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&input) != nil || !validText(input.Name, 120) || !validText(input.Instruction, 16<<10) ||
		!modelIDPattern.MatchString(input.ModelID) || !uuidPattern.MatchString(input.Destination) {
		return taskInvalid
	}
	id := r.param("id")
	key := r.Request.Header.Get("Idempotency-Key")
	if id == "" && !validText(key, 200) {
		return taskInvalid
	}
	next, err := input.Schedule.next(time.Now())
	if err != nil || next.IsZero() {
		return taskInvalid
	}
	ctx := r.Context()
	status := http.StatusOK
	task, err := transaction(ctx, s.db, pgx.TxOptions{}, func(tx pgx.Tx) (scheduledTask, error) {
		var current scheduledTask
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
		target, err := ownedConversation(ctx, tx, r.account.ID, input.Destination, true)
		if err != nil {
			return scheduledTask{}, err
		}
		if target.Archived {
			return scheduledTask{}, taskInvalid
		}
		var internal bool
		if err := tx.QueryRow(ctx, "SELECT scheduled_execution FROM conversations WHERE id=$1", target.ID).Scan(&internal); err != nil {
			return scheduledTask{}, err
		}
		if internal {
			return scheduledTask{}, taskInvalid
		}
		if id != "" {
			if current.Revision != input.Revision {
				return current, problem(409, "SCHEDULED_TASK_REVISION", "任务已有更新，请刷新后重试。")
			}
			if current.State == "completed" || current.State == "failed" {
				return current, taskInvalid
			}
			return scanTask(tx.QueryRow(ctx, `UPDATE scheduled_tasks SET name=$2,instruction=$3,spec=$4,model_id=$5,
    destination_id=$6,next_at=$7,revision=revision+1 WHERE id=$1 RETURNING `+taskColumns,
				id, input.Name, input.Instruction, input.Schedule, input.ModelID, input.Destination, next))
		}
		var count int
		if err := tx.QueryRow(ctx, "SELECT count(*) FROM scheduled_tasks WHERE account_id=$1 AND state IN ('active','paused')", r.account.ID).Scan(&count); err != nil {
			return scheduledTask{}, err
		}
		if count >= 20 {
			return scheduledTask{}, problem(409, "SCHEDULED_TASK_LIMIT", "最多保留 20 个启用或暂停的任务。")
		}
		id, execution := uuid.NewString(), uuid.NewString()
		if _, err := tx.Exec(ctx, "INSERT INTO conversations (id,account_id,title,scheduled_execution) VALUES ($1,$2,$3,true)", execution, r.account.ID, input.Name); err != nil {
			return scheduledTask{}, err
		}
		status = http.StatusCreated
		return scanTask(tx.QueryRow(ctx, `INSERT INTO scheduled_tasks (id,account_id,name,instruction,spec,model_id,destination_id,execution_id,next_at,creation_key)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING `+taskColumns, id, r.account.ID, input.Name, input.Instruction, input.Schedule, input.ModelID, input.Destination, execution, next, key))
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
				if err := cancelPendingTaskRuns(ctx, tx, task.ID, state == "deleted"); err != nil {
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
	rows, err := queryRows(r.Context(), s.db, `SELECT r.id,r.trigger,r.status,r.requested_at,r.started_at,r.finished_at,
   r.scheduled_at,r.error_code,d.status,d.error_code,r.turn_id,t.execution_id,d.destination_id,turn.assistant_message_id
   FROM scheduled_task_runs r JOIN scheduled_tasks t ON t.id=r.task_id LEFT JOIN task_run_deliveries d ON d.run_id=r.id
   LEFT JOIN conversation_turns turn ON turn.id=r.turn_id
   WHERE r.task_id=$1 AND t.account_id=$2
     AND ($3::uuid IS NULL OR (r.requested_at,r.id) < (SELECT prev.requested_at,prev.id
          FROM scheduled_task_runs prev WHERE prev.id=$3 AND prev.task_id=$1))
   ORDER BY r.requested_at DESC,r.id DESC LIMIT $4`, func(row rowScanner) (object, error) {
		var id, trigger, status, execution string
		var requested time.Time
		var started, finished, scheduled *time.Time
		var code, delivery, deliveryCode, turn, destination, messageID *string
		err := row.Scan(&id, &trigger, &status, &requested, &started, &finished, &scheduled, &code, &delivery, &deliveryCode, &turn, &execution, &destination, &messageID)
		return object{"id": id, "trigger": trigger, "status": status, "requestedAt": requested, "startedAt": started, "finishedAt": finished,
			"scheduledAt": scheduled, "errorCode": code, "deliveryStatus": delivery, "deliveryErrorCode": deliveryCode, "turnId": turn,
			"executionConversationId": execution, "destinationConversationId": destination, "assistantMessageId": messageID}, err
	}, id, r.account.ID, before, limit+1)
	if err != nil {
		return err
	}
	result := page(rows, limit, func(item object) string { return textValue(item["id"]) })
	result["runs"] = result["items"]
	delete(result, "items")
	return r.json(200, result)
}
