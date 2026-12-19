package backend

import (
	"context"
	"encoding/json"
	"time"

	"github.com/jackc/pgx/v5"
)

type taskEmailOptions struct {
	OnSuccess bool `json:"onSuccess"`
	OnFailure bool `json:"onFailure"`
}

func parseTaskEmailOptions(raw json.RawMessage) (taskEmailOptions, error) {
	var fields map[string]*bool
	if json.Unmarshal(raw, &fields) != nil || len(fields) != 2 || fields["onSuccess"] == nil || fields["onFailure"] == nil {
		return taskEmailOptions{}, taskInvalid
	}
	return taskEmailOptions{OnSuccess: *fields["onSuccess"], OnFailure: *fields["onFailure"]}, nil
}

type taskSnapshot struct {
	taskInput
	EmailNotifications taskEmailOptions `json:"emailNotifications"`
	SuccessVersion     int64            `json:"emailSuccessVersion"`
	FailureVersion     int64            `json:"emailFailureVersion"`
	Destination        *string          `json:"destinationConversationId,omitempty"`
}

func (task scheduledTask) allowsEmail(snapshot taskSnapshot, kind string) bool {
	if task.State == "deleted" {
		return false
	}
	if kind == "success" {
		return task.EmailNotifications.OnSuccess && snapshot.EmailNotifications.OnSuccess && task.SuccessVersion == snapshot.SuccessVersion
	}
	return task.EmailNotifications.OnFailure && snapshot.EmailNotifications.OnFailure && task.FailureVersion == snapshot.FailureVersion
}

func scheduledEmailEnabled(ctx context.Context, db database, lock bool) (bool, error) {
	scheduled, err := readFeature(ctx, db, featureScheduled, lock)
	if err != nil || !scheduled.Enabled {
		return false, err
	}
	email, err := readFeature(ctx, db, featureTaskEmail, lock)
	return email.Enabled, err
}

func verifiedTaskEmail(ctx context.Context, db database, accountID string, lock bool) (string, error) {
	var address *string
	sql := "SELECT CASE WHEN status='active' AND email_verified THEN email END FROM accounts WHERE id=$1"
	if lock {
		sql += " FOR SHARE"
	}
	err := db.QueryRow(ctx, sql, accountID).Scan(&address)
	if address == nil {
		return "", err
	}
	return normalizeEmail(*address), err
}

func (s *Service) taskEmailAvailability(ctx context.Context, db database, accountID string) (string, error) {
	if s.self == nil {
		return "unavailable", nil
	}
	enabled, err := scheduledEmailEnabled(ctx, db, false)
	if err != nil || !enabled {
		return "unavailable", err
	}
	address, err := verifiedTaskEmail(ctx, db, accountID, false)
	if err != nil {
		return "", err
	}
	if address == "" {
		return "verified_email_required", nil
	}
	settings, ref, err := readMailSettings(ctx, db, false)
	if err != nil {
		return "", err
	}
	if !settings.configured(ref) {
		return "unavailable", nil
	}
	return "available", nil
}

func queueTaskEmail(ctx context.Context, tx pgx.Tx, task scheduledTask, run taskRun, status, code string) error {
	kind := ""
	switch {
	case status == "succeeded":
		kind = "success"
	case status == "failed" || status == "skipped" && code == billingInsufficient.Code:
		kind = "failure"
	}
	if kind == "" || !task.allowsEmail(run.Input, kind) {
		return nil
	}
	scheduled, err := readFeature(ctx, tx, featureScheduled, true)
	if err != nil {
		return err
	}
	if scheduled.Revision > 0 {
		email, err := readFeature(ctx, tx, featureTaskEmail, true)
		if err != nil || !scheduled.Enabled || !email.Enabled {
			return err
		}
	}
	_, err = tx.Exec(ctx, "INSERT INTO scheduled_task_emails(run_id,kind) VALUES($1,$2) ON CONFLICT DO NOTHING", run.ID, kind)
	return err
}

func revokeTaskEmails(ctx context.Context, tx pgx.Tx, taskID string, success, failure bool) error {
	if !success && !failure {
		return nil
	}
	_, err := tx.Exec(ctx, `UPDATE scheduled_task_emails e
		SET status='skipped', error_code='NOTIFICATION_REVOKED', finished_at=clock_timestamp(), claim_token=NULL, lease_until=NULL
		FROM scheduled_task_runs r WHERE r.task_id=$1 AND r.id=e.run_id AND e.status IN ('pending','preparing')
		  AND (e.kind='success' AND $2 OR e.kind='failure' AND $3)`, taskID, success, failure)
	return err
}

func publicTaskFailure(code string) string {
	switch code {
	case "BILLING_INSUFFICIENT_FUNDS":
		return "余额不足，任务已跳过。"
	case "SCHEDULED_MODEL_UNAVAILABLE":
		return "所选模型暂不可用。"
	default:
		return "任务执行失败，请打开运行记录查看。"
	}
}

func taskEmailContent(origin, taskID, runID, kind, code string, finished time.Time) (string, string) {
	link := origin + "/?task=" + taskID + "&run=" + runID
	when := "\n完成时间：" + finished.UTC().Format("2006-01-02 15:04:05") + " UTC\n"
	if kind == "success" {
		return "Personal Agent 定时任务执行成功", "状态：执行成功" + when + "查看本次结果：" + link
	}
	state := "执行失败"
	if code == billingInsufficient.Code {
		state = "已跳过"
	}
	return "Personal Agent 定时任务未成功", "状态：" + state + when + "原因：" + publicTaskFailure(code) + "\n查看运行记录：" + link
}
