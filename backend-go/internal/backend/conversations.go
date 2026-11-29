package backend

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

var (
	conversationMissing  = problem(404, "CONVERSATION_NOT_FOUND", "Conversation not found")
	conversationInvalid  = invalid("Invalid request")
	conversationTooLarge = problem(413, "PAYLOAD_TOO_LARGE", "Request body is too large")
	cursorExpired        = problem(410, "CURSOR_EXPIRED", "Event cursor has expired")
)

type conversation struct {
	ID        string `json:"id"`
	Title     string `json:"title"`
	UpdatedAt string `json:"updatedAt"`
	Pinned    bool   `json:"pinned"`
	Archived  bool   `json:"archived"`
}

const conversationColumns = "id,title,updated_at,pinned,archived"

type turnIDs struct {
	TurnID      string `json:"turnId"`
	UserID      string `json:"userMessageId"`
	AssistantID string `json:"assistantMessageId"`
}

type turn struct {
	turnIDs
	conversationID, accountID, modelID, requestID string
	version                                       *string
	promptVersion                                 string
	webEnabled                                    bool
}

func (t turn) event() object {
	return object{"conversationId": t.conversationID, "turnId": t.TurnID, "assistantMessageId": t.AssistantID}
}

func scanConversation(row rowScanner) (conversation, error) {
	var c conversation
	var at time.Time
	err := row.Scan(&c.ID, &c.Title, &at, &c.Pinned, &c.Archived)
	c.UpdatedAt = isoTime(at)
	return c, err
}

func ownedConversation(ctx context.Context, db database, accountID, id string, lock bool) (conversation, error) {
	sql := "SELECT " + conversationColumns + " FROM conversations WHERE id=$1 AND account_id=$2"
	if lock {
		sql += " FOR UPDATE"
	}
	c, err := scanConversation(db.QueryRow(ctx, sql, id, accountID))
	if errors.Is(err, pgx.ErrNoRows) {
		err = conversationMissing
	}
	return c, err
}

func touchConversation(ctx context.Context, db database, id string) (string, error) {
	var at time.Time
	err := db.QueryRow(ctx, "UPDATE conversations SET updated_at=clock_timestamp() WHERE id=$1 RETURNING updated_at", id).Scan(&at)
	return isoTime(at), err
}

func appendEvent(ctx context.Context, tx pgx.Tx, accountID, event string, data object) error {
	var latest, retained int64
	err := tx.QueryRow(ctx, `INSERT INTO conversation_event_cursors (account_id,last_event_id,retained_through)
		VALUES ($1,1,0) ON CONFLICT (account_id) DO UPDATE SET
		last_event_id=conversation_event_cursors.last_event_id+1,
		retained_through=GREATEST(conversation_event_cursors.retained_through,conversation_event_cursors.last_event_id+1-10000)
		RETURNING last_event_id,retained_through`, accountID).Scan(&latest, &retained)
	if err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, "INSERT INTO conversation_account_events (account_id,id,event_type,payload) VALUES ($1,$2,$3,$4)", accountID, latest, event, data); err != nil {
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
	handle("POST", "/v1/conversations/{id}/title-suggestion", s.suggestTitle)
	handle("POST", "/v1/conversations", s.createConversation)
	handle("GET", "/v1/conversations", s.listConversations)
	handle("GET", "/v1/conversations/{id}", s.conversationDetail)
	handle("PATCH", "/v1/conversations/{id}", s.updateConversation)
	handle("POST", "/v1/conversations/{id}/turns", s.enqueueTurn)
	handle("GET", "/v1/events", s.events)
}

func (s *Service) listConversations(r *request) error {
	ctx := r.Context()
	out, err := transaction(ctx, s.db, snapshot, func(tx pgx.Tx) (object, error) {
		items, err := queryRows(ctx, tx, "SELECT "+conversationColumns+" FROM conversations WHERE account_id=$1 ORDER BY updated_at DESC,id",
			scanConversation, r.account.ID)
		if err != nil {
			return nil, err
		}
		latest, _, err := eventCursor(ctx, tx, r.account.ID)
		return object{"conversations": items, "lastEventId": strconv.FormatInt(latest, 10)}, err
	})
	if err != nil {
		return err
	}
	return r.json(200, out)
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
	out, err := transaction(ctx, s.db, snapshot, func(tx pgx.Tx) (object, error) {
		c, err := ownedConversation(ctx, tx, r.account.ID, id, false)
		if err != nil {
			return nil, err
		}
		messages, err := queryRows(ctx, tx, `SELECT m.id,m.turn_id,m.role,m.content,t.model_id,t.status,t.failure_code,t.failure_message,m.web
			FROM conversation_messages m JOIN conversation_turns t ON t.id=m.turn_id
			WHERE m.conversation_id=$1 ORDER BY m.position`, func(row rowScanner) (object, error) {
			var id, turnID, role, content, model, status string
			var code, failure *string
			var web json.RawMessage
			err := row.Scan(&id, &turnID, &role, &content, &model, &status, &code, &failure, &web)
			out := object{"id": id, "turnId": turnID, "role": role, "content": content}
			if role == "assistant" {
				out["modelId"], out["status"] = model, status
				if len(web) != 0 {
					out["web"] = web
				}
				if code != nil && failure != nil {
					out["error"] = object{"code": *code, "message": *failure}
				}
			}
			return out, err
		}, id)
		if err != nil {
			return nil, err
		}
		latest, _, err := eventCursor(ctx, tx, r.account.ID)
		return object{"conversation": c, "messages": messages, "lastEventId": strconv.FormatInt(latest, 10)}, err
	})
	if err != nil {
		return err
	}
	return r.json(200, out)
}

func checkSubmission(ctx context.Context, db database, id string, submission turnSubmission) (*turnIDs, error) {
	var ids turnIDs
	var savedModel, savedContent string
	var web bool
	var attachments []string
	err := db.QueryRow(ctx, `SELECT t.id,t.user_message_id,t.assistant_message_id,t.model_id,m.content,t.web_enabled,t.attachment_ids::text[]
		FROM conversation_turns t JOIN conversation_messages m ON m.id=t.user_message_id
		WHERE t.conversation_id=$1 AND t.idempotency_key=$2`, id, submission.key).
		Scan(&ids.TurnID, &ids.UserID, &ids.AssistantID, &savedModel, &savedContent, &web, &attachments)
	if err == nil {
		if savedModel != submission.model || savedContent != submission.content || web != submission.web || !slices.Equal(attachments, submission.attachments) {
			return nil, problem(409, "IDEMPOTENCY_CONFLICT", "Idempotency key was used with different input")
		}
		return &ids, nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return nil, err
	}
	var active bool
	err = db.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM conversation_turns
		WHERE conversation_id=$1 AND status IN ('queued','generating'))`, id).Scan(&active)
	if active {
		return nil, problem(409, "TURN_IN_PROGRESS", "A turn is already in progress")
	}
	return nil, err
}

type turnConfig struct {
	modelVersion  *string
	promptVersion string
}

func (s *Service) prepareTurn(ctx context.Context, model, requestID string, web bool) (turnConfig, error) {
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
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	models, err := s.runtime.list(ctx, requestID, version)
	if err != nil {
		return config, err
	}
	for _, item := range models {
		if item.ID == model {
			if web && !item.WebTools {
				return config, problem(422, "WEB_TOOLS_UNAVAILABLE", "当前模型未配置联网功能。")
			}
			return turnConfig{version, promptVersion}, nil
		}
	}
	return config, modelMissing
}

type turnSubmission struct {
	key, model, content string
	web                 bool
	attachments         []string
}

func readTurnSubmission(r *request) (turnSubmission, error) {
	var submission turnSubmission
	input, err := r.body(runtimeBodyLimit, true, conversationInvalid, llmTooLarge)
	if err != nil {
		return submission, err
	}
	model, content := textValue(input["modelId"]), textValue(input["content"])
	key := r.Request.Header.Get("Idempotency-Key")
	if key == "" || textLength(key) > 200 || strings.ContainsRune(key, 0) || !allowedFields(input, "content", "modelId", "webEnabled", "attachmentIds") ||
		!modelIDPattern.MatchString(model) || !validText(content, runtimeBodyLimit) || !wellFormedField(r.rawBody, "content") {
		return submission, conversationInvalid
	}
	submission = turnSubmission{key: key, model: model, content: content, attachments: []string{}}
	if raw, exists := input["webEnabled"]; exists {
		var ok bool
		if submission.web, ok = raw.(bool); !ok {
			return submission, conversationInvalid
		}
	}
	if raw, exists := input["attachmentIds"]; exists {
		items, ok := raw.([]any)
		if !ok || len(items) > 8 {
			return submission, conversationInvalid
		}
		for _, item := range items {
			id := strings.ToLower(textValue(item))
			if !uuidPattern.MatchString(id) || slices.Contains(submission.attachments, id) {
				return submission, conversationInvalid
			}
			submission.attachments = append(submission.attachments, id)
		}
	}
	return submission, nil
}

type firstTurnResult struct {
	ID string `json:"id"`
	turnIDs
}

func findFirstTurn(ctx context.Context, db database, accountID string, submission turnSubmission) (*firstTurnResult, error) {
	var id string
	err := db.QueryRow(ctx, "SELECT id FROM conversations WHERE account_id=$1 AND first_turn_key=$2",
		accountID, submission.key).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	ids, err := checkSubmission(ctx, db, id, submission)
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
	ctx, accountID := r.Context(), r.account.ID
	existing, err := findFirstTurn(ctx, s.db, accountID, submission)
	if err != nil {
		return err
	}
	if existing != nil {
		return r.json(202, existing)
	}
	// The runtime can call this API while resolving the published model configuration.
	version, prepareErr := s.prepareTurn(ctx, submission.model, r.id, submission.web)
	result, err := transaction(ctx, s.db, pgx.TxOptions{}, func(tx pgx.Tx) (*firstTurnResult, error) {
		conversation, err := scanConversation(tx.QueryRow(ctx, `INSERT INTO conversations (id,account_id,title,first_turn_key,title_pending)
			VALUES ($1,$2,$3,$4,true) ON CONFLICT (account_id,first_turn_key) DO NOTHING RETURNING `+conversationColumns,
			uuid.NewString(), accountID, firstTurnTitle(submission.content), submission.key))
		if errors.Is(err, pgx.ErrNoRows) {
			return findFirstTurn(ctx, tx, accountID, submission)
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
	accountID := r.account.ID
	check := func(tx pgx.Tx, lock bool) (*turnIDs, error) {
		if _, err := ownedConversation(ctx, tx, accountID, id, lock); err != nil {
			return nil, err
		}
		return checkSubmission(ctx, tx, id, submission)
	}
	ids, err := transaction(ctx, s.db, snapshot, func(tx pgx.Tx) (*turnIDs, error) { return check(tx, false) })
	if err != nil {
		return err
	}
	if ids != nil {
		return r.json(202, ids)
	}
	// Runtime may fetch the pinned version from this API before responding.
	version, prepareErr := s.prepareTurn(ctx, submission.model, r.id, submission.web)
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

func queueTurn(ctx context.Context, tx pgx.Tx, accountID, id, requestID string, submission turnSubmission, config turnConfig) (turnIDs, error) {
	data, _ := marshalJSON(chatInput{contextInput{submission.model, config.modelVersion, config.promptVersion}, []message{{"user", submission.content}}, submission.web})
	if len(data) > runtimeBodyLimit {
		return turnIDs{}, conversationTooLarge
	}
	ids := turnIDs{uuid.NewString(), uuid.NewString(), uuid.NewString()}
	if _, err := tx.Exec(ctx, `INSERT INTO conversation_turns
		(id,conversation_id,idempotency_key,user_message_id,assistant_message_id,model_id,config_version_id,request_id,prompt_version,status,web_enabled,attachment_ids)
		VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'queued',$10,COALESCE($11::text[]::uuid[],'{}'))`, ids.TurnID, id, submission.key, ids.UserID, ids.AssistantID,
		submission.model, config.modelVersion, requestID, config.promptVersion, submission.web, submission.attachments); err != nil {
		return turnIDs{}, err
	}
	if _, err := tx.Exec(ctx, `INSERT INTO conversation_messages (id,conversation_id,turn_id,role,content)
		VALUES ($1,$2,$3,'user',$4),($5,$2,$3,'assistant','')`, ids.UserID, id, ids.TurnID, submission.content, ids.AssistantID); err != nil {
		return turnIDs{}, err
	}
	if err := linkDraftAttachments(ctx, tx, accountID, id, ids.UserID, submission.attachments); err != nil {
		return turnIDs{}, err
	}
	at, err := touchConversation(ctx, tx, id)
	if err != nil {
		return turnIDs{}, err
	}
	dataEvent := object{"conversationId": id, "turnId": ids.TurnID, "userMessageId": ids.UserID,
		"assistantMessageId": ids.AssistantID, "content": submission.content, "modelId": submission.model, "updatedAt": at}
	return ids, appendEvent(ctx, tx, accountID, "turn.queued", dataEvent)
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
			WHERE account_id=$1 AND id>$2 ORDER BY id LIMIT 100`, func(row rowScanner) (accountEvent, error) {
			var e accountEvent
			err := row.Scan(&e.id, &e.name, &e.data)
			return e, err
		}, accountID, after)
	})
}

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
	heartbeat := time.Now().Add(15 * time.Second)
	for ctx.Err() == nil {
		for _, e := range events {
			if r.writeSSE(controller, fmt.Sprintf("id: %d\nevent: %s\ndata: %s\n\n", e.id, e.name, e.data)) != nil {
				return nil
			}
			after = e.id
		}
		if len(events) < 100 && !pause(ctx, 250*time.Millisecond) {
			return nil
		}
		if time.Now().After(heartbeat) {
			if r.writeSSE(controller, ": heartbeat\n\n") != nil {
				return nil
			}
			heartbeat = time.Now().Add(15 * time.Second)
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
