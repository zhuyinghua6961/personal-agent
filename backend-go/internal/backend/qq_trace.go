package backend

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"

	"personal-agent/backend-go/internal/im"
)

const qqTraceStatusSQL = `CASE j.state
	WHEN 'sent' THEN 'completed'
	WHEN 'failed' THEN 'failed'
	WHEN 'unknown' THEN 'failed'
	WHEN 'ready' THEN 'generating'
	WHEN 'sending' THEN 'generating'
	ELSE 'queued' END`

func (s *Service) getQQTurnTrace(ctx context.Context, tx pgx.Tx, r *request, id string) (object, error) {
	var chat, owner, state, status string
	var queued time.Time
	var sentAt *time.Time
	var after, visible *int64
	var number int
	var execution []byte
	err := tx.QueryRow(ctx, `SELECT j.chat_id,i.owner_account_id,j.state,`+qqTraceStatusSQL+`,
		j.deadline-interval '59 minutes',j.delivered_at,j.trigger_position,j.visible_position,
		(SELECT count(*) FROM im_jobs older WHERE older.chat_id=j.chat_id
			AND older.kind='chat' AND older.trigger_position<=j.trigger_position),j.execution
		FROM im_jobs j JOIN im_chats c ON c.id=j.chat_id JOIN im_instances i ON i.id=c.instance_id
		WHERE j.id=$1 AND j.kind='chat' AND i.owner_account_id IS NOT NULL`, id).
		Scan(&chat, &owner, &state, &status, &queued, &sentAt, &after, &visible, &number, &execution)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, conversationMissing
	}
	if err != nil {
		return nil, err
	}
	var steps []im.Step
	if len(execution) > 0 {
		if err := json.Unmarshal(execution, &steps); err != nil {
			return nil, err
		}
	}
	calls, err := queryRows(ctx, tx, `SELECT id,purpose,provider,model_id,status,started_at,duration_ms,
		input_tokens,output_tokens,cache_hit_tokens,cache_miss_tokens,cache_write_tokens,first_token_ms
		FROM model_calls WHERE im_job_id=$1 ORDER BY started_at,id`, func(row rowScanner) (im.Step, error) {
		var call im.Step
		var usage [6]*int
		err := row.Scan(&call.ID, &call.Kind, &call.ProviderID, &call.ModelID, &call.Status,
			&call.StartedAt, &call.DurationMs, &usage[0], &usage[1], &usage[2], &usage[3], &usage[4], &usage[5])
		call.FinishedAt = call.StartedAt.Add(time.Duration(call.DurationMs) * time.Millisecond)
		names := []string{"输入 Token", "输出 Token", "缓存命中 Token", "缓存未命中 Token", "缓存写入 Token", "首字毫秒"}
		for index, value := range usage {
			if value != nil {
				call.Summary += fmt.Sprintf("%s %d\n", names[index], *value)
			}
		}
		return call, err
	}, id)
	if err != nil {
		return nil, err
	}
	steps = append(steps, calls...)
	var failure string
	switch state {
	case "failed":
		failure = "QQ_DELIVERY_FAILED_OR_EXPIRED"
	case "unknown":
		failure = "QQ_DELIVERY_UNKNOWN"
	}
	if sentAt != nil {
		steps = append(steps, im.Step{ID: "delivery", Kind: "delivery", Status: "completed", ProviderID: "qq",
			Summary: "QQ 已确认送达", StartedAt: *sentAt, FinishedAt: *sentAt})
	} else if failure != "" {
		steps = append(steps, im.Step{ID: "delivery", Kind: "delivery", Status: "failed", ProviderID: "qq", ErrorCode: failure,
			StartedAt: queued, FinishedAt: queued})
	}
	if steps == nil {
		steps = []im.Step{}
	}
	var query, answer string
	// The same content entitlement applies in the admin and user-facing surfaces.
	if s.qq != nil && r.account.ID == owner {
		store, err := s.ownedQQStore(ctx, tx, owner, chat)
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return nil, err
		}
		var history im.WebHistory
		if store != nil {
			history, err = store.ReadWebTurn(ctx, tx, chat, id)
			if err != nil && !errors.Is(err, pgx.ErrNoRows) {
				return nil, err
			}
		}
		for _, msg := range history.Messages {
			if after != nil && msg.Position == *after {
				query = msg.Text
			}
			if visible != nil && msg.Position == *visible {
				answer = msg.Text
			}
		}
	}
	at := queued.UTC().Format(time.RFC3339Nano)
	item := object{"id": id, "conversationId": chat, "accountId": owner, "channel": "qq",
		"status": status, "deliveryStatus": state, "failureCode": failure, "queuedAt": at, "number": number,
		"query": query, "answer": answer, "cursor": encodeCursor([]any{at, id}), "steps": steps}
	return item, audit(ctx, tx, r.account.ID, r.id, "conversation_trace.read", id, "success", nil, nil)
}
