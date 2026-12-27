package backend

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"slices"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5"
)

var (
	agentInputClosed  = problem(409, "AGENT_INPUT_CLOSED", "当前轮次已停止接收新指令，可在下一轮发送。")
	agentInputPending = problem(409, "AGENT_INPUT_PENDING", "当前轮次有尚未处理的用户指令。")
)

type agentInstruction struct {
	ID        int64
	Content   string
	CreatedAt time.Time
}

// Callers hold the turn lock used to submit instructions.
func agentNetworkAllowed(ctx context.Context, tx pgx.Tx, turnID string) (bool, error) {
	instructions, err := queryRows(ctx, tx, "SELECT content FROM agent_turn_instructions WHERE turn_id=$1", func(row rowScanner) (string, error) {
		var content string
		err := row.Scan(&content)
		return content, err
	}, turnID)
	return !slices.ContainsFunc(instructions, prohibitsWeb), err
}

func scanAgentInstruction(row rowScanner) (agentInstruction, error) {
	var instruction agentInstruction
	err := row.Scan(&instruction.ID, &instruction.Content, &instruction.CreatedAt)
	return instruction, err
}

func (s *Service) submitAgentInstruction(r *request) error {
	conversationID, turnID := r.param("id"), r.param("turnID")
	if !uuidPattern.MatchString(conversationID) || !uuidPattern.MatchString(turnID) {
		return conversationMissing
	}
	if r.Request.Header.Get(localResultHeader) == "1" {
		return s.submitLocalToolReceipt(r, conversationID, turnID)
	}
	input, err := r.body(32<<10, true, conversationInvalid, conversationTooLarge)
	if err != nil {
		return err
	}
	op, content := textValue(input["operationId"]), trim(textValue(input["content"]))
	if !allowedFields(input, "operationId", "content") || !uuidPattern.MatchString(op) ||
		!validText(content, 4096) || !wellFormedField(r.rawBody, "content") {
		return invalid("请输入有效的操作标识和 1–4096 字符的指令。")
	}
	store := agentTaskStore{s.db}
	item, err := store.submitInstruction(r.Context(), r.account.ID, conversationID, turnID, op, content)
	if err != nil {
		return err
	}
	return r.json(http.StatusAccepted, object{"instructionId": strconv.FormatInt(item.ID, 10), "at": isoTime(item.CreatedAt)})
}

// The turn lock serializes submissions with lifecycle changes and freezing.
// Replay returns the committed receipt even after the turn has ended.
func (s agentTaskStore) submitInstruction(ctx context.Context, accountID, conversationID, turnID, op, content string) (agentInstruction, error) {
	return transaction(ctx, s.db, pgx.TxOptions{}, func(tx pgx.Tx) (agentInstruction, error) {
		var accepting bool
		var assistantID string
		err := tx.QueryRow(ctx, `WITH locked AS MATERIALIZED (
			SELECT t.status,t.agent_deadline_at,t.agent_inputs_frozen_at,t.skill_evidence_invalid,t.assistant_message_id,c.archived
			FROM conversation_turns t JOIN conversations c ON c.id=t.conversation_id
			WHERE c.account_id=$1 AND c.id=$2 AND t.id=$3 AND t.dispatch_kind='interactive' AND c.local_device_id IS NOT DISTINCT FROM NULLIF($4,'')::uuid FOR UPDATE OF t
		) SELECT status IN ('queued','generating') AND COALESCE(clock_timestamp()<agent_deadline_at,false)
			AND agent_inputs_frozen_at IS NULL AND NOT skill_evidence_invalid AND NOT archived,assistant_message_id FROM locked`,
			accountID, conversationID, turnID, localDevice(ctx)).Scan(&accepting, &assistantID)
		if errors.Is(err, pgx.ErrNoRows) {
			return agentInstruction{}, conversationMissing
		}
		if err != nil {
			return agentInstruction{}, err
		}
		item, err := scanAgentInstruction(tx.QueryRow(ctx, `SELECT id,content,created_at FROM agent_turn_instructions
			WHERE turn_id=$1 AND operation_id=$2`, turnID, op))
		switch {
		case err == nil && item.Content != content:
			return agentInstruction{}, agentCommandConflict
		case !errors.Is(err, pgx.ErrNoRows):
			return item, err
		case !accepting:
			return agentInstruction{}, agentInputClosed
		}
		item, err = scanAgentInstruction(tx.QueryRow(ctx, `INSERT INTO agent_turn_instructions(turn_id,operation_id,content)
			VALUES ($1,$2,$3) RETURNING id,content,created_at`, turnID, op, content))
		if err != nil {
			return item, err
		}
		if prohibitsWeb(content) {
			if _, err := tx.Exec(ctx, `UPDATE agent_local_tool_calls SET expires_at=clock_timestamp()
				WHERE turn_id=$1 AND tool=$2 AND expires_at>clock_timestamp()`, turnID, localBrowserTool); err != nil {
				return item, err
			}
			t := &turn{turnIDs: turnIDs{TurnID: turnID, AssistantID: assistantID}, conversationID: conversationID, accountID: accountID}
			tag, err := tx.Exec(ctx, `UPDATE agent_mcp_confirmations c SET decision='invalidated'
				FROM agent_decisions d WHERE d.turn_id=$1 AND d.model_call_id=c.call_id AND c.decision IS NULL`, turnID)
			if err != nil {
				return item, err
			}
			if tag.RowsAffected() != 0 {
				if err := notifyAgentMCPConfirmation(ctx, tx, t); err != nil {
					return item, err
				}
			}
		}
		return item, appendEvent(ctx, tx, accountID, "turn.agent.instruction", object{
			"conversationId": conversationID, "turnId": turnID, "assistantMessageId": assistantID,
			"instruction": object{"id": strconv.FormatInt(item.ID, 10), "content": item.Content, "at": isoTime(item.CreatedAt)},
		})
	})
}

// Freeze only after the last instruction seen by the main agent. A concurrent
// submission either wins and has to be handled, or receives a closed response.
func (s agentTaskStore) freezeInstructions(ctx context.Context, t *turn, after int64) error {
	_, err := transaction(ctx, s.db, pgx.TxOptions{}, func(tx pgx.Tx) (struct{}, error) {
		var result struct{}
		if err := lockAgentExecution(ctx, tx, t); err != nil {
			return result, err
		}
		return result, freezeAgentInputs(ctx, tx, t, after)
	})
	return err
}

func freezeAgentInputs(ctx context.Context, tx pgx.Tx, t *turn, after int64) error {
	var pending bool
	err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT FROM agent_turn_instructions WHERE turn_id=$1 AND id>$2)`, t.TurnID, after).Scan(&pending)
	if err != nil {
		return err
	}
	if pending {
		return agentInputPending
	}
	tag, err := tx.Exec(ctx, `UPDATE conversation_turns SET agent_inputs_frozen_at=clock_timestamp()
		WHERE id=$1 AND agent_inputs_frozen_at IS NULL`, t.TurnID)
	if err != nil || tag.RowsAffected() != 1 {
		return err
	}
	payload := t.event()
	payload["accepting"] = false
	return appendEvent(ctx, tx, t.accountID, "turn.agent.inputs", payload)
}

type agentTaskRef struct {
	TaskID  string `json:"taskId"`
	Version int    `json:"version"`
}

func (r agentTaskRef) valid() bool {
	return uuidPattern.MatchString(r.TaskID) && r.Version >= 1 && r.Version <= 1<<31-1
}

type agentTaskSnapshot struct {
	agentTask
	AttemptID     string              `json:"attemptId,omitempty"`
	ErrorCode     string              `json:"errorCode,omitempty"`
	Report        json.RawMessage     `json:"report,omitempty"`
	Artifacts     []agentArtifact     `json:"artifacts,omitempty"`
	Recovery      []agentCallRecovery `json:"recovery,omitempty"`
	SkillReviews  []agentSkillReview  `json:"skillReviews,omitempty"`
	ReportDetails *agentReportDetails `json:"reportDetails,omitempty"`
}

type agentCallRecovery struct {
	CallID           string  `json:"callId"`
	Stage            string  `json:"stage"`
	Action           *string `json:"action,omitempty"`
	CommittedExcerpt *string `json:"committedExcerpt,omitempty"`
}

type agentObservation struct {
	Tasks        []agentTaskSnapshot
	Instructions []agentInstruction
	Reason       string
}

func (s agentTaskStore) observe(ctx context.Context, t *turn, refs []agentTaskRef, after int64) (agentObservation, error) {
	ids, versions := make([]string, 0, len(refs)), make([]int32, 0, len(refs))
	for _, ref := range refs {
		if !ref.valid() {
			return agentObservation{}, agentCommandInvalid
		}
		ids, versions = append(ids, ref.TaskID), append(versions, int32(ref.Version))
	}
	return transaction(ctx, s.db, snapshot, func(tx pgx.Tx) (agentObservation, error) {
		var result agentObservation
		var active bool
		err := tx.QueryRow(ctx, `SELECT status='generating' AND agent_lease_generation=$2 AND NOT skill_evidence_invalid
			AND COALESCE(clock_timestamp()<LEAST(agent_deadline_at,lease_expires_at),false)
			FROM conversation_turns WHERE id=$1 AND agent_deadline_at IS NOT NULL`, t.TurnID, t.agentLeaseGeneration).Scan(&active)
		if errors.Is(err, pgx.ErrNoRows) || err == nil && !active {
			return result, generationInterrupted
		}
		if err != nil {
			return result, err
		}
		result.Instructions, err = queryRows(ctx, tx, `SELECT id,content,created_at FROM agent_turn_instructions
			WHERE turn_id=$1 AND id>$2 ORDER BY id LIMIT 40`, scanAgentInstruction, t.TurnID, after)
		if err != nil || len(refs) == 0 {
			return result, err
		}
		result.Tasks, err = queryRows(ctx, tx, `SELECT a.id,a.session_id,s.name,v.version,
			CASE WHEN v.version<>a.version THEN 'superseded' WHEN a.status IN ('running','queued') AND EXISTS (
				SELECT FROM agent_decisions d JOIN agent_mcp_confirmations c ON c.call_id=d.model_call_id
				WHERE d.attempt_id=x.id AND c.decision IS NULL AND c.expires_at>clock_timestamp()
			) THEN 'waiting_confirmation' ELSE a.status END,
			COALESCE(x.id::text,''),COALESCE(x.error_code,''),x.report,
			(SELECT jsonb_agg(jsonb_build_object('id',o.id,'name',o.filename,'format',p.format) ORDER BY o.id)
				FROM agent_decisions d JOIN agent_artifacts p ON p.call_id=d.model_call_id
				JOIN stored_objects o ON o.id=p.object_id WHERE d.attempt_id=x.id),
			CASE WHEN x.error_code='AGENT_CALL_OUTCOME_UNKNOWN' THEN (
				SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object('callId',d.model_call_id,
					'stage',CASE WHEN d.action_result IS NULL THEN 'outcome_unknown' ELSE 'committed' END,
					'action',d.action->>'kind','committedExcerpt',left(d.action_result::text,2048))) ORDER BY d.position)
				FROM (SELECT * FROM agent_decisions d WHERE d.attempt_id=x.id ORDER BY position DESC LIMIT 6) d
			) END,x.report_details,
			(SELECT jsonb_agg(d.action_result->'skillReview' ORDER BY d.position) FROM agent_decisions d
				WHERE d.attempt_id=x.id AND d.action_result ? 'skillReview')
			FROM unnest($2::uuid[],$3::int[]) WITH ORDINALITY AS ref(task_id,version,position)
			JOIN agent_tasks a ON a.id=ref.task_id AND a.turn_id=$1
			JOIN agent_sessions s ON s.id=a.session_id
			JOIN agent_task_versions v ON v.task_id=a.id AND v.version=ref.version
			LEFT JOIN LATERAL (
				SELECT id,error_code,report,report_details FROM agent_task_attempts WHERE task_id=a.id AND version=v.version
				AND (a.version<>v.version OR a.status<>'queued' OR resume_pending)
				ORDER BY started_at DESC,id DESC LIMIT 1
			) x ON true ORDER BY ref.position`, func(row rowScanner) (agentTaskSnapshot, error) {
			var item agentTaskSnapshot
			err := row.Scan(&item.ID, &item.SessionID, &item.Name, &item.Version, &item.Status,
				&item.AttemptID, &item.ErrorCode, &item.Report, &item.Artifacts, &item.Recovery, &item.ReportDetails, &item.SkillReviews)
			return item, err
		}, t.TurnID, ids, versions)
		if err != nil {
			return result, err
		}
		if len(result.Tasks) != len(refs) {
			return result, agentMissing
		}
		_, err = recheckObservedAgentReports(ctx, tx, t.TurnID, result.Tasks)
		return result, err
	})
}

func (s agentTaskStore) wait(ctx context.Context, t *turn, refs []agentTaskRef, all bool, after int64, until time.Time) (agentObservation, error) {
	if len(refs) == 0 || until.IsZero() {
		return agentObservation{}, agentCommandInvalid
	}
	waitCtx, stop := context.WithDeadline(ctx, until)
	defer stop()
	// The API and Worker can run in different processes. Re-read the durable
	// state on the same cadence as account events without holding a connection
	// or transaction between checks. A commit between checks is still visible.
	tick := time.NewTicker(conversationEventPollInterval)
	defer tick.Stop()
	var observed agentObservation
	for waitCtx.Err() == nil {
		next, err := s.observe(waitCtx, t, refs, after)
		if err != nil {
			if waitCtx.Err() != nil {
				break
			}
			return agentObservation{}, err
		}
		observed = next
		switch {
		case len(observed.Instructions) > 0:
			observed.Reason = "instruction"
		default:
			done := 0
			for _, task := range observed.Tasks {
				switch task.Status {
				case "queued", "running", "waiting_confirmation", "stopping":
				case "superseded":
					observed.Reason = "updated"
				default:
					done++
				}
			}
			if observed.Reason == "" && (done == len(refs) || !all && done > 0) {
				observed.Reason = "ready"
			}
		}
		if observed.Reason != "" {
			return observed, nil
		}
		select {
		case <-waitCtx.Done():
		case <-tick.C:
		}
	}
	if ctx.Err() != nil {
		return agentObservation{}, context.Cause(ctx)
	}
	observed.Reason = "elapsed"
	return observed, nil
}

func (s agentTaskStore) agentHints(ctx context.Context, attempt *agentAttempt, after int64) ([]agentInstruction, error) {
	return queryRows(ctx, s.db, `SELECT e.id,c.request->>'hint',e.at
		FROM agent_task_events e JOIN agent_tasks a ON a.id=e.task_id
		JOIN agent_commands c ON c.turn_id=a.turn_id AND c.id=(e.data->>'commandId')::uuid
		WHERE e.task_id=$1 AND e.version=$2 AND e.kind='hint' AND e.id>$3 ORDER BY e.id LIMIT 40`,
		scanAgentInstruction, attempt.Task.ID, attempt.Task.Version, after)
}
