package backend

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"personal-agent/backend-go/internal/timeouts"
)

type agentAction struct {
	Kind         string             `json:"kind"`
	Command      *agentCommand      `json:"command,omitempty"`
	Tasks        []agentTaskRef     `json:"tasks,omitempty"`
	ArtifactID   string             `json:"artifactId,omitempty"`
	SkillCallID  string             `json:"skillCallId,omitempty"`
	Skill        *agentSkillRequest `json:"skill,omitempty"`
	Tool         *toolRequest       `json:"tool,omitempty"`
	Tools        []toolRequest      `json:"tools,omitempty"`
	RecoveryCode string             `json:"recoveryCode,omitempty"`
}

func parseAgentAction(value string) (agentAction, error) {
	var output struct {
		agentAction
		Type      string         `json:"type,omitempty"`
		SessionID string         `json:"sessionId,omitempty"`
		TaskID    string         `json:"taskId,omitempty"`
		Version   *int           `json:"version,omitempty"`
		Spec      *agentTaskSpec `json:"spec,omitempty"`
		Hint      string         `json:"hint,omitempty"`
		Report    *string        `json:"report,omitempty"`
		Content   *string        `json:"content,omitempty"`
	}
	decoder := json.NewDecoder(strings.NewReader(value))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&output) != nil || decoder.Decode(new(any)) != io.EOF {
		return agentAction{}, agentModelOutputInvalid
	}
	action := output.agentAction
	if output.Type != "" {
		if action.Kind != "" {
			return agentAction{}, agentModelOutputInvalid
		}
		action.Kind = output.Type
	}
	// Some models include a draft with the terminal report signal. The
	// separately generated report still goes through the evidence contract.
	if (output.Report != nil || output.Content != nil) &&
		(action.Kind != "report" || output.Report != nil && output.Content != nil) {
		return agentAction{}, agentModelOutputInvalid
	}
	if oneOf(action.Kind, "create", "wake", "update", "hint", "retry", "interrupt") {
		if action.Command != nil {
			return agentAction{}, agentModelOutputInvalid
		}
		command := &agentCommand{Kind: action.Kind, SessionID: output.SessionID, TaskID: output.TaskID, Spec: output.Spec, Hint: output.Hint}
		if output.Version != nil {
			command.Version = *output.Version
		}
		action.Kind, action.Command = "command", command
	} else if output.SessionID != "" || output.TaskID != "" || output.Version != nil || output.Spec != nil || output.Hint != "" {
		return agentAction{}, agentModelOutputInvalid
	}
	if action.RecoveryCode != "" || action.Kind != "skill" && action.Skill != nil ||
		action.Kind != "local_batch" && len(action.Tools) != 0 || action.ArtifactID != "" &&
		(action.Kind != "finalize" || !uuidPattern.MatchString(action.ArtifactID)) ||
		action.SkillCallID != "" && (action.Kind != "finalize" || action.ArtifactID != "" || !uuidPattern.MatchString(action.SkillCallID)) {
		return agentAction{}, agentModelOutputInvalid
	}
	switch action.Kind {
	case "command":
		if action.Command == nil || action.Tool != nil || len(action.Tasks) != 0 {
			return agentAction{}, agentModelOutputInvalid
		}
		// The persisted decision ID becomes the idempotency key at execution.
		command := *action.Command
		command.ID = uuid.Nil.String()
		if !command.valid() {
			return agentAction{}, agentModelOutputInvalid
		}
	case "status", "wait_any", "wait_all", "finalize":
		if action.Command != nil || action.Tool != nil || len(action.Tasks) == 0 && action.Kind != "finalize" {
			return agentAction{}, agentModelOutputInvalid
		}
		for _, ref := range action.Tasks {
			if !ref.valid() {
				return agentAction{}, agentModelOutputInvalid
			}
		}
	case "report":
		if action.Command != nil || action.Tool != nil || len(action.Tasks) != 0 {
			return agentAction{}, agentModelOutputInvalid
		}
	case "skill":
		if action.Skill == nil || !validAgentSkillRequest(*action.Skill) ||
			action.Tool != nil || action.Command != nil || len(action.Tasks) != 0 {
			return agentAction{}, agentModelOutputInvalid
		}
	case "tool", "mcp":
		if action.Tool == nil || action.Command != nil || len(action.Tasks) != 0 ||
			!validText(action.Tool.Name, 64) || !validAgentToolArgs(action.Tool) {
			return agentAction{}, agentModelOutputInvalid
		}
	case "local_batch":
		if action.Tool != nil || action.Command != nil || len(action.Tasks) != 0 ||
			len(action.Tools) == 0 || len(action.Tools) > localBatchMaxTools {
			return agentAction{}, agentModelOutputInvalid
		}
		for i := range action.Tools {
			if !validText(action.Tools[i].Name, 64) || !validAgentToolArgs(&action.Tools[i]) {
				return agentAction{}, agentModelOutputInvalid
			}
		}
	default:
		return agentAction{}, agentModelOutputInvalid
	}
	return action, nil
}

// Check the scope and authorized MCP catalog before persisting a model action.
// Runtime output schemas mirror this allowed set, but persisted decisions must
// remain safe if a provider path skips structured output validation.
func (e agentDecisionRun) allowedAgentAction(action agentAction) bool {
	if e.attempt != nil {
		if !oneOf(action.Kind, "tool", "mcp", "skill", "report") {
			return false
		}
	} else if action.Kind == "report" {
		return false
	}
	if action.Kind == "local_batch" {
		if e.attempt != nil || e.turn.localWorkspace == nil || !e.turn.localWorkspace.ParallelRead ||
			len(action.Tools) == 0 || len(action.Tools) > localBatchMaxTools {
			return false
		}
		for _, item := range action.Tools {
			if !e.turn.localWorkspace.allowsBatchItem(item) {
				return false
			}
		}
		return true
	}
	if action.Kind == "tool" && action.Tool != nil && action.Tool.Name == localBrowserTool {
		return e.canUseLocalBrowser()
	}
	if action.Kind == "tool" && action.Tool != nil && isLocalTool(action.Tool.Name) {
		return e.attempt == nil && e.turn.localWorkspace.allowsCall(*action.Tool)
	}
	if action.Kind == "mcp" {
		if action.Tool == nil {
			return false
		}
		_, allowed := e.currentAgentMCPCatalog()[action.Tool.Name]
		return allowed
	}
	return true
}

type agentDecision struct {
	CallID            string
	InstructionCursor int64
	Action            *agentAction
	ErrorCode         string
}

func scanAgentDecision(row rowScanner) (agentDecision, error) {
	var decision agentDecision
	err := row.Scan(&decision.CallID, &decision.InstructionCursor, &decision.Action, &decision.ErrorCode)
	return decision, err
}

type agentDecisionRun struct {
	turnExecution
	attempt    *agentAttempt
	park       func() func(context.Context) error
	mcpCatalog map[string]mcpInvocation
}

func (e agentDecisionRun) attemptID() *string {
	if e.attempt == nil {
		return nil
	}
	return &e.attempt.ID
}

func (e agentDecisionRun) lock(ctx context.Context, tx pgx.Tx) error {
	if err := lockAgentExecution(ctx, tx, e.turn); err != nil || e.attempt == nil {
		return err
	}
	return lockAgentAttempt(ctx, tx, e.turn, e.attempt.ID)
}

// nextDecision writes the possible-dispatch marker before the model stream.
// A model response can authorize commands only after action and cursor have
// committed together. An interrupted earlier stream is reported to the
// caller as unknown and never replayed under the old call ID.
func (e agentDecisionRun) nextDecision(ctx context.Context, position int, cursor int64, input chatInput,
	files []turnAttachment, tasks []agentTaskSnapshot) (agentDecision, error) {
	if position < 1 || cursor < 0 || input.AgentStep == nil || input.AgentStep.Kind != "decision" {
		return agentDecision{}, agentCommandInvalid
	}
	var send bool
	decision, err := transaction(ctx, e.db, pgx.TxOptions{}, func(tx pgx.Tx) (agentDecision, error) {
		if err := e.lock(ctx, tx); err != nil {
			return agentDecision{}, err
		}
		prior, err := scanAgentDecision(tx.QueryRow(ctx, `SELECT model_call_id,instruction_cursor,action,COALESCE(error_code,'')
			FROM agent_decisions WHERE turn_id=$1 AND position=$2 AND attempt_id IS NOT DISTINCT FROM $3::uuid`,
			e.turn.TurnID, position, e.attemptID()))
		if !errors.Is(err, pgx.ErrNoRows) {
			return prior, err
		}
		if e.attempt != nil {
			if _, err := tx.Exec(ctx, `UPDATE agent_task_attempts SET dispatched_at=COALESCE(dispatched_at,clock_timestamp())
				WHERE id=$1`, e.attempt.ID); err != nil {
				return agentDecision{}, err
			}
		}
		id := uuid.NewString()
		_, err = tx.Exec(ctx, `INSERT INTO agent_decisions(turn_id,position,model_call_id,instruction_cursor,attempt_id) VALUES ($1,$2,$3,$4,$5)`,
			e.turn.TurnID, position, id, cursor, e.attemptID())
		if err == nil && e.attempt != nil {
			err = recordAgentEvent(ctx, tx, e.turn, e.attempt.Task, "model.started", object{
				"attemptId": e.attempt.ID, "callId": id, "modelId": input.ModelID,
			})
		}
		if err == nil && e.attempt == nil && e.turn.localWorkspace != nil {
			err = writeStep(ctx, tx, e.turn, executionStep{key: "agent-decision:" + id, kind: "model", model: input.ModelID},
				"running", "", "", object{"name": input.ModelID, "stage": "decision"})
		}
		send = err == nil
		return agentDecision{CallID: id, InstructionCursor: cursor}, err
	})
	if err != nil {
		return agentDecision{}, err
	}
	if !send {
		if decision.Action == nil && decision.ErrorCode == "" {
			decision.ErrorCode = "AGENT_CALL_OUTCOME_UNKNOWN"
		}
		return decision, nil
	}

	var progress func(string) error
	var mainReasoning string
	if e.attempt != nil {
		var previous string
		progress = func(summary string) error {
			summary = toolSummary(summary)
			if summary == previous {
				return nil
			}
			previous = summary
			return (agentTaskStore{e.db}).recordReportProgress(ctx, e.turn, e.attempt, "reasoning", object{
				"callId": decision.CallID, "modelId": input.ModelID, "summary": summary,
			})
		}
	} else {
		progress = func(summary string) error {
			summary = strings.TrimSpace(strings.ReplaceAll(toolSummary(summary), "\x00", ""))
			if summary == "" || summary == mainReasoning {
				return nil
			}
			mainReasoning = summary
			return recordStep(ctx, e.db, e.turn, executionStep{key: "agent-reasoning:" + decision.CallID, kind: "reasoning", model: input.ModelID},
				"running", summary, "")
		}
	}
	call, cancel := context.WithTimeout(ctx, timeouts.Current().AuxLLM)
	result, err := e.client.runAgentModelStep(call, decision.CallID, input, progress)
	expired := call.Err() == context.DeadlineExceeded
	cancel()
	if ctx.Err() != nil {
		return agentDecision{}, context.Cause(ctx)
	}
	if expired {
		err = upstreamTimeout
	}
	if err == nil {
		action, parseErr := parseAgentAction(result.Text)
		if parseErr == nil && !e.allowedAgentAction(action) {
			parseErr = agentModelOutputInvalid
		}
		if parseErr == nil {
			if command := action.Command; command != nil && oneOf(command.Kind, "create", "wake") && command.Spec.AttachmentIDs == nil {
				command.Spec.AttachmentIDs = namedAgentAttachments(files, command.Spec.Goal)
			}
			if action.Kind == "finalize" && action.Tasks == nil && action.ArtifactID == "" && action.SkillCallID == "" {
				action.Tasks = completedAgentReports(tasks)
			}
			decision.Action = &action
		}
		err = parseErr
	}
	if err != nil {
		decision.ErrorCode = upstreamError.Code
		var issue *apiError
		if errors.As(err, &issue) {
			decision.ErrorCode = issue.Code
		}
	}
	return transaction(ctx, e.db, pgx.TxOptions{}, func(tx pgx.Tx) (agentDecision, error) {
		if err := e.lock(ctx, tx); err != nil {
			return agentDecision{}, err
		}
		var action json.RawMessage
		var invocation *mcpInvocation
		var invalidMCP *agentDecisionResult
		if decision.Action != nil {
			var err error
			action, err = json.Marshal(decision.Action)
			if decision.Action.Kind == "mcp" {
				if call, valid := prepareMCPInvocation(e.currentAgentMCPCatalog(), *decision.Action.Tool); valid {
					invocation = &call
				} else {
					invalidMCP = &agentDecisionResult{Error: "MCP_INVALID_ARGUMENTS"}
				}
			}
			if err != nil {
				return agentDecision{}, err
			}
		}
		_, err := tx.Exec(ctx, `UPDATE agent_decisions SET action=$3,error_code=NULLIF($4,''),mcp_invocation=$5,action_result=$6
			WHERE turn_id=$1 AND model_call_id=$2`, e.turn.TurnID, decision.CallID, action, decision.ErrorCode, invocation, invalidMCP)
		if err == nil && e.attempt != nil {
			err = recordAgentEvent(ctx, tx, e.turn, e.attempt.Task, "model.completed", object{
				"attemptId": e.attempt.ID, "callId": decision.CallID, "modelId": input.ModelID, "errorCode": decision.ErrorCode,
			})
		}
		if err == nil && e.attempt == nil && mainReasoning != "" {
			reasoningStatus := "completed"
			if decision.ErrorCode != "" {
				reasoningStatus = "failed"
			}
			err = writeStep(ctx, tx, e.turn, executionStep{key: "agent-reasoning:" + decision.CallID, kind: "reasoning", model: input.ModelID},
				reasoningStatus, mainReasoning, "")
		}
		if err == nil && e.attempt == nil && e.turn.localWorkspace != nil {
			status := "completed"
			if decision.ErrorCode != "" {
				status = "failed"
			}
			err = writeStep(ctx, tx, e.turn, executionStep{key: "agent-decision:" + decision.CallID, kind: "model", model: input.ModelID},
				status, "", decision.ErrorCode, object{"name": input.ModelID, "stage": "decision", "usage": result.Usage})
		}
		return decision, err
	})
}

// Preserve the model error and commit the local terminal action before the
// normal executor freezes inputs or adopts evidence. Takeover replays that action.
func (e agentDecisionRun) recoverAgentDecision(ctx context.Context, decision *agentDecision, action agentAction) error {
	action.RecoveryCode = decision.ErrorCode
	_, err := transaction(ctx, e.db, pgx.TxOptions{}, func(tx pgx.Tx) (struct{}, error) {
		var empty struct{}
		if err := e.lock(ctx, tx); err != nil {
			return empty, err
		}
		tag, err := tx.Exec(ctx, `UPDATE agent_decisions SET action=$2,error_code=NULL WHERE model_call_id=$1
			AND action IS NULL AND error_code=$3 AND action_started_at IS NULL AND action_result IS NULL`,
			decision.CallID, action, decision.ErrorCode)
		if err == nil && tag.RowsAffected() != 1 {
			err = agentConflict
		}
		return empty, err
	})
	if err == nil {
		decision.Action, decision.ErrorCode = &action, ""
	}
	return err
}

type agentDecisionResult struct {
	input             chatInput
	skillEvidence     []string
	skillInstructions []string
	Command           *agentTask        `json:"command,omitempty"`
	State             *agentObservation `json:"state,omitempty"`
	MCP               object            `json:"mcp,omitempty"`
	Web               *agentWebResult   `json:"web,omitempty"`
	Tool              *toolResult       `json:"tool,omitempty"`
	Tools             []toolResult      `json:"tools,omitempty"`
	UnknownCallID     string            `json:"unknownCallId,omitempty"`
	AdoptedArtifact   *agentArtifact    `json:"adoptedArtifact,omitempty"`
	SkillReview       *agentSkillReview `json:"skillReview,omitempty"`
	Skill             *agentSkillOutput `json:"skill,omitempty"`
	Artifact          *agentArtifact    `json:"artifact,omitempty"`
	Source            object            `json:"source,omitempty"`
	Final             bool              `json:"final,omitempty"`
	Error             string            `json:"error,omitempty"`
}

// Commands have transaction-level idempotency, and reads can safely be
// repeated when they haven't produced a committed result. A tool cannot be
// repeated implicitly once its dispatch marker has been committed.
func (e agentDecisionRun) executeAgentDecision(ctx context.Context, position int, files []turnAttachment, until time.Time, input chatInput, budget modelBudget) (agentDecisionResult, error) {
	var decision agentDecision
	var saved *agentDecisionResult
	var unknown bool
	_, err := transaction(ctx, e.db, pgx.TxOptions{}, func(tx pgx.Tx) (struct{}, error) {
		var empty struct{}
		if err := e.lock(ctx, tx); err != nil {
			return empty, err
		}
		var started bool
		err := tx.QueryRow(ctx, `SELECT model_call_id,instruction_cursor,action,COALESCE(error_code,''),
			action_started_at IS NOT NULL,action_result FROM agent_decisions
			WHERE turn_id=$1 AND position=$2 AND attempt_id IS NOT DISTINCT FROM $3::uuid`,
			e.turn.TurnID, position, e.attemptID()).Scan(&decision.CallID, &decision.InstructionCursor, &decision.Action, &decision.ErrorCode, &started, &saved)
		if errors.Is(err, pgx.ErrNoRows) {
			return empty, agentConflict
		}
		if err != nil || decision.Action == nil {
			return empty, err
		}
		if saved != nil {
			if saved.State != nil {
				current, err := recheckObservedAgentReports(ctx, tx, e.turn.TurnID, saved.State.Tasks)
				if err != nil {
					return empty, err
				}
				if !current && saved.Final {
					return empty, skillEvidenceChanged
				}
			}
			if saved.MCP != nil {
				var current bool
				if err := tx.QueryRow(ctx, `SELECT (`+agentSourceConnectionCurrent+`)
					FROM agent_decisions d CROSS JOIN (SELECT $2::text AS account_id) scope WHERE d.model_call_id=$1`,
					decision.CallID, e.turn.accountID).Scan(&current); err != nil {
					return empty, err
				}
				if !current {
					saved = &agentDecisionResult{Error: "MCP_CONNECTION_CHANGED"}
				}
			}
			return empty, nil
		}
		if decision.Action.Kind == "local_batch" || (decision.Action.Kind == "tool" && isLocalTool(decision.Action.Tool.Name)) {
			return empty, nil
		}
		if started && oneOf(decision.Action.Kind, "tool", "mcp", "skill") {
			unknown = true
			return empty, nil
		}
		if decision.Action.Kind != "tool" || decision.Action.Tool.Name == agentVisionTool || isAgentWebTool(decision.Action.Tool.Name) {
			return empty, nil
		}
		source := ""
		if strings.HasPrefix(decision.Action.Tool.Name, "table_") {
			source = tableSourceSummary(files, decision.Action.Tool.Args)
		}
		return empty, e.markAgentActionDispatch(ctx, tx, decision.CallID, "tool.started", decision.Action.Tool.Name, source, nil)
	})
	if err != nil {
		return agentDecisionResult{}, err
	}
	if saved != nil {
		return *saved, nil
	}
	if unknown {
		return agentDecisionResult{Error: "AGENT_CALL_OUTCOME_UNKNOWN", UnknownCallID: decision.CallID}, nil
	}
	if decision.Action == nil {
		code := decision.ErrorCode
		if code == "" {
			return agentDecisionResult{Error: "AGENT_CALL_OUTCOME_UNKNOWN", UnknownCallID: decision.CallID}, nil
		}
		return agentDecisionResult{Error: code}, nil
	}

	var result agentDecisionResult
	var staged *stagedAgentArtifact
	var visionRevision *int64
	var web *stagedAgentWeb
	store := agentTaskStore{e.db}
	action := decision.Action
	switch action.Kind {
	case "command":
		command := *action.Command
		command.ID = decision.CallID
		task, err := store.command(ctx, e.turn, command)
		if err == nil {
			result.Command = &task
		} else {
			var issue *apiError
			if !errors.As(err, &issue) || issue.Status >= 500 {
				return result, err
			}
			result.Error = issue.Code
		}
	case "status", "wait_any", "wait_all":
		var observation agentObservation
		if action.Kind == "status" {
			observation, err = store.observe(ctx, e.turn, action.Tasks, decision.InstructionCursor)
		} else {
			observation, err = store.wait(ctx, e.turn, action.Tasks, action.Kind == "wait_all", decision.InstructionCursor, until)
		}
		if err != nil {
			if !errors.Is(err, agentMissing) {
				return result, err
			}
			result.Error = agentMissing.Code
		} else {
			result.State = &observation
		}
	case "local_batch":
		tools, err := e.executeLocalBatch(ctx, decision.CallID, action.Tools, until)
		if err != nil {
			return result, err
		}
		result.Tools = tools
		anySucceeded := false
		for _, item := range tools {
			if item.Status == "succeeded" {
				anySucceeded = true
				break
			}
		}
		if !anySucceeded && len(tools) > 0 {
			if tools[0].Error != "" {
				result.Error = tools[0].Error
			} else {
				result.Error = "LOCAL_" + strings.ToUpper(tools[0].Status)
			}
		}
	case "tool":
		if action.Tool.Name == localBrowserTool {
			web, result.Error, err = e.executeLocalBrowser(ctx, decision.CallID, *action.Tool, until)
			if err != nil {
				return result, err
			}
			break
		}
		if isLocalTool(action.Tool.Name) {
			var tool toolResult
			tool, err = e.executeLocalTool(ctx, decision.CallID, *action.Tool, until)
			if err != nil {
				return result, err
			}
			result.Tool = &tool
			if tool.Status != "succeeded" {
				result.Error = tool.Error
				if result.Error == "" {
					result.Error = "LOCAL_" + strings.ToUpper(tool.Status)
				}
			}
			break
		}
		if isAgentWebTool(action.Tool.Name) {
			web, result.Error, err = e.executeAgentWeb(ctx, decision.CallID, *action.Tool)
			if err != nil {
				return result, err
			}
			break
		}
		var tool toolResult
		if action.Tool.Name == agentVisionTool {
			result.Source, tool, visionRevision, result.Error, err = e.executeAgentVision(ctx, decision.CallID, *action.Tool, input, budget, files)
		} else {
			result.Source, tool, result.Error, err = e.executeTurnTool(ctx, files, *action.Tool, e.turn.timeZone)
		}
		if err != nil {
			return result, err
		}
		result.Tool = &tool
	case "mcp":
		result.MCP, result.Error, err = e.executeAgentMCP(ctx, decision.CallID, *action.Tool, until)
		if err != nil {
			return result, err
		}
		if result.MCP != nil {
			evidence, err := agentActionEvidence(decision.CallID, action, result)
			if err != nil {
				return result, err
			}
			if !addTurnEvidence(budget, &input, nil, evidence) {
				result.MCP, result.Error = nil, "MCP_CONTEXT_LIMIT"
			}
		}
	case "skill":
		if agentReviewedSkill(action.Skill.ID) {
			result.SkillReview, err = e.requestAgentSkillReview(ctx, decision.CallID, *action.Skill, files)
		} else {
			result.Skill, staged, err = e.executeAgentSkill(ctx, decision.CallID, *action.Skill, input, budget, files)
		}
		if err != nil {
			var issue *apiError
			if ctx.Err() != nil || !errors.As(err, &issue) || errors.Is(err, generationInterrupted) || errors.Is(err, agentConflict) {
				return result, err
			}
			result.Error = issue.Code
		}
	case "report":
		result.Final = true
	case "finalize":
		observation, err := store.observe(ctx, e.turn, action.Tasks, decision.InstructionCursor)
		if err != nil {
			if !errors.Is(err, agentMissing) {
				return result, err
			}
			result.Error = agentMissing.Code
			break
		}
		for _, task := range observation.Tasks {
			if task.ErrorCode == skillEvidenceChanged.Code {
				result.Error = skillEvidenceChanged.Code
				break
			}
			if task.Status != "completed" || len(task.Report) == 0 {
				result.Error = agentConflict.Code
				break
			}
		}
		if result.Error != "" {
			break
		}
		result.Final, result.State = true, &observation
	}
	return transaction(ctx, e.db, pgx.TxOptions{}, func(tx pgx.Tx) (agentDecisionResult, error) {
		if staged != nil || visionRevision != nil || result.Skill != nil || action.ArtifactID != "" || action.SkillCallID != "" ||
			result.Final && e.attempt == nil && len(result.State.Tasks) != 0 {
			if err := lockContextEvidence(ctx, tx, e.turn.conversationID); err != nil {
				return result, err
			}
		}
		if err := e.lock(ctx, tx); err != nil {
			return agentDecisionResult{}, err
		}
		if result.Final && e.attempt == nil {
			current, err := recheckObservedAgentReports(ctx, tx, e.turn.TurnID, result.State.Tasks)
			if err != nil {
				return result, err
			}
			if !current {
				result = agentDecisionResult{Error: skillEvidenceChanged.Code}
			}
		}
		if result.Final && e.attempt == nil && action.SkillCallID != "" {
			review, err := e.adoptAgentSkillReview(ctx, tx, action.SkillCallID, result.State.Tasks)
			if errors.Is(err, agentSkillReviewMissing) {
				result = agentDecisionResult{Error: agentSkillReviewMissing.Code}
			} else if err != nil {
				return result, err
			} else {
				result.SkillReview = review
			}
		}
		if result.Final && e.attempt == nil {
			artifactID := action.ArtifactID
			if artifactID == "" && action.RecoveryCode != "" {
				artifactID = e.recoverableAgentArtifact(result.State.Tasks)
			}
			if err := freezeAgentInputs(ctx, tx, e.turn, decision.InstructionCursor); err != nil {
				if !errors.Is(err, agentInputPending) {
					return agentDecisionResult{}, err
				}
				result = agentDecisionResult{Error: agentInputPending.Code}
			}
			if result.Final && artifactID != "" {
				artifact, err := e.adoptAgentArtifact(ctx, tx, artifactID, result.State.Tasks)
				if errors.Is(err, fileMissing) {
					// The report still exists. The regular export can produce the requested file.
					artifact, err = nil, nil
				}
				if err != nil {
					return result, err
				}
				result.AdoptedArtifact = artifact
			}
			if result.Final {
				if action.RecoveryCode == agentDecisionTimeout.Code {
					if err := writeStep(ctx, tx, e.turn, executionStep{key: "agent-decision-deadline", kind: "agent_finalize"},
						"completed", "决策预算已用完，使用已完成的子 Agent 报告收尾。", agentDecisionTimeout.Code); err != nil {
						return agentDecisionResult{}, err
					}
				}
				if err := closeAgentWork(ctx, tx, e.turn, false, "AGENT_SUMMARIZING"); err != nil {
					return agentDecisionResult{}, err
				}
			}
		}
		if staged != nil {
			artifact, err := e.publishAgentArtifact(ctx, tx, decision.CallID, staged)
			if err != nil {
				if !errors.Is(err, skillEvidenceChanged) && !errors.Is(err, skillDisabledError) &&
					!errors.Is(err, skillNotInstalled) && !errors.Is(err, exportUnavailable) {
					return result, err
				}
				var issue *apiError
				if !errors.As(err, &issue) {
					return result, err
				}
				result.Error = issue.Code
			}
			result.Artifact = artifact
		}
		if visionRevision != nil {
			var revision int64
			if err := tx.QueryRow(ctx, "SELECT context_revision FROM conversations WHERE id=$1", e.turn.conversationID).Scan(&revision); err != nil {
				return result, err
			}
			if revision != *visionRevision {
				result.Source, result.Tool, result.Error = nil, nil, skillEvidenceChanged.Code
			}
		}
		if result.Skill != nil {
			var revision int64
			if err := tx.QueryRow(ctx, "SELECT context_revision FROM conversations WHERE id=$1", e.turn.conversationID).Scan(&revision); err != nil {
				return result, err
			}
			if revision != result.Skill.revision {
				result.Skill, result.Error = nil, skillEvidenceChanged.Code
			} else if err := checkAvailableSkill(ctx, tx, e.turn.accountID, result.Skill.ID); err != nil {
				var issue *apiError
				if !errors.As(err, &issue) {
					return result, err
				}
				result.Skill, result.Error = nil, issue.Code
			}
		}
		if web != nil {
			if web.step.kind == browserStepKind {
				var current *agentDecisionResult
				if err := tx.QueryRow(ctx, `SELECT action_result FROM agent_decisions WHERE model_call_id=$1`, decision.CallID).Scan(&current); err != nil {
					return result, err
				}
				if current != nil {
					return *current, nil
				}
				allowed, err := agentNetworkAllowed(ctx, tx, e.turn.TurnID)
				if err != nil {
					return result, err
				}
				if !allowed {
					web.sources, web.returned, result.Error = nil, 0, "BROWSER_NOT_ALLOWED"
				}
			}
			result.Web, err = e.commitAgentWeb(ctx, tx, web, result.Error)
			if err != nil {
				return result, err
			}
		}
		var committed agentDecisionResult
		err := tx.QueryRow(ctx, `UPDATE agent_decisions SET action_result=$2
			WHERE model_call_id=$1 AND action_result IS NULL RETURNING action_result`, decision.CallID, result).Scan(&committed)
		if errors.Is(err, pgx.ErrNoRows) {
			err = tx.QueryRow(ctx, "SELECT action_result FROM agent_decisions WHERE model_call_id=$1", decision.CallID).Scan(&committed)
		} else if err == nil && e.attempt == nil {
			stepStatus := "completed"
			if result.Error != "" {
				stepStatus = "failed"
			}
			switch action.Kind {
			case "local_batch":
				for i, item := range result.Tools {
					subCallID := localBatchSubCallID(decision.CallID, i)
					itemStatus := "completed"
					if item.Status != "succeeded" {
						itemStatus = "failed"
					}
					summary := item.Error
					if summary == "" {
						summary = summarizeToolResult(item.Name, item.Result)
					}
					activity := object{
						"tool":           item.Name,
						"localCallId":    subCallID,
						"decisionCallId": decision.CallID,
						"batchIndex":     i,
						"localStatus":    item.Status,
					}
					if summary != "" {
						activity["resultSummary"] = summary
					}
					if err = writeStep(ctx, tx, e.turn, executionStep{key: "agent-tool:" + subCallID, kind: "tool"},
						itemStatus, "", item.Error, activity); err != nil {
						break
					}
				}
			case "tool":
				if result.Tool != nil && action.Tool.Name != agentVisionTool && !isAgentWebTool(action.Tool.Name) {
					summary := result.Tool.Error
					if summary == "" {
						summary = summarizeToolResult(result.Tool.Name, result.Tool.Result)
					}
					activity := object{"tool": action.Tool.Name}
					if isLocalTool(action.Tool.Name) {
						activity["localCallId"] = decision.CallID
						activity["localStatus"] = result.Tool.Status
						if result.Tool.Status != "succeeded" {
							stepStatus = "failed"
						}
					}
					if summary != "" {
						activity["resultSummary"] = summary
					}
					err = writeStep(ctx, tx, e.turn, executionStep{key: "agent-tool:" + decision.CallID, kind: "tool"},
						stepStatus, "", result.Error, activity)
				}
			case "mcp":
				name, toolTitle := "", action.Tool.Name
				if result.MCP != nil {
					name = textValue(result.MCP["source"])
					if title := textValue(result.MCP["tool"]); title != "" {
						toolTitle = title
					}
				} else if call, ok := e.currentAgentMCPCatalog()[action.Tool.Name]; ok {
					name, toolTitle = call.Name, call.Tool.Title
				}
				mcpMeta := object{"tool": toolTitle}
				if name != "" {
					mcpMeta["name"] = name
				}
				err = writeStep(ctx, tx, e.turn, executionStep{key: "agent-mcp:" + decision.CallID, kind: "mcp_tool"},
					stepStatus, "", result.Error, object{"mcp": mcpMeta})
			case "skill":
				stage := action.Skill.ID
				if result.Skill != nil && result.Skill.Name != "" {
					stage = result.Skill.Name
				} else if staged != nil && staged.skill.Name != "" {
					stage = staged.skill.Name
				} else if result.SkillReview != nil && result.SkillReview.Name != "" {
					stage = result.SkillReview.Name
				}
				err = writeStep(ctx, tx, e.turn, executionStep{key: "agent-skill:" + decision.CallID, kind: "skill"},
					stepStatus, "", result.Error, object{"skillStage": stage})
			}
		} else if err == nil && e.attempt != nil && oneOf(action.Kind, "tool", "mcp") {
			tool, summary := action.Tool.Name, ""
			if result.Tool != nil {
				summary = result.Tool.Error
				if summary == "" && tool == agentVisionTool {
					summary = "已提取与任务相关的视觉信息"
				} else if summary == "" {
					summary = summarizeToolResult(result.Tool.Name, result.Tool.Result)
				}
			} else if result.Web != nil {
				summary = fmt.Sprintf("返回 %d 个来源", len(result.Web.Links))
			} else if call, ok := e.turn.mcpCatalog[tool]; ok {
				tool = call.Tool.Title
				if result.Error != "" {
					summary = mcpPublicError(result.Error)
				}
			}
			activity := object{"attemptId": e.attempt.ID, "callId": decision.CallID,
				"tool": tool, "summary": summary, "errorCode": result.Error}
			if result.Web != nil && len(result.Web.Excerpts) > 0 {
				activity["source"] = result.Web.Excerpts[0].Title
			} else if result.Source != nil {
				activity["source"] = textValue(result.Source["file"])
			}
			err = recordAgentEvent(ctx, tx, e.turn, e.attempt.Task, "tool.completed", activity)
		} else if err == nil && e.attempt != nil && result.SkillReview != nil {
			err = recordAgentEvent(ctx, tx, e.turn, e.attempt.Task, "skill.review_requested",
				object{"attemptId": e.attempt.ID, "callId": decision.CallID, "tool": result.SkillReview.Name})
		} else if err == nil && e.attempt != nil && action.Kind == "skill" && staged == nil {
			var name string
			if result.Skill != nil {
				name = result.Skill.Name
			}
			err = recordAgentEvent(ctx, tx, e.turn, e.attempt.Task, "skill.completed",
				object{"attemptId": e.attempt.ID, "callId": decision.CallID, "tool": name, "errorCode": result.Error})
		}
		return committed, err
	})
}

// Called under the parent and attempt locks immediately before the external
// operation. Custom MCP calls must also have the matching affirmative receipt.
func (e agentDecisionRun) markAgentActionDispatch(ctx context.Context, tx pgx.Tx, callID, kind, label, source string, approval *mcpInvocation) error {
	tag, err := tx.Exec(ctx, `UPDATE agent_decisions SET action_started_at=clock_timestamp()
		WHERE model_call_id=$1 AND action_started_at IS NULL AND action_result IS NULL
		AND ($2::jsonb IS NULL OR EXISTS (SELECT FROM agent_mcp_confirmations WHERE call_id=$1
			AND decision IN ('allow','allow_conversation') AND invocation=$2::jsonb))`, callID, approval)
	if err != nil {
		return err
	}
	if tag.RowsAffected() != 1 {
		return agentConflict
	}
	if e.attempt == nil {
		return nil
	}
	return recordAgentEvent(ctx, tx, e.turn, e.attempt.Task, kind,
		object{"attemptId": e.attempt.ID, "callId": callID, "tool": label, "source": source})
}
