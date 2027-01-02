package backend

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"personal-agent/backend-go/internal/messaging"
	"personal-agent/backend-go/internal/timeouts"
)

var (
	conversationMissing  = problem(404, "CONVERSATION_NOT_FOUND", "Conversation not found")
	conversationInvalid  = invalid("Invalid request")
	conversationTooLarge = problem(413, "PAYLOAD_TOO_LARGE", "Request body is too large")
	cursorExpired        = problem(410, "CURSOR_EXPIRED", "Event cursor has expired")
)

type conversation struct {
	ID                      string `json:"id"`
	Title                   string `json:"title"`
	UpdatedAt               string `json:"updatedAt"`
	Pinned                  bool   `json:"pinned"`
	Archived                bool   `json:"archived"`
	ProjectID               string `json:"projectId,omitempty"`
	ProjectReferenceEnabled bool   `json:"projectReferenceEnabled"`
}

const conversationColumns = "id,title,updated_at,pinned,archived,COALESCE(project_id::text,''),project_reference_enabled"

type turnIDs struct {
	TurnID      string `json:"turnId"`
	UserID      string `json:"userMessageId"`
	AssistantID string `json:"assistantMessageId"`
}

type turn struct {
	turnIDs
	conversationID, accountID, modelID, requestID       string
	version                                             *string
	promptVersion                                       string
	preferences                                         *chatPreferences
	hasAttachments                                      bool
	recalledAttachments                                 []string
	requestedSkill                                      string
	skillDraft                                          *skillDraft
	queuedAt                                            time.Time
	agentDeadline                                       *time.Time
	localWorkspace                                      *localWorkspace
	agentLeaseGeneration                                int64
	agentWeb                                            *agentWebScope
	answerCallID, answerPriorCallID                     string
	answerReplayedCompleted                             bool
	timeZone                                            string
	thinkingMode, thinkingEffort                        string
	retryOf                                             *string
	dispatchKind                                        string
	requestedExport, exportPlan                         *documentExport
	stagedExport                                        *exportArtifact
	exportRevision                                      *int64
	exportCanKeepAnswer                                 bool
	exportFromAnswer                                    bool
	exportResult                                        *exportResult
	clarificationReply                                  *clarificationReply
	mcpSelection                                        *mcpSelection
	mcpSnapshot                                         []mcpRevision
	mcpCatalog                                          map[string]mcpInvocation
	mcpPlan                                             *mcpPlan
	mcpConnectionChanged, mcpNeedsSource, mcpDispatched bool
	mcpMode                                             string
	clarification                                       *turnClarification
	transformConfirm                                    *transformConfirm
	stagedTransform                                     *stagedTransformArtifact
	stagedTransformDraft                                *stagedTransformDraft
	stagedEmailDraft                                    *stagedEmailDraft
	failedTransformAudit                                object
	directReply                                         string
}

func (t turn) event() object {
	return object{"conversationId": t.conversationID, "turnId": t.TurnID, "assistantMessageId": t.AssistantID}
}

func scanConversation(row rowScanner) (conversation, error) {
	var c conversation
	var at time.Time
	err := row.Scan(&c.ID, &c.Title, &at, &c.Pinned, &c.Archived, &c.ProjectID, &c.ProjectReferenceEnabled)
	c.UpdatedAt = isoTime(at)
	return c, err
}

func ownedConversation(ctx context.Context, db database, accountID, id string, lock bool) (conversation, error) {
	sql := "SELECT " + conversationColumns + " FROM conversations WHERE id=$1 AND account_id=$2 AND local_device_id IS NOT DISTINCT FROM NULLIF($3,'')::uuid"
	if lock {
		sql += " FOR UPDATE"
	}
	c, err := scanConversation(db.QueryRow(ctx, sql, id, accountID, localDevice(ctx)))
	if errors.Is(err, pgx.ErrNoRows) {
		err = conversationMissing
	}
	return c, err
}

func touchConversation(ctx context.Context, db database, id, resultMessageID string) (string, error) {
	var at time.Time
	err := db.QueryRow(ctx, `UPDATE conversations SET updated_at=clock_timestamp(),
		unread_result_message_id=COALESCE(NULLIF($2,'')::uuid,unread_result_message_id)
		WHERE id=$1 RETURNING updated_at`, id, resultMessageID).Scan(&at)
	return isoTime(at), err
}

func appendEvent(ctx context.Context, tx pgx.Tx, accountID, event string, data object) error {
	conversationID, _ := data["conversationId"].(string)
	if c, ok := data["conversation"].(conversation); ok && conversationID == "" {
		conversationID = c.ID
	}
	if !uuidPattern.MatchString(conversationID) {
		conversationID = ""
	}
	var latest, retained int64
	err := tx.QueryRow(ctx, `INSERT INTO conversation_event_cursors (account_id,last_event_id,retained_through)
		VALUES ($1,1,0) ON CONFLICT (account_id) DO UPDATE SET
		last_event_id=conversation_event_cursors.last_event_id+1,
		retained_through=GREATEST(conversation_event_cursors.retained_through,conversation_event_cursors.last_event_id+1-10000)
		RETURNING last_event_id,retained_through`, accountID).Scan(&latest, &retained)
	if err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, "INSERT INTO conversation_account_events (account_id,id,event_type,payload,local_device_id) VALUES ($1,$2,$3,$4,(SELECT local_device_id FROM conversations WHERE id=NULLIF($5,'')::uuid AND account_id=$1))", accountID, latest, event, data, conversationID); err != nil {
		return err
	}
	if retained != 0 {
		_, err = tx.Exec(ctx, "DELETE FROM conversation_account_events WHERE account_id=$1 AND id<=$2", accountID, retained)
	}
	return err
}

func eventCursor(ctx context.Context, db database, accountID string) (latest, retained int64, err error) {
	err = db.QueryRow(ctx, "SELECT last_event_id,retained_through FROM conversation_event_cursors WHERE account_id=$1", accountID).
		Scan(&latest, &retained)
	if errors.Is(err, pgx.ErrNoRows) {
		err = nil
	}
	return
}

func (s *Service) conversationRoutes(handle func(string, string, endpoint)) {
	s.cloudProjectRoutes(handle)
	handle("GET", "/v1/skills", s.availableSkills)
	handle("GET", "/v1/skill-market", s.skillMarket)
	handle("PATCH", "/v1/skills/{skillID}", s.changeSkill)
	handle("DELETE", "/v1/skills/{skillID}", s.changeSkill)
	handle("POST", "/v1/skill-drafts/{turnID}/save", s.saveSkillDraft)
	handle("POST", "/v1/conversations/{id}/title-suggestion", s.suggestTitle)
	handle("POST", "/v1/conversations", onLocalDevice(s.createConversation))
	handle("GET", "/v1/conversations", s.listConversations)
	handle("GET", "/v1/conversations/search", s.searchConversations)
	handle("GET", "/v1/conversations/{id}", onLocalDevice(s.conversationDetail))
	handle("GET", "/v1/conversations/{id}/agents", onLocalDevice(s.listAgentSessions))
	handle("GET", "/v1/conversations/{id}/agents/{agentID}", onLocalDevice(s.getAgentSession))
	handle("GET", "/v1/conversations/{id}/web-snapshots/{snapshotID}", onLocalDevice(s.getWebSnapshot))
	handle("PATCH", "/v1/conversations/{id}", s.updateConversation)
	handle("POST", "/v1/conversations/{id}/turns", onLocalDevice(s.enqueueTurn))
	handle("POST", "/v1/conversations/{id}/turns/{turnID}/cancel", onLocalDevice(s.cancelTurn))
	handle("POST", "/v1/conversations/{id}/turns/{turnID}/instructions", onLocalDevice(s.submitAgentInstruction))
	handle("POST", "/v1/conversations/{id}/turns/{turnID}/local-browser/{callID}/claim", onLocalDevice(s.claimLocalBrowser))
	handle("GET", "/v1/conversations/{id}/turns/{turnID}/agent-confirmations", onLocalDevice(s.listAgentMCPConfirmations))
	handle("POST", "/v1/conversations/{id}/turns/{turnID}/agent-confirmations/{callID}", onLocalDevice(s.submitAgentMCPConfirmation))
	handle("POST", "/v1/conversations/{id}/results/{messageID}/read", s.readConversationResult)
	handle("GET", "/v1/events", onLocalDevice(s.events))
}

func (s *Service) listConversations(r *request) error {
	ctx := r.Context()
	out, err := transaction(ctx, s.db, snapshot, func(tx pgx.Tx) (object, error) {
		type result struct {
			MessageID string `json:"messageId"`
			Status    string `json:"status"`
		}
		type summary struct {
			conversation
			ActiveStatus *string `json:"activeStatus,omitempty"`
			UnreadResult *result `json:"unreadResult,omitempty"`
		}
		items, err := queryRows(ctx, tx, `SELECT c.id,c.title,c.updated_at,c.pinned,c.archived,COALESCE(c.project_id::text,''),c.project_reference_enabled,active.status,
			c.unread_result_message_id,result.status
			FROM conversations c
			LEFT JOIN conversation_turns active ON active.conversation_id=c.id AND active.status IN ('queued','generating')
			LEFT JOIN conversation_turns result ON result.assistant_message_id=c.unread_result_message_id
			WHERE c.account_id=$1 AND c.local_device_id IS NULL AND NOT c.scheduled_execution ORDER BY c.updated_at DESC,c.id`, func(row rowScanner) (summary, error) {
			var c summary
			var at time.Time
			var messageID, status *string
			err := row.Scan(&c.ID, &c.Title, &at, &c.Pinned, &c.Archived, &c.ProjectID, &c.ProjectReferenceEnabled, &c.ActiveStatus, &messageID, &status)
			c.UpdatedAt = isoTime(at)
			if messageID != nil && status != nil {
				c.UnreadResult = &result{MessageID: *messageID, Status: *status}
			}
			return c, err
		}, r.account.ID)
		if err != nil {
			return nil, err
		}
		latest, _, err := eventCursor(ctx, tx, r.account.ID)
		if err != nil {
			return nil, err
		}
		formats, err := availableExportFormats(ctx, tx)
		if err != nil {
			return nil, err
		}
		scheduled, err := scheduledEnabled(ctx, tx, false)
		if err != nil {
			return nil, err
		}
		var hasTasks bool
		if err := tx.QueryRow(ctx, "SELECT EXISTS(SELECT 1 FROM scheduled_tasks WHERE account_id=$1 AND state<>'deleted')", r.account.ID).Scan(&hasTasks); err != nil {
			return nil, err
		}
		projects, err := cloudProjects(ctx, tx, r.account.ID)
		if err != nil {
			return nil, err
		}
		return object{"conversations": items, "projects": projects, "exportFormats": formats, "lastEventId": strconv.FormatInt(latest, 10), "scheduledTasksEnabled": scheduled, "hasScheduledTasks": hasTasks}, nil
	})
	if err != nil {
		return err
	}
	return r.json(200, out)
}

func (s *Service) readConversationResult(r *request) error {
	ctx, id, messageID := r.Context(), r.param("id"), r.param("messageID")
	if !uuidPattern.MatchString(id) || !uuidPattern.MatchString(messageID) {
		return conversationMissing
	}
	if err := pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		tag, err := tx.Exec(ctx, `UPDATE conversations SET unread_result_message_id=NULL
			WHERE id=$1 AND account_id=$2 AND unread_result_message_id=$3`, id, r.account.ID, messageID)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			_, err = ownedConversation(ctx, tx, r.account.ID, id, false)
			return err
		}
		return appendEvent(ctx, tx, r.account.ID, "conversation.result_read", object{"conversationId": id, "messageId": messageID})
	}); err != nil {
		return err
	}
	r.WriteHeader(http.StatusNoContent)
	return nil
}

func (s *Service) updateConversation(r *request) error {
	ctx, id := r.Context(), r.param("id")
	if !uuidPattern.MatchString(id) {
		return conversationMissing
	}
	input, err := r.body(4096, true, conversationInvalid, conversationTooLarge)
	if err != nil {
		return err
	}
	if len(input) == 0 || !allowedFields(input, "title", "pinned", "archived") {
		return conversationInvalid
	}
	var title *string
	if raw, exists := input["title"]; exists {
		value := trim(textValue(raw))
		if !validText(value, 200) || !wellFormedField(r.rawBody, "title") {
			return invalid("请输入 1–200 个字符的对话标题。")
		}
		title = &value
	}
	pinned, pinChange := input["pinned"].(bool)
	archived, archiveChange := input["archived"].(bool)
	if _, exists := input["pinned"]; exists && !pinChange {
		return conversationInvalid
	}
	if _, exists := input["archived"]; exists && !archiveChange {
		return conversationInvalid
	}
	result, err := transaction(ctx, s.db, pgx.TxOptions{}, func(tx pgx.Tx) (conversation, error) {
		current, err := ownedConversation(ctx, tx, r.account.ID, id, true)
		if err != nil {
			return current, err
		}
		next := current
		if title != nil {
			next.Title = *title
		}
		if pinChange {
			next.Pinned = pinned
		}
		if archiveChange {
			next.Archived = archived
		}
		if next.Archived {
			if pinChange && pinned {
				return current, problem(409, "CONVERSATION_ARCHIVED", "请先取消归档，再置顶对话。")
			}
			next.Pinned = false
		}
		if title != nil {
			if _, err := tx.Exec(ctx, "UPDATE conversations SET title_pending=false,title_lease=NULL WHERE id=$1", id); err != nil {
				return current, err
			}
		}
		if next == current {
			return current, nil
		}
		if _, err := tx.Exec(ctx, "UPDATE conversations SET title=$2,pinned=$3,archived=$4 WHERE id=$1",
			id, next.Title, next.Pinned, next.Archived); err != nil {
			return current, err
		}
		if next.Archived {
			if err := updateMCPConfirmation(ctx, tx, id, "", nil); err != nil {
				return current, err
			}
		}
		return next, appendEvent(ctx, tx, r.account.ID, "conversation.updated", object{"conversation": next})
	})
	if err != nil {
		return err
	}
	return r.json(200, result)
}

func (s *Service) conversationDetail(r *request) error {
	ctx, id := r.Context(), r.param("id")
	if !uuidPattern.MatchString(id) {
		return conversationMissing
	}
	window, err := parseMessageWindow(r)
	if err != nil {
		return err
	}
	out, err := transaction(ctx, s.db, snapshot, func(tx pgx.Tx) (object, error) {
		c, err := ownedConversation(ctx, tx, r.account.ID, id, false)
		if err != nil {
			return nil, err
		}
		var scheduledExecution bool
		if err := tx.QueryRow(ctx, "SELECT scheduled_execution FROM conversations WHERE id=$1", id).Scan(&scheduledExecution); err != nil {
			return nil, err
		}
		windowed := window.limit > 0
		var positions []int64
		hasOlder, hasNewer := false, false
		if windowed {
			positions, hasOlder, hasNewer, err = loadMessageWindow(ctx, tx, id, window)
			if err != nil {
				return nil, err
			}
		}
		messages := make([]object, 0)
		if !windowed || len(positions) > 0 {
			stepsSQL := publicTurnStepsJSON
			if localDevice(ctx) != "" {
				stepsSQL = localTurnStepsJSON
			}
			bounds := ""
			args := []any{id, r.account.ID}
			if windowed {
				bounds = " WHERE m.position >= $3 AND m.position <= $4"
				args = append(args, positions[0], positions[len(positions)-1])
			}
			messages, err = queryRows(ctx, tx, `SELECT m.id,m.turn_id,m.role,m.content,t.model_id,t.status,t.failure_code,t.failure_message,m.web,t.retry_of,t.queued_at,
            CASE WHEN m.role='user' THEN (SELECT COALESCE(jsonb_agg(jsonb_strip_nulls(jsonb_build_object('id',f.object_id,'name',o.filename,'previewable',
                    o.content_type IN ('application/pdf','image/png','image/jpeg','image/gif','image/webp')
                    OR o.filename ~* '\.(pdf|txt|md|markdown)$','sourceKind',f.source_kind,'sourceMeta',f.source_meta))
              ORDER BY array_position(t.attachment_ids,f.object_id),f.created_at,f.object_id),'[]'::jsonb)
              FROM conversation_files f JOIN stored_objects o ON o.id=f.object_id WHERE f.conversation_id=$1 AND (f.message_id=m.id OR f.object_id=ANY(t.attachment_ids)) AND NOT f.generated)
              WHEN m.role='assistant' THEN (SELECT COALESCE(jsonb_agg(jsonb_strip_nulls(jsonb_build_object('id',f.object_id,'name',o.filename,'size',o.size_bytes,'contentType',o.content_type,'previewable',
                    o.content_type IN ('application/pdf','image/png','image/jpeg','image/gif','image/webp')
                    OR o.filename ~* '\.(pdf|txt|md|markdown)$','sourceKind',f.source_kind,'sourceMeta',f.source_meta))
              ORDER BY f.created_at,f.object_id),'[]'::jsonb)
              FROM conversation_files f JOIN stored_objects o ON o.id=f.object_id WHERE f.conversation_id=COALESCE(m.source_conversation,$1) AND f.message_id=m.id AND f.source_kind='email_attachment') END,
            CASE WHEN m.role='assistant' THEN `+stepsSQL+` END,
            CASE WHEN m.role='assistant' THEN `+publicContextBudgetSQL+` END,
            CASE WHEN m.role='assistant' AND t.skill ? 'draft' THEN
              t.skill || jsonb_build_object('draftSaved',EXISTS(SELECT 1 FROM marketplace_skills s WHERE s.id=t.id))
              WHEN m.role='assistant' AND t.skill ? 'transformDraft' THEN
              jsonb_set(t.skill, '{transformDraft,status}', COALESCE((SELECT to_jsonb(d.status) FROM table_transform_drafts d WHERE d.id=(t.skill->'transformDraft'->>'draftId')::uuid), t.skill->'transformDraft'->'status'))
              WHEN m.role='assistant' AND t.skill ? 'emailDraft' THEN
              `+mergeEmailDraftSkillSQL+`
              WHEN m.role='assistant' THEN t.skill END,m.scheduled_run_id,m.source_conversation,
            CASE WHEN m.role='assistant' AND m.source_conversation IS NULL THEN t.export_result END,
            CASE WHEN m.role='assistant' AND m.source_conversation IS NULL THEN `+publicArtifactsSQL+` END,
            CASE WHEN m.role='assistant' AND m.source_conversation IS NULL THEN t.clarification - 'resolved' - 'notes' - 'attachmentIds' END,
            CASE WHEN m.role='user' THEN t.clarification_reply->>'turnId' END,
            CASE WHEN m.role='assistant' THEN (SELECT id FROM billing_requests b
              WHERE b.account_id=$2 AND b.phase='live' AND (
				t.agent_answer_call_id IS NULL AND b.turn_id=t.id OR
				b.id=(SELECT billing_request_id FROM agent_answer_calls WHERE call_id=t.agent_answer_call_id)
			  )) END,
            CASE WHEN m.role='assistant' AND m.source_conversation IS NULL THEN t.follow_up_questions END,
            CASE WHEN m.role='assistant' AND m.source_conversation IS NULL AND t.agent_deadline_at IS NOT NULL THEN
              (SELECT jsonb_agg(jsonb_build_object('id',i.id::text,'content',i.content,'at',i.created_at) ORDER BY i.id)
               FROM agent_turn_instructions i WHERE i.turn_id=t.id) END,
			CASE WHEN m.role='assistant' THEN t.agent_answer_call_id END,
			CASE WHEN m.role='assistant' THEN EXISTS(SELECT FROM agent_answer_calls a WHERE a.turn_id=t.id AND a.superseded_at IS NOT NULL) ELSE false END,
			CASE WHEN m.role='assistant' AND m.source_conversation IS NULL AND t.agent_deadline_at IS NOT NULL THEN
				EXISTS (SELECT FROM billing_requests b WHERE b.account_id=$2 AND b.phase='live' AND (b.turn_id=t.id OR
					(b.agent_turn_id=t.id AND EXISTS (SELECT FROM billing_delivery_facts f WHERE f.request_id=b.id AND f.outcome='delivered'))))
				ELSE false END,
			CASE WHEN m.role='assistant' AND m.source_conversation IS NULL THEN t.project_sources END
			FROM (
    SELECT m.id,m.turn_id,m.role,m.content,m.web,m.position,m.conversation_id,r.id AS scheduled_run_id,NULL::uuid AS source_conversation
     FROM conversation_messages m LEFT JOIN scheduled_task_runs r ON r.turn_id=m.turn_id
        AND m.role='assistant' AND r.snapshot->>'destinationConversationId' IS NULL
     WHERE m.conversation_id=$1
    UNION ALL SELECT a.id,a.turn_id,a.role,a.content,a.web,d.position,d.destination_id,d.run_id,a.conversation_id
     FROM task_run_deliveries d JOIN scheduled_task_runs r ON r.id=d.run_id
     JOIN conversation_turns original ON original.id=r.turn_id
     JOIN conversation_messages a ON a.id=original.assistant_message_id
     WHERE d.destination_id=$1 AND d.status='delivered'
   ) m JOIN conversation_turns t ON t.id=m.turn_id`+bounds+` ORDER BY m.position`, func(row rowScanner) (object, error) {
				var id, turnID, role, content, model, status string
				var code, failure, retryOf, scheduledRun, sourceConversation *string
				var queuedAt time.Time
				var web, attachments, steps, budget, skill, artifacts, exportResult, clarification, followUps, agentInstructions, projectSources json.RawMessage
				var clarificationReplyTo, billingID, answerCallID *string
				var answerReplaced, agentTurnBilling bool
				err := row.Scan(&id, &turnID, &role, &content, &model, &status, &code, &failure, &web, &retryOf, &queuedAt, &attachments, &steps, &budget, &skill, &scheduledRun, &sourceConversation, &exportResult, &artifacts, &clarification, &clarificationReplyTo, &billingID, &followUps, &agentInstructions, &answerCallID, &answerReplaced, &agentTurnBilling, &projectSources)
				out := object{"id": id, "turnId": turnID, "role": role, "content": content}
				if billingID != nil {
					out["billingId"] = *billingID
				}
				if agentTurnBilling {
					out["agentTurnBilling"] = true
				}
				if len(clarification) > 0 {
					out["clarification"] = clarification
				}
				if clarificationReplyTo != nil {
					out["clarificationReplyTo"] = *clarificationReplyTo
				}
				if role == "user" && len(attachments) > 0 {
					out["attachments"] = attachments
				}
				if role == "assistant" && len(attachments) > 0 && string(attachments) != "[]" {
					out["emailAttachments"] = attachments
				}
				if scheduledRun != nil {
					out["scheduledRunId"] = *scheduledRun
				}
				if sourceConversation != nil {
					out["sourceConversationId"] = *sourceConversation
				}
				if role == "assistant" {
					if answerCallID != nil {
						out["answerCallId"] = *answerCallID
					}
					if answerReplaced {
						out["answerReplaced"] = true
					}
					out["modelId"], out["status"], out["steps"], out["queuedAt"] = model, status, steps, isoTime(queuedAt)
					if len(exportResult) > 0 {
						out["export"] = exportResult
					}
					if len(artifacts) > 0 {
						out["artifacts"] = artifacts
					}
					if len(skill) > 0 {
						out["skill"] = skill
					}
					if len(budget) > 0 {
						out["contextBudget"] = budget
					}
					if retryOf != nil {
						out["retryOf"] = *retryOf
					}
					if len(agentInstructions) > 0 {
						out["agentInstructions"] = agentInstructions
					}
					if len(projectSources) > 0 {
						out["projectSources"] = projectSources
					}
					if len(followUps) > 0 {
						out["followUpQuestions"] = followUps
					}
					if len(web) != 0 {
						out["web"] = web
					}
					if code != nil && failure != nil {
						out["error"] = object{"code": *code, "message": *failure}
					}
				}
				return out, err
			}, args...)
		}
		if err != nil {
			return nil, err
		}
		var accepting *string
		if !c.Archived {
			err := tx.QueryRow(ctx, `SELECT (SELECT id FROM conversation_turns WHERE conversation_id=$1
				AND status IN ('queued','generating') AND agent_deadline_at>clock_timestamp()
				AND agent_inputs_frozen_at IS NULL AND NOT skill_evidence_invalid)`, id).Scan(&accepting)
			if err != nil {
				return nil, err
			}
		}
		latest, _, err := eventCursor(ctx, tx, r.account.ID)
		result := object{"conversation": c, "messages": messages, "lastEventId": strconv.FormatInt(latest, 10), "scheduledExecution": scheduledExecution}
		if localDevice(ctx) != "" {
			calls, err := pendingLocalCalls(ctx, tx, id)
			if err != nil {
				return nil, err
			}
			result["localToolCalls"] = calls
		}
		if accepting != nil {
			result["agentInputTurnId"] = *accepting
		}
		if windowed {
			result["hasOlder"] = hasOlder
			result["hasNewer"] = hasNewer
			if hasNewer {
				var model string
				err := tx.QueryRow(ctx, `SELECT t.model_id FROM conversation_messages m
					JOIN conversation_turns t ON t.id=m.turn_id
					WHERE m.conversation_id=$1 AND m.role='assistant' ORDER BY m.position DESC LIMIT 1`, id).Scan(&model)
				if err != nil && !errors.Is(err, pgx.ErrNoRows) {
					return nil, err
				}
				if model != "" {
					result["latestModelId"] = model
				}
			}
			if len(positions) > 0 {
				result["oldestPosition"] = positions[0]
				result["newestPosition"] = positions[len(positions)-1]
			}
		}
		return result, err
	})
	if err != nil {
		return err
	}
	return r.json(200, out)
}

func checkSubmission(ctx context.Context, db database, c conversation, submission turnSubmission) (*turnIDs, error) {
	var ids turnIDs
	var savedModel, savedContent, mode, effort string
	var retryOf, timeZone, requestedSkill, quoteVersion, followUpFrom string
	var attachments []string
	var requestedExport *documentExport
	var reply *clarificationReply
	var confirm *transformConfirm
	var mcpRequest *mcpSelection
	var savedWorkspace *localWorkspace
	err := db.QueryRow(ctx, `SELECT t.id,t.user_message_id,t.assistant_message_id,t.model_id,m.content,t.attachment_ids::text[],t.thinking_mode,t.thinking_effort,COALESCE(t.retry_of::text,''),t.time_zone,t.requested_skill_id,t.requested_export,t.clarification_reply,t.transform_confirm,COALESCE(t.billing_quote_version::text,''),COALESCE(t.follow_up_from_message_id::text,''),t.mcp_selection,t.local_workspace
		FROM conversation_turns t JOIN conversation_messages m ON m.id=t.user_message_id
		WHERE t.conversation_id=$1 AND t.idempotency_key=$2`, c.ID, submission.key).
		Scan(&ids.TurnID, &ids.UserID, &ids.AssistantID, &savedModel, &savedContent, &attachments, &mode, &effort, &retryOf, &timeZone, &requestedSkill, &requestedExport, &reply, &confirm, &quoteVersion, &followUpFrom, &mcpRequest, &savedWorkspace)
	if err == nil {
		if (mcpRequest != nil && mcpRequest.Reply != nil) || (reply != nil && len(reply.Answers) > 0) || (confirm != nil && retryOf == "") {
			savedContent = ""
		}
		if mcpRequest != nil && mcpRequest.Reply != nil {
			attachments = nil
		}
		if !sameLocalWorkspace(savedWorkspace, submission.localWorkspace) || !sameMCPSelection(mcpRequest, submission.mcpSelection) || followUpFrom != submission.followUpFrom || quoteVersion != submission.billingQuoteVersion || savedModel != submission.model || savedContent != submission.content || !sameClarificationReply(reply, submission.clarificationReply) || !sameTransformConfirm(confirm, submission.transformConfirm) || mode != submission.thinkingMode || effort != submission.thinkingEffort || retryOf != submission.retryOf || timeZone != submission.timeZone || requestedSkill != submission.skillID || !sameExport(requestedExport, submission.export) || !slices.Equal(attachments, submission.attachments) {
			return nil, problem(409, "IDEMPOTENCY_CONFLICT", "Idempotency key was used with different input")
		}
		return &ids, nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return nil, err
	}
	if submission.followUpFrom != "" {
		if err := validateFollowUpSubmission(ctx, db, c, submission); err != nil {
			return nil, err
		}
	}
	active, err := conversationTurnActive(ctx, db, c.ID)
	if active {
		return nil, problem(409, "TURN_IN_PROGRESS", "A turn is already in progress")
	}
	return nil, err
}

func conversationTurnActive(ctx context.Context, db database, id string) (bool, error) {
	var active bool
	err := db.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM conversation_turns
		WHERE conversation_id=$1 AND status IN ('queued','generating'))`, id).Scan(&active)
	return active, err
}

type turnConfig struct {
	modelVersion  *string
	promptVersion string
}

func (s *Service) prepareTurn(ctx context.Context, requestID string, submission turnSubmission) (turnConfig, error) {
	var config turnConfig
	if s.runtime == nil {
		return config, upstreamError
	}
	promptVersion, err := s.activePrompt(ctx)
	if err != nil {
		return config, err
	}
	version, err := s.models.active(ctx)
	if err != nil {
		return config, err
	}
	ctx, cancel := context.WithTimeout(ctx, timeouts.Current().Control)
	defer cancel()
	models, err := s.runtime.list(ctx, requestID, version)
	if err != nil {
		return config, err
	}
	for _, item := range models {
		if item.ID == submission.model && item.chatAvailable() {
			if !item.Thinking.supports(submission.thinkingMode, submission.thinkingEffort) {
				return config, problem(422, "THINKING_UNAVAILABLE", "当前模型不支持本轮思考设置。")
			}
			return turnConfig{version, promptVersion}, nil
		}
	}
	return config, modelMissing
}

type turnSubmission struct {
	mcpSelection                 *mcpSelection
	projectID                    string
	billingQuoteVersion          string
	followUpFrom                 string
	key, model, content          string
	attachments                  []string
	thinkingMode, thinkingEffort string
	retryOf, timeZone, skillID   string
	dispatchKind, scheduledRunID string
	localWorkspace               *localWorkspace
	export                       *documentExport
	clarificationReply           *clarificationReply
	transformConfirm             *transformConfirm
	resumeSkillID                string
	resumeExport                 *documentExport
	resumeAttachmentIDs          []string
}

func readTurnSubmission(r *request) (turnSubmission, error) {
	var submission turnSubmission
	input, err := r.body(runtimeBodyLimit, true, conversationInvalid, llmTooLarge)
	if err != nil {
		return submission, err
	}
	model, content := textValue(input["modelId"]), textValue(input["content"])
	key := r.Request.Header.Get("Idempotency-Key")
	if raw, exists := input["content"]; exists {
		if _, ok := raw.(string); !ok || !wellFormedField(r.rawBody, "content") {
			return submission, conversationInvalid
		}
	}
	if key == "" || textLength(key) > 200 || strings.ContainsRune(key, 0) || !allowedFields(input, "localWorkspace", "content", "modelId", "webEnabled", "attachmentIds", "thinkingMode", "thinkingEffort", "retryOf", "timeZone", "skillId", "export", "clarificationReply", "transformConfirm", "billingQuoteVersion", "followUpFromMessageId", "mcpMode", "mcpConnectionIds", "mcpConfirmationReply", "projectId") ||
		!modelIDPattern.MatchString(model) || (content != "" && !validText(content, runtimeBodyLimit)) {
		return submission, conversationInvalid
	}
	submission = turnSubmission{key: key, model: model, content: content, attachments: []string{}, thinkingMode: "default"}
	submission.projectID, err = projectRequestID(input, "projectId")
	if err != nil {
		return submission, err
	}
	submission.mcpSelection, err = parseMCPSelection(input)
	if err != nil {
		return submission, err
	}
	if raw, found := input["billingQuoteVersion"]; found {
		submission.billingQuoteVersion = modelVersionID(raw)
		if submission.billingQuoteVersion == "" {
			return submission, conversationInvalid
		}
	}
	if raw, exists := input["export"]; exists {
		plan, err := parseDocumentExport(raw)
		if err != nil {
			return submission, err
		}
		submission.export = plan
	}
	if raw, exists := input["skillId"]; exists {
		var ok bool
		submission.skillID, ok = raw.(string)
		if !ok || !knownSkill(submission.skillID) && !uuidPattern.MatchString(submission.skillID) {
			return submission, skillUnavailable
		}
	}
	if raw, exists := input["timeZone"]; exists {
		submission.timeZone = textValue(raw)
		if _, err := loadToolZone(submission.timeZone); err != nil || submission.timeZone == "" {
			return submission, conversationInvalid
		}
	}
	if raw, exists := input["retryOf"]; exists {
		submission.retryOf = strings.ToLower(textValue(raw))
		if !uuidPattern.MatchString(submission.retryOf) {
			return submission, conversationInvalid
		}
	}
	if raw, exists := input["thinkingMode"]; exists {
		submission.thinkingMode = textValue(raw)
		if !oneOf(submission.thinkingMode, "default", "enabled", "disabled") {
			return submission, conversationInvalid
		}
	}
	if raw, exists := input["thinkingEffort"]; exists {
		submission.thinkingEffort = textValue(raw)
		if !validThinkingEffort(submission.thinkingEffort) {
			return submission, conversationInvalid
		}
	}
	if raw, exists := input["webEnabled"]; exists {
		if _, ok := raw.(bool); !ok {
			return submission, conversationInvalid
		}
	}
	if raw, exists := input["attachmentIds"]; exists {
		items, ok := raw.([]any)
		if !ok {
			return submission, conversationInvalid
		}
		seen := make(map[string]bool, len(items))
		for _, item := range items {
			id := strings.ToLower(textValue(item))
			if !uuidPattern.MatchString(id) || seen[id] {
				return submission, conversationInvalid
			}
			seen[id] = true
			submission.attachments = append(submission.attachments, id)
		}
	}
	if raw, exists := input["followUpFromMessageId"]; exists {
		submission.followUpFrom = strings.ToLower(textValue(raw))
		if !uuidPattern.MatchString(submission.followUpFrom) || content == "" || len(submission.attachments) > 0 ||
			submission.retryOf != "" || submission.skillID != "" || submission.export != nil ||
			input["transformConfirm"] != nil || input["clarificationReply"] != nil {
			return submission, conversationInvalid
		}
	}
	if raw, exists := input["transformConfirm"]; exists {
		if submission.retryOf != "" || submission.skillID != "" || submission.export != nil || len(submission.attachments) > 0 {
			return submission, invalidTransformConfirm
		}
		if _, hasClarify := input["clarificationReply"]; hasClarify {
			return submission, invalidTransformConfirm
		}
		submission.transformConfirm, err = parseTransformConfirm(raw, content)
		if err != nil {
			return submission, err
		}
	} else if raw, exists := input["clarificationReply"]; exists {
		if submission.retryOf != "" || submission.skillID != "" || submission.export != nil {
			return submission, invalidClarification
		}
		submission.clarificationReply, err = parseClarificationReply(raw, content)
		if err != nil {
			return submission, err
		}
	} else if content == "" && (submission.mcpSelection == nil || submission.mcpSelection.Reply == nil) {
		return submission, conversationInvalid
	}
	if submission.mcpSelection != nil && (submission.clarificationReply != nil || submission.transformConfirm != nil || submission.mcpSelection.Reply != nil && (content != "" || len(submission.attachments) > 0 || submission.retryOf != "" || submission.export != nil || submission.skillID != "" || submission.followUpFrom != "")) {
		return submission, mcpInvalid
	}
	if raw, supplied := input["localWorkspace"]; supplied {
		value, ok := raw.(map[string]any)
		instructions, valid := value["instructions"].(string)
		files, hasFiles := value["files"].(bool)
		commands, hasCommands := value["commands"].(bool)
		project, hasProject := value["projectCommands"]
		projectCommands, validProject := project.(bool)
		date, hasDate := value["dateCommand"]
		dateCommand, validDate := date.(bool)
		rawBound, hasBound := value["bound"]
		boundValue, validBound := rawBound.(bool)
		rawBrowser, hasBrowser := value["browserRead"]
		browserRead, validBrowser := rawBrowser.(bool)
		rawBrowserPage, hasBrowserPage := value["browserPage"]
		var browserPage *localBrowserPage
		validBrowserPage := true
		if hasBrowserPage {
			browserPage, validBrowserPage = parseLocalBrowserPage(rawBrowserPage)
		}
		rawBash, hasBash := value["bashReadonly"]
		bashReadonly, validBash := rawBash.(bool)
		rawParallel, hasParallel := value["parallelRead"]
		parallelRead, validParallel := rawParallel.(bool)
		if localDevice(r.Context()) == "" || !ok || !allowedFields(value, "instructions", "files", "commands", "projectCommands", "dateCommand", "bound", "browserRead", "browserPage", "bashReadonly", "parallelRead") ||
			hasBrowser && (!validBrowser || !browserRead) ||
			hasBrowserPage && !validBrowserPage ||
			hasProject && (!validProject || projectCommands && !commands) ||
			hasDate && (!validDate || dateCommand && !commands) ||
			hasBash && (!validBash || bashReadonly && !commands) ||
			hasParallel && (!validParallel || parallelRead && !files && !commands) ||
			hasBound && (!validBound || commands && !boundValue) ||
			!valid || !hasFiles || !hasCommands || !validTextOrEmptyLocal(instructions) {
			return submission, conversationInvalid
		}
		var bound *bool
		if hasBound {
			bound = &boundValue
		}
		submission.localWorkspace = &localWorkspace{
			Instructions: instructions, Files: files, Commands: commands, ProjectCommands: projectCommands, DateCommand: dateCommand,
			BrowserRead: browserRead, BrowserPage: browserPage, BashReadonly: bashReadonly, ParallelRead: parallelRead, Bound: bound,
		}
	}
	if (localDevice(r.Context()) != "") != (submission.localWorkspace != nil) ||
		submission.localWorkspace != nil && (submission.projectID != "" || submission.export != nil || len(submission.attachments) > localMaxImageAttachments) {
		return submission, conversationInvalid
	}
	return submission, nil
}

type firstTurnResult struct {
	ID string `json:"id"`
	turnIDs
}

func findFirstTurn(ctx context.Context, db database, accountID string, submission turnSubmission) (*firstTurnResult, error) {
	var id, initialProject string
	err := db.QueryRow(ctx, "SELECT id,COALESCE(initial_project_id::text,'') FROM conversations WHERE account_id=$1 AND first_turn_key=$2 AND local_device_id IS NOT DISTINCT FROM NULLIF($3,'')::uuid",
		accountID, submission.key, localDevice(ctx)).Scan(&id, &initialProject)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if submission.projectID != initialProject {
		return nil, problem(409, "IDEMPOTENCY_CONFLICT", "本次发送的目标项目已变化。")
	}
	ids, err := checkSubmission(ctx, db, conversation{ID: id}, submission)
	if err != nil {
		return nil, err
	}
	if ids == nil {
		return nil, fmt.Errorf("first turn missing for conversation %s", id)
	}
	return &firstTurnResult{id, *ids}, nil
}

func firstTurnTitle(content string) string {
	line, _, _ := strings.Cut(trim(content), "\n")
	title := []rune(trim(line))
	if len(title) > 48 {
		return string(title[:48]) + "…"
	}
	return string(title)
}

func (s *Service) createConversation(r *request) error {
	submission, err := readTurnSubmission(r)
	if err != nil {
		return err
	}
	if submission.mcpSelection != nil && submission.mcpSelection.Reply != nil || submission.followUpFrom != "" || submission.retryOf != "" || submission.clarificationReply != nil || submission.transformConfirm != nil || submission.export != nil && submission.export.SourceMessageID != "" {
		return conversationInvalid
	}
	ctx, accountID := r.Context(), r.account.ID
	existing, err := findFirstTurn(ctx, s.db, accountID, submission)
	if err != nil {
		return err
	}
	if existing != nil {
		return r.json(202, existing)
	}
	// The runtime can call this API while resolving the published model configuration.
	version, prepareErr := s.prepareTurn(ctx, r.id, submission)
	result, err := transaction(ctx, s.db, pgx.TxOptions{}, func(tx pgx.Tx) (*firstTurnResult, error) {
		if submission.projectID != "" {
			existing, err := findFirstTurn(ctx, tx, accountID, submission)
			if err != nil || existing != nil {
				return existing, err
			}
			if err := activeCloudProject(ctx, tx, accountID, submission.projectID); err != nil {
				return nil, err
			}
		}
		conversation, err := scanConversation(tx.QueryRow(ctx, `INSERT INTO conversations (id,account_id,title,first_turn_key,title_pending,project_id,initial_project_id,local_device_id)
			VALUES ($1,$2,$3,$4,true,NULLIF($5,'')::uuid,NULLIF($5,'')::uuid,NULLIF($6,'')::uuid) ON CONFLICT (account_id,first_turn_key) DO NOTHING RETURNING `+conversationColumns,
			uuid.NewString(), accountID, firstTurnTitle(submission.content), submission.key, submission.projectID, localDevice(ctx)))
		if errors.Is(err, pgx.ErrNoRows) {
			existing, lookupErr := findFirstTurn(ctx, tx, accountID, submission)
			if existing == nil && lookupErr == nil {
				return nil, problem(409, "IDEMPOTENCY_CONFLICT", "提交标识已被使用。")
			}
			return existing, lookupErr
		}
		if err != nil {
			return nil, err
		}
		if prepareErr != nil {
			return nil, prepareErr
		}
		if err := appendEvent(ctx, tx, accountID, "conversation.created", object{"conversation": conversation}); err != nil {
			return nil, err
		}
		ids, err := queueTurn(ctx, tx, accountID, conversation.ID, r.id, submission, version)
		return &firstTurnResult{conversation.ID, ids}, err
	})
	if err != nil {
		return err
	}
	return r.json(202, result)
}

func (s *Service) enqueueTurn(r *request) error {
	ctx, id := r.Context(), strings.ToLower(r.param("id"))
	if r.ContentLength > runtimeBodyLimit {
		return llmTooLarge
	}
	if !uuidPattern.MatchString(id) {
		return conversationMissing
	}
	submission, err := readTurnSubmission(r)
	if err != nil {
		return err
	}
	if submission.projectID != "" {
		return conversationInvalid
	}
	accountID := r.account.ID
	if submission.retryOf != "" {
		err := s.db.QueryRow(ctx, `SELECT t.transform_confirm FROM conversation_turns t
			JOIN conversations c ON c.id=t.conversation_id
			WHERE t.id=$1 AND c.id=$2 AND c.account_id=$3 AND t.status='failed'`,
			submission.retryOf, id, accountID).Scan(&submission.transformConfirm)
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return err
		}
	}
	check := func(tx pgx.Tx, lock bool) (*turnIDs, error) {
		c, err := ownedConversation(ctx, tx, accountID, id, lock)
		if err != nil {
			return nil, err
		}
		if c.Archived && (submission.clarificationReply != nil || submission.transformConfirm != nil || submission.mcpSelection != nil && submission.mcpSelection.Reply != nil) {
			return nil, conversationMissing
		}
		var internal bool
		if err := tx.QueryRow(ctx, "SELECT scheduled_execution FROM conversations WHERE id=$1", id).Scan(&internal); err != nil {
			return nil, err
		}
		if internal {
			return nil, conversationMissing
		}
		existing, err := checkSubmission(ctx, tx, c, submission)
		if err == nil && existing == nil && lock && c.ProjectID != "" {
			err = activeCloudProject(ctx, tx, accountID, c.ProjectID)
		}
		return existing, err
	}
	ids, err := transaction(ctx, s.db, snapshot, func(tx pgx.Tx) (*turnIDs, error) { return check(tx, false) })
	if err != nil {
		return err
	}
	if ids != nil {
		return r.json(202, ids)
	}
	// Runtime may fetch the pinned version from this API before responding.
	var version turnConfig
	var prepareErr error
	if submission.transformConfirm == nil {
		version, prepareErr = s.prepareTurn(ctx, r.id, submission)
	}
	ids, err = transaction(ctx, s.db, pgx.TxOptions{}, func(tx pgx.Tx) (*turnIDs, error) {
		existing, err := check(tx, true)
		if err != nil || existing != nil {
			return existing, err
		}
		if prepareErr != nil {
			return nil, prepareErr
		}
		queued, err := queueTurn(ctx, tx, accountID, id, r.id, submission, version)
		return &queued, err
	})
	if err != nil {
		return err
	}
	return r.json(202, ids)
}

func (s *Service) cancelTurn(r *request) error {
	conversationID, turnID := r.param("id"), r.param("turnID")
	if !uuidPattern.MatchString(conversationID) || !uuidPattern.MatchString(turnID) {
		return conversationMissing
	}
	if err := cancelConversationTurn(r.Context(), s.db, r.account.ID, conversationID, turnID); err != nil {
		return err
	}
	r.WriteHeader(204)
	return nil
}

func cancelConversationTurn(ctx context.Context, db *pgxpool.Pool, accountID, conversationID, turnID string) error {
	_, err := transaction(ctx, db, pgx.TxOptions{}, func(tx pgx.Tx) (struct{}, error) {
		var empty struct{}
		t := turn{turnIDs: turnIDs{TurnID: turnID}, accountID: accountID, conversationID: conversationID}
		var status string
		err := tx.QueryRow(ctx, `SELECT t.assistant_message_id,t.status,t.agent_deadline_at FROM conversation_turns t
			JOIN conversations c ON c.id=t.conversation_id
			WHERE c.account_id=$1 AND c.id=$2 AND t.id=$3 AND t.dispatch_kind='interactive' AND c.local_device_id IS NOT DISTINCT FROM NULLIF($4,'')::uuid FOR UPDATE OF t`,
			accountID, conversationID, turnID, localDevice(ctx)).Scan(&t.AssistantID, &status, &t.agentDeadline)
		if errors.Is(err, pgx.ErrNoRows) {
			return empty, conversationMissing
		}
		if err != nil || status != "queued" && status != "generating" {
			return empty, err
		}
		return empty, finishLocked(ctx, tx, &t, turnCancelled)
	})
	return err
}

func queueTurn(ctx context.Context, tx pgx.Tx, accountID, id, requestID string, submission turnSubmission, config turnConfig) (turnIDs, error) {
	if submission.retryOf != "" {
		if err := validateTurnRetry(ctx, tx, id, submission); err != nil {
			return turnIDs{}, err
		}
	}
	if submission.clarificationReply != nil {
		if err := validateClarificationSubmission(ctx, tx, id, &submission); err != nil {
			return turnIDs{}, err
		}
	}
	if submission.transformConfirm != nil {
		if err := validateTransformConfirm(ctx, tx, id, accountID, &submission); err != nil {
			return turnIDs{}, err
		}
		pinned, err := transformTurnConfig(ctx, tx, submission.transformConfirm.DraftID)
		if err != nil {
			return turnIDs{}, err
		}
		config = pinned
	}
	if err := prepareMCPReply(ctx, tx, accountID, id, &submission); err != nil {
		return turnIDs{}, err
	}
	mcpRevisions, err := snapshotMCP(ctx, tx, accountID, id, submission)
	if err != nil {
		return turnIDs{}, err
	}
	preferences, err := readProfilePreferences(ctx, tx, accountID)
	if err != nil {
		return turnIDs{}, err
	}
	personalization, err := preferences.forChat()
	if err != nil {
		return turnIDs{}, err
	}
	data, _ := marshalJSON(chatInput{contextInput: contextInput{submission.model, config.modelVersion, config.promptVersion}, Preferences: personalization, Messages: []message{{"user", submission.content}}, ThinkingMode: submission.thinkingMode, ThinkingEffort: submission.thinkingEffort})
	if len(data) > runtimeBodyLimit {
		return turnIDs{}, conversationTooLarge
	}
	kind := submission.dispatchKind
	if kind == "" {
		kind = "interactive"
	}
	var catalog []pinnedSkill
	var namedSkill *string
	if kind == "interactive" {
		if submission.retryOf == "" {
			var named string
			catalogSubmission := submission
			if submission.resumeSkillID != "" {
				catalogSubmission.skillID = submission.resumeSkillID
			}
			catalog, named, err = queuedSkillCatalog(ctx, tx, accountID, catalogSubmission)
			if err == nil && submission.resumeSkillID != "" {
				named = submission.resumeSkillID
			}
			if named != "" {
				namedSkill = &named
			}
		} else {
			var prior *string
			err = tx.QueryRow(ctx, `SELECT skill_catalog, COALESCE(skill->>'id', NULLIF(requested_skill_id,''), named_skill_id)
				FROM conversation_turns WHERE id=$1 AND conversation_id=$2`, submission.retryOf, id).Scan(&catalog, &prior)
			if err == nil && prior != nil {
				err = checkAvailableSkill(ctx, tx, accountID, *prior)
				namedSkill = prior
			}
		}
		if err != nil {
			return turnIDs{}, err
		}
	}
	plan := submission.export
	if submission.resumeExport != nil {
		plan = submission.resumeExport
	}
	if submission.retryOf != "" {
		if plan != nil {
			return turnIDs{}, conversationInvalid
		}
		if err := tx.QueryRow(ctx, "SELECT export_plan FROM conversation_turns WHERE id=$1 AND conversation_id=$2", submission.retryOf, id).Scan(&plan); err != nil {
			return turnIDs{}, err
		}
	}
	if plan != nil {
		if err := admitExport(ctx, tx, plan.Format); err != nil {
			return turnIDs{}, err
		}
		if plan.Table != nil && plan.TableFileID == "" {
			files := submission.attachments
			if submission.resumeExport != nil {
				files = submission.resumeAttachmentIDs
			}
			if plan.Table.Attachment > len(files) {
				return turnIDs{}, exportSourceUnavailable
			}
			resolved := *plan
			resolved.TableFileID = files[plan.Table.Attachment-1]
			plan = &resolved
		}
		if plan.SourceMessageID != "" {
			if _, err := readExportSource(ctx, tx, id, accountID, plan.SourceMessageID, ""); err != nil {
				return turnIDs{}, err
			}
		}
	}
	ids := turnIDs{uuid.NewString(), uuid.NewString(), uuid.NewString()}
	if _, err := tx.Exec(ctx, `INSERT INTO conversation_turns
		(id,conversation_id,idempotency_key,user_message_id,assistant_message_id,model_id,config_version_id,request_id,prompt_version,status,attachment_ids,thinking_mode,thinking_effort,retry_of,profile_preferences,time_zone,dispatch_kind,requested_skill_id,skill_catalog,named_skill_id,requested_export,export_plan,clarification_reply,transform_confirm,follow_up_from_message_id,local_workspace)
		VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NULLIF($9,''),'queued',COALESCE($10::text[]::uuid[],'{}'),$11,$12,NULLIF($13,'')::uuid,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,NULLIF($24,'')::uuid,$25)`, ids.TurnID, id, submission.key, ids.UserID, ids.AssistantID,
		submission.model, config.modelVersion, requestID, config.promptVersion, submission.attachments, submission.thinkingMode, submission.thinkingEffort, submission.retryOf, personalization, submission.timeZone, kind, submission.skillID, catalog, namedSkill, submission.export, plan, submission.clarificationReply, submission.transformConfirm, submission.followUpFrom, submission.localWorkspace); err != nil {
		return turnIDs{}, err
	}
	if submission.mcpSelection != nil || mcpRevisions != nil {
		if _, err := tx.Exec(ctx, "UPDATE conversation_turns SET mcp_selection=$2,mcp_snapshot=$3 WHERE id=$1", ids.TurnID, submission.mcpSelection, mcpRevisions); err != nil {
			return turnIDs{}, err
		}
	}
	if kind == "interactive" {
		if err := updateMCPConfirmation(ctx, tx, id, ids.TurnID, submission.mcpSelection); err != nil {
			return turnIDs{}, err
		}
	}
	if submission.billingQuoteVersion != "" {
		if _, err := tx.Exec(ctx, "UPDATE conversation_turns SET billing_quote_version=$2 WHERE id=$1", ids.TurnID, submission.billingQuoteVersion); err != nil {
			return turnIDs{}, err
		}
	}
	channel, source := "web", ids.TurnID
	if kind == "scheduled" {
		channel, source = "scheduled", submission.scheduledRunID
	}
	phase, err := newBillingPhase(ctx, tx, accountID, true)
	if err != nil {
		return turnIDs{}, err
	}
	if channel == "web" && submission.transformConfirm == nil && phase == "live" && config.modelVersion != nil {
		price, _, _, err := billingModelPrice(ctx, tx, config.modelVersion, submission.model)
		if err != nil {
			return turnIDs{}, err
		}
		if price != nil && *config.modelVersion != submission.billingQuoteVersion {
			return turnIDs{}, &billingPriceChanged{publishedBillingQuote{*config.modelVersion, *price}}
		}
	}
	if err := registerMeteredRequest(ctx, tx, channel, source, accountID, submission.model, phase, &ids.TurnID, config.modelVersion, nil); err != nil {
		return turnIDs{}, err
	}
	if _, err := tx.Exec(ctx, `INSERT INTO conversation_messages (id,conversation_id,turn_id,role,content)
		VALUES ($1,$2,$3,'user',$4),($5,$2,$3,'assistant','')`, ids.UserID, id, ids.TurnID, submission.content, ids.AssistantID); err != nil {
		return turnIDs{}, err
	}
	if submission.retryOf == "" && (submission.mcpSelection == nil || submission.mcpSelection.Reply == nil) {
		if err := linkDraftAttachments(ctx, tx, accountID, id, ids.UserID, submission.attachments, submission.localWorkspace != nil); err != nil {
			return turnIDs{}, err
		}
	}
	at, err := touchConversation(ctx, tx, id, "")
	if err != nil {
		return turnIDs{}, err
	}
	dataEvent := object{"conversationId": id, "turnId": ids.TurnID, "userMessageId": ids.UserID,
		"assistantMessageId": ids.AssistantID, "content": submission.content, "modelId": submission.model, "updatedAt": at}
	attachments, err := queryRows(ctx, tx, `SELECT o.id,o.filename,o.content_type FROM unnest($1::text[]) WITH ORDINALITY a(id,position)
        JOIN stored_objects o ON o.id=a.id::uuid ORDER BY a.position`, func(row rowScanner) (object, error) {
		var id, name, mime string
		err := row.Scan(&id, &name, &mime)
		return object{"id": id, "name": name, "previewable": rasterImage(mime) || documentKind(name, mime) != ""}, err
	}, submission.attachments)
	if err != nil {
		return turnIDs{}, err
	}
	dataEvent["attachments"] = attachments
	if submission.clarificationReply != nil {
		dataEvent["clarificationReplyTo"] = submission.clarificationReply.TurnID
	}
	if kind == "scheduled" {
		if err := messaging.Enqueue(ctx, tx, scheduledConversationTopic, ids.TurnID); err != nil {
			return turnIDs{}, err
		}
		dataEvent["scheduledRunId"] = submission.scheduledRunID
	} else if os.Getenv("CONVERSATION_DISPATCH_MODE") == "rabbitmq" {
		if err := messaging.Enqueue(ctx, tx, interactiveTopic, ids.TurnID); err != nil {
			return turnIDs{}, err
		}
	}
	if submission.retryOf != "" {
		dataEvent["retryOf"] = submission.retryOf
	}
	return ids, appendEvent(ctx, tx, accountID, "turn.queued", dataEvent)
}

func validateTurnRetry(ctx context.Context, tx pgx.Tx, conversation string, submission turnSubmission) error {
	var content string
	err := tx.QueryRow(ctx, `SELECT u.content FROM conversation_turns t JOIN conversation_messages u ON u.id=t.user_message_id
        WHERE t.id=$1 AND t.conversation_id=$2 AND t.status='failed'`, submission.retryOf, conversation).Scan(&content)
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && content != submission.content) {
		return problem(422, "INVALID_RETRY", "请选择当前对话中失败的问题重试。")
	}
	if err != nil {
		return err
	}
	var count int
	err = tx.QueryRow(ctx, `SELECT count(*) FROM (
        SELECT f.object_id FROM conversation_files f JOIN conversation_turns t ON t.conversation_id=f.conversation_id
        WHERE t.id=$1 AND f.object_id=ANY(t.attachment_ids) AND f.object_id=ANY($2::text[]::uuid[]) AND NOT f.generated
        ORDER BY f.object_id FOR KEY SHARE OF f
    ) owned`, submission.retryOf, submission.attachments).Scan(&count)
	if err == nil && count != len(submission.attachments) {
		return problem(409, "ATTACHMENT_UNAVAILABLE", "附件无法关联，请刷新对话后重试。")
	}
	return err
}

type accountEvent struct {
	id   int64
	name string
	data json.RawMessage
}

func (s *Service) eventPage(ctx context.Context, accountID string, after int64) ([]accountEvent, error) {
	return transaction(ctx, s.db, snapshot, func(tx pgx.Tx) ([]accountEvent, error) {
		latest, retained, err := eventCursor(ctx, tx, accountID)
		if err != nil {
			return nil, err
		}
		if after < retained {
			return nil, cursorExpired
		}
		if after > latest {
			return nil, invalid("Event cursor is ahead of this account")
		}
		return queryRows(ctx, tx, `SELECT id,event_type,payload FROM conversation_account_events
			WHERE account_id=$1 AND id>$2 AND local_device_id IS NOT DISTINCT FROM NULLIF($3,'')::uuid ORDER BY id LIMIT 100`, func(row rowScanner) (accountEvent, error) {
			var e accountEvent
			err := row.Scan(&e.id, &e.name, &e.data)
			return e, err
		}, accountID, after, localDevice(ctx))
	})
}

const conversationEventPollInterval = 250 * time.Millisecond

func (s *Service) events(r *request) error {
	defer s.auth.monitorStream(r)()
	cursor := "0"
	if h, ok := r.Request.Header["Last-Event-Id"]; ok {
		cursor = strings.Join(h, ", ")
	} else if q := r.query("after"); q != nil {
		cursor = *q
	}
	after, err := strconv.ParseInt(cursor, 10, 64)
	if err != nil || len(cursor) > 19 || !digits.MatchString(cursor) {
		return conversationInvalid
	}
	ctx := r.Context()
	events, err := s.eventPage(ctx, r.account.ID, after)
	if err != nil {
		return err
	}
	controller := r.startSSE()
	if r.writeSSE(controller, ": connected\n\n") != nil || r.head {
		return nil
	}
	heartbeat := time.Now().Add(timeouts.Current().Heartbeat())
	for ctx.Err() == nil {
		for _, e := range events {
			if r.writeSSE(controller, fmt.Sprintf("id: %d\nevent: %s\ndata: %s\n\n", e.id, e.name, e.data)) != nil {
				return nil
			}
			after = e.id
		}
		if len(events) < 100 && !pause(ctx, conversationEventPollInterval) {
			return nil
		}
		if time.Now().After(heartbeat) {
			if r.writeSSE(controller, ": heartbeat\n\n") != nil {
				return nil
			}
			heartbeat = time.Now().Add(timeouts.Current().Heartbeat())
		}
		events, err = s.eventPage(ctx, r.account.ID, after)
		if err != nil {
			if ctx.Err() == nil {
				var issue *apiError
				if !errors.As(err, &issue) {
					issue = internalError
				}
				body, _ := marshalJSON(issue)
				_ = r.writeSSE(controller, fmt.Sprintf("event: error\ndata: %s\n\n", body))
			}
			return nil
		}
	}
	return nil
}

func pause(ctx context.Context, duration time.Duration) bool {
	t := time.NewTimer(duration)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-t.C:
		return true
	}
}
