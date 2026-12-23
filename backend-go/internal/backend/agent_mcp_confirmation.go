package backend

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"time"

	"github.com/jackc/pgx/v5"
	"personal-agent/backend-go/internal/timeouts"
)

var agentMCPStale = problem(409, "MCP_CONFIRMATION_STALE", "此调用的确认已失效。")

const activeAgentMCPConfirmation = `t.status IN ('queued','generating')
	AND t.agent_inputs_frozen_at IS NULL AND NOT t.skill_evidence_invalid
	AND (d.attempt_id IS NULL OR (x.finished_at IS NULL AND a.version=x.version AND (a.status='running' OR a.status='queued' AND x.resume_pending)))`

type agentMCPConfirmation struct {
	ID        string          `json:"id"`
	Agent     string          `json:"agent"`
	SessionID *string         `json:"sessionId,omitempty"`
	Source    string          `json:"source"`
	Tool      string          `json:"tool"`
	Target    string          `json:"target"`
	Arguments json.RawMessage `json:"arguments"`
}

func notifyAgentMCPConfirmation(ctx context.Context, tx pgx.Tx, t *turn) error {
	return appendEvent(ctx, tx, t.accountID, "turn.agent.confirmation", t.event())
}

func (s *Service) listAgentMCPConfirmations(r *request) error {
	ctx, conversationID, turnID := r.Context(), r.param("id"), r.param("turnID")
	if !uuidPattern.MatchString(conversationID) || !uuidPattern.MatchString(turnID) {
		return conversationMissing
	}
	if _, err := ownedConversation(ctx, s.db, r.account.ID, conversationID, false); err != nil {
		return err
	}
	items, err := queryRows(ctx, s.db, `SELECT c.call_id,COALESCE(s.name,'主 Agent'),s.id,
		c.invocation->>'Name',c.invocation->'Tool'->>'title',c.target,c.invocation->'Args'
		FROM agent_mcp_confirmations c JOIN agent_decisions d ON d.model_call_id=c.call_id
		JOIN conversation_turns t ON t.id=d.turn_id
		LEFT JOIN agent_task_attempts x ON x.id=d.attempt_id LEFT JOIN agent_tasks a ON a.id=x.task_id
		LEFT JOIN agent_sessions s ON s.id=a.session_id
		WHERE t.id=$1 AND t.conversation_id=$2 AND c.decision IS NULL AND c.expires_at>clock_timestamp()
		AND `+activeAgentMCPConfirmation+` ORDER BY d.dispatched_at,c.call_id`, func(row rowScanner) (agentMCPConfirmation, error) {
		var item agentMCPConfirmation
		err := row.Scan(&item.ID, &item.Agent, &item.SessionID, &item.Source, &item.Tool, &item.Target, &item.Arguments)
		return item, err
	}, turnID, conversationID)
	if err != nil {
		return err
	}
	if items == nil {
		items = []agentMCPConfirmation{}
	}
	return r.json(http.StatusOK, object{"calls": items, "allowConversation": true})
}

func (s *Service) submitAgentMCPConfirmation(r *request) error {
	conversationID, turnID, callID := r.param("id"), r.param("turnID"), r.param("callID")
	if !uuidPattern.MatchString(conversationID) || !uuidPattern.MatchString(turnID) || !uuidPattern.MatchString(callID) {
		return conversationMissing
	}
	input, err := r.body(1024, true, conversationInvalid, conversationTooLarge)
	if err != nil {
		return err
	}
	decision := textValue(input["decision"])
	if !allowedFields(input, "decision") || !oneOf(decision, "allow", mcpAllowConversation, "skip") {
		return invalid("请选择允许本次、允许本会话或跳过。")
	}
	if err := (agentTaskStore{s.db}).decideAgentMCP(r.Context(), r.account.ID, conversationID, turnID, callID, decision); err != nil {
		return err
	}
	return r.json(http.StatusOK, object{"id": callID, "decision": decision})
}

func (s agentTaskStore) decideAgentMCP(ctx context.Context, accountID, conversationID, turnID, callID, decision string) error {
	t := &turn{turnIDs: turnIDs{TurnID: turnID}, conversationID: conversationID, accountID: accountID}
	accepted, err := transaction(ctx, s.db, pgx.TxOptions{}, func(tx pgx.Tx) (bool, error) {
		err := tx.QueryRow(ctx, `SELECT t.assistant_message_id FROM conversation_turns t
			JOIN conversations c ON c.id=t.conversation_id
			WHERE c.account_id=$1 AND c.id=$2 AND t.id=$3 AND NOT c.archived AND c.local_device_id IS NOT DISTINCT FROM NULLIF($4,'')::uuid FOR UPDATE OF t`,
			accountID, conversationID, turnID, localDevice(ctx)).Scan(&t.AssistantID)
		if errors.Is(err, pgx.ErrNoRows) {
			return false, conversationMissing
		}
		if err != nil {
			return false, err
		}
		var prior string
		var active bool
		var call mcpInvocation
		err = tx.QueryRow(ctx, `SELECT COALESCE(c.decision,''),(`+activeAgentMCPConfirmation+`)
			AND clock_timestamp()<LEAST(c.expires_at,t.agent_deadline_at) AND d.action_result IS NULL,c.invocation
			FROM agent_mcp_confirmations c JOIN agent_decisions d ON d.model_call_id=c.call_id
			JOIN conversation_turns t ON t.id=d.turn_id
			LEFT JOIN agent_task_attempts x ON x.id=d.attempt_id LEFT JOIN agent_tasks a ON a.id=x.task_id
			WHERE c.call_id=$1 AND t.id=$2`, callID, turnID).Scan(&prior, &active, &call)
		if errors.Is(err, pgx.ErrNoRows) {
			return false, agentMCPStale
		}
		if err != nil {
			return false, err
		}
		if prior != "" {
			// A replay acknowledges the saved decision and cannot start another call.
			return prior == decision, nil
		}
		if !active {
			return false, nil
		}
		if oneOf(decision, "allow", mcpAllowConversation) {
			_, blocked, err := (turnExecution{turn: t}).prepareMCPConnection(ctx, tx, call.Revision)
			if err != nil {
				return false, err
			}
			if blocked != "" {
				decision = "invalidated"
			}
		}
		if decision == mcpAllowConversation {
			if err := grantConversationMCP(ctx, tx, conversationID); err != nil {
				return false, err
			}
		}
		// Resolve calls already waiting in this turn. Each still checks its pinned connection before dispatch.
		tasks, err := queryRows(ctx, tx, `WITH affected AS (
			UPDATE agent_mcp_confirmations c SET decision=CASE WHEN c.call_id=$1 THEN $3 ELSE 'allow' END
			FROM agent_decisions d JOIN conversation_turns t ON t.id=d.turn_id
			LEFT JOIN agent_task_attempts x ON x.id=d.attempt_id LEFT JOIN agent_tasks a ON a.id=x.task_id
			WHERE c.call_id=d.model_call_id AND t.id=$2 AND c.decision IS NULL AND (c.call_id=$1 OR
				$3='allow_conversation' AND clock_timestamp()<LEAST(c.expires_at,t.agent_deadline_at)
				AND d.action_result IS NULL AND `+activeAgentMCPConfirmation+`)
			RETURNING x.task_id
		) SELECT DISTINCT task_id FROM affected WHERE task_id IS NOT NULL`, func(row rowScanner) (string, error) {
			var id string
			err := row.Scan(&id)
			return id, err
		}, callID, turnID, decision)
		if err != nil {
			return false, err
		}
		for _, taskID := range tasks {
			if err := syncAgentTaskStep(ctx, tx, t, taskID, ""); err != nil {
				return false, err
			}
		}
		return decision != "invalidated", notifyAgentMCPConfirmation(ctx, tx, t)
	})
	if err == nil && !accepted {
		return agentMCPStale
	}
	return err
}

func (e agentDecisionRun) waitAgentMCPConfirmation(ctx context.Context, callID string, call mcpInvocation, target string, until time.Time) (string, error) {
	// Keep time for committing the expiry result before the decision loop ends.
	deadline, _ := ctx.Deadline()
	if !deadline.IsZero() {
		until = minTimeMCP(until, deadline.Add(-timeouts.Current().Control))
	}
	initial, err := transaction(ctx, e.db, pgx.TxOptions{}, func(tx pgx.Tx) (string, error) {
		if err := e.lock(ctx, tx); err != nil {
			return "", err
		}
		var state string
		err := tx.QueryRow(ctx, `SELECT CASE WHEN invocation<>$2::jsonb THEN 'invalidated'
			WHEN decision IS NOT NULL THEN decision WHEN expires_at<=clock_timestamp() THEN 'expired' ELSE '' END
			FROM agent_mcp_confirmations WHERE call_id=$1`, callID, call).Scan(&state)
		if !errors.Is(err, pgx.ErrNoRows) {
			return state, err
		}
		allowed, err := agentNetworkAllowed(ctx, tx, e.turn.TurnID)
		if err != nil {
			return "", err
		}
		if !allowed {
			return "invalidated", nil
		}
		if !time.Now().Before(until) {
			return "expired", nil
		}
		granted, err := conversationMCPAllowed(ctx, tx, e.turn.conversationID)
		if err != nil {
			return "", err
		}
		if granted {
			state = "allow"
		}
		host, err := url.Parse(target)
		if err != nil {
			return "", err
		}
		if _, err := tx.Exec(ctx, `INSERT INTO agent_mcp_confirmations(call_id,invocation,target,expires_at,decision)
			VALUES ($1,$2,$3,$4,NULLIF($5,''))`, callID, call, host.Host, until, state); err != nil {
			return "", err
		}
		if state != "" {
			return state, nil
		}
		if e.attempt != nil {
			task := e.attempt.Task
			task.Status = "waiting_confirmation"
			return "", recordAgentEvent(ctx, tx, e.turn, task, "tool.confirmation",
				object{"attemptId": e.attempt.ID, "callId": callID, "tool": call.Tool.Title})
		}
		return "", notifyAgentMCPConfirmation(ctx, tx, e.turn)
	})
	if err != nil {
		return "", err
	}
	if initial == "" {
		resume := func(context.Context) error { return nil }
		if e.park != nil {
			resume = e.park()
		}
		tick := time.NewTicker(conversationEventPollInterval)
		defer tick.Stop()
		for initial == "" {
			err = e.db.QueryRow(ctx, `SELECT COALESCE(decision,CASE WHEN expires_at<=clock_timestamp() THEN 'expired' ELSE '' END)
				FROM agent_mcp_confirmations WHERE call_id=$1`, callID).Scan(&initial)
			if err != nil {
				return "", err
			}
			if initial == "" {
				select {
				case <-ctx.Done():
					return "", context.Cause(ctx)
				case <-tick.C:
				}
			}
		}
		if err := resume(ctx); err != nil {
			return "", err
		}
	}
	if initial == "expired" {
		// Resolve the expiry/approval race under the same parent lock as the API.
		return transaction(ctx, e.db, pgx.TxOptions{}, func(tx pgx.Tx) (string, error) {
			if err := e.lock(ctx, tx); err != nil {
				return "", err
			}
			err := tx.QueryRow(ctx, `UPDATE agent_mcp_confirmations SET decision=COALESCE(decision,'expired')
				WHERE call_id=$1 RETURNING decision`, callID).Scan(&initial)
			if errors.Is(err, pgx.ErrNoRows) {
				return initial, nil
			}
			if err != nil {
				return "", err
			}
			return initial, notifyAgentMCPConfirmation(ctx, tx, e.turn)
		})
	}
	return initial, nil
}
