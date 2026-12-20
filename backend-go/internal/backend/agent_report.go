package backend

import (
	"context"
	"encoding/json"
	"errors"

	"github.com/jackc/pgx/v5"
)

var agentReportInvalid = problem(422, "AGENT_REPORT_INVALID", "子 Agent 的报告格式不符合任务要求。")

func parseAgentReport(spec agentTaskSpec, text string) (json.RawMessage, error) {
	if !spec.valid() || trim(text) == "" || len(text) > 128<<10 {
		return nil, agentReportInvalid
	}
	if spec.ReportKind != "json" {
		return json.Marshal(text)
	}
	var report map[string]json.RawMessage
	if err := json.Unmarshal([]byte(text), &report); err != nil || len(report) != len(spec.ReportFields) {
		return nil, agentReportInvalid
	}
	for _, field := range spec.ReportFields {
		if _, exists := report[field]; !exists {
			return nil, agentReportInvalid
		}
	}
	return json.Marshal(report)
}

func (s agentTaskStore) recordReportProgress(ctx context.Context, t *turn, attempt *agentAttempt, kind string, detail object) error {
	_, err := transaction(ctx, s.db, pgx.TxOptions{}, func(tx pgx.Tx) (struct{}, error) {
		var result struct{}
		if err := lockAgentExecution(ctx, tx, t); err != nil {
			return result, err
		}
		var err error
		if kind == "report.started" {
			tag, execErr := tx.Exec(ctx, `UPDATE agent_task_attempts x SET report_dispatched_at=clock_timestamp(),
				dispatched_at=COALESCE(x.dispatched_at,clock_timestamp())
				FROM agent_tasks a WHERE x.id=$1 AND a.id=x.task_id AND a.turn_id=$2 AND a.version=x.version
				AND a.status='running' AND x.finished_at IS NULL AND x.report_dispatched_at IS NULL`, attempt.ID, t.TurnID)
			if execErr == nil && tag.RowsAffected() != 1 {
				execErr = agentConflict
			}
			err = execErr
		} else {
			err = lockAgentAttempt(ctx, tx, t, attempt.ID)
		}
		if err != nil {
			return result, err
		}
		detail["attemptId"] = attempt.ID
		return result, recordAgentEvent(ctx, tx, t, attempt.Task, kind, detail)
	})
	return err
}

// Final report generation has its own request identity and wallet hold. Supply
// only this attempt's resolved history and tool results in the model input.
func (e turnExecution) runAgentReport(ctx context.Context, attempt *agentAttempt, input chatInput, budget modelBudget) error {
	store := agentTaskStore{e.db}
	if len(input.Messages) == 0 {
		return agentCommandInvalid
	}
	instructions := "Produce the report requested by the main agent using only the available evidence. State missing information and unsupported conclusions."
	if attempt.Spec.ReportKind == "json" {
		fields, err := json.Marshal(attempt.Spec.ReportFields)
		if err != nil {
			return err
		}
		instructions += " Return one JSON object with exactly these fields: " + string(fields)
	}
	reportSpec, err := json.Marshal(object{"goal": attempt.Spec.Goal, "format": attempt.Spec.ReportFormat})
	if err != nil {
		return err
	}
	if !addTurnEvidence(budget, &input, nil, "Task and report requirements:\n"+string(reportSpec)) {
		return store.finishAttempt(ctx, e.turn, attempt.ID, nil, agentReportInvalid.Code)
	}
	input.AgentStep = &agentModelStep{Kind: "report", Instructions: instructions, MaxOutputTokens: budget.OutputReserve}
	input.BillingAttempt, input.BillingPurpose = "", "platform"
	budget.SystemPrompt += "\n\n" + instructions
	if !budget.fits(input) {
		return store.finishAttempt(ctx, e.turn, attempt.ID, nil, agentReportInvalid.Code)
	}
	input.BillingAttempt, err = e.reserveAgentReport(ctx, attempt, input, budget)
	if err != nil {
		var issue *apiError
		if errors.As(err, &issue) && oneOf(issue.Code, billingUnavailable.Code, billingInsufficient.Code) {
			return store.finishAttempt(ctx, e.turn, attempt.ID, nil, issue.Code)
		}
		return err
	}
	if err := store.recordReportProgress(ctx, e.turn, attempt, "report.started", object{}); err != nil {
		return err
	}
	var summary string
	reply, err := e.client.runAgentModelStep(ctx, attempt.ID, input, func(next string) error {
		next = toolSummary(next)
		if next == summary {
			return nil
		}
		summary = next
		return store.recordReportProgress(ctx, e.turn, attempt, "reasoning", object{"summary": summary})
	})
	if ctx.Err() != nil {
		return context.Cause(ctx)
	}
	var report json.RawMessage
	if err == nil {
		report, err = parseAgentReport(attempt.Spec, reply.Text)
	}
	if err != nil {
		code := upstreamError.Code
		var issue *apiError
		if errors.As(err, &issue) {
			if issue == agentConflict || issue == generationInterrupted {
				return err
			}
			code = issue.Code
		}
		return store.finishAttempt(ctx, e.turn, attempt.ID, nil, code)
	}
	return store.finishAttempt(ctx, e.turn, attempt.ID, report, "")
}
