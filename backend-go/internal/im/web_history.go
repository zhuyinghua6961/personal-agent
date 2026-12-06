package im

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
)

const webHistoryNotice = "QQ 会话网页查看授权 v1。授权后，绑定此 QQ 机器人的 personal-agent 账号可以在网页查看本聊天仍保留的消息和回复（最多保留 7 天）。群聊需要所有已授权机器人处理消息的成员同意网页查看。发送 /网页同意 v1 同意，发送 /网页撤销 可取消网页查看。群内请先 @ 机器人。"

func (s *Store) webConsent(ctx context.Context, tx pgx.Tx, chatID string, actor []byte, event Event,
	saved consentRecord, command, arg string) (string, error) {
	if !saved.granted || saved.version != s.settings.NoticeVersion {
		return "请先发送 /隐私 并完成本聊天的机器人授权。", nil
	}
	if command == "/网页授权" || (command == "/网页同意" && arg != "v1") {
		return webHistoryNotice, nil
	}
	if command == "/网页撤销" {
		_, err := tx.Exec(ctx, `UPDATE im_consents SET web_granted=false,web_event_time=GREATEST(web_event_time,$3)
			WHERE chat_id=$1 AND sender_key=$2`, chatID, actor, event.At)
		return "已取消本聊天的网页查看授权。", err
	}
	tag, err := tx.Exec(ctx, `UPDATE im_consents SET web_granted=true,web_event_time=$3
		WHERE chat_id=$1 AND sender_key=$2 AND event_time<$3 AND (web_event_time IS NULL OR web_event_time<$3)`,
		chatID, actor, event.At)
	if err != nil || tag.RowsAffected() == 0 {
		return "", err
	}
	return "已同意在网页查看本聊天的消息和回复。", nil
}

type WebMessage struct {
	Position int64      `json:"position"`
	Speaker  string     `json:"speaker"`
	Text     string     `json:"text"`
	At       *time.Time `json:"at"`
}

type WebHistory struct {
	Kind     string       `json:"kind"`
	Allowed  bool         `json:"allowed"`
	Messages []WebMessage `json:"messages"`
	Older    *int64       `json:"older"`
}

// ReadWebHistory must run inside the transaction that verifies the binding owner.
func (s *Store) ReadWebHistory(ctx context.Context, tx pgx.Tx, chatID string, before *int64) (WebHistory, error) {
	return s.readWebMessages(ctx, tx, chatID, before, nil)
}

func (s *Store) ReadWebTurn(ctx context.Context, tx pgx.Tx, chatID, jobID string) (WebHistory, error) {
	return s.readWebMessages(ctx, tx, chatID, nil, &jobID)
}

func (s *Store) readWebMessages(ctx context.Context, tx pgx.Tx, chatID string, before *int64, jobID *string) (WebHistory, error) {
	result := WebHistory{Messages: []WebMessage{}}
	err := tx.QueryRow(ctx, `SELECT kind FROM im_chats WHERE id=$1 AND instance_id=$2 FOR SHARE`,
		chatID, s.settings.Instance).Scan(&result.Kind)
	if err != nil {
		return result, err
	}
	// A reply can depend on any consenting participant's content or memory.
	// Require the whole conversation to grant web viewing before decrypting.
	err = tx.QueryRow(ctx, `SELECT COALESCE(bool_and(web_granted),false) FROM im_consents
		WHERE chat_id=$1 AND granted`, chatID).Scan(&result.Allowed)
	if err != nil || !result.Allowed {
		return result, err
	}
	const pageSize = 50
	rows, err := tx.Query(ctx, `SELECT id,side,body,position,shown_at FROM (
		SELECT j.id,'request' AS side,j.request AS body,j.trigger_position AS position,
		       j.deadline - interval '59 minutes' AS shown_at
		FROM im_jobs j JOIN im_events e ON e.chat_id=j.chat_id AND e.position=j.trigger_position
		WHERE j.chat_id=$1 AND j.kind='chat' AND e.expires_at>clock_timestamp()
			AND ($2::bigint IS NULL OR j.trigger_position<$2) AND ($4::uuid IS NULL OR j.id=$4)
		UNION ALL
		SELECT j.id,'response',j.response,j.visible_position,j.delivered_at
		FROM im_jobs j JOIN im_events e ON e.chat_id=j.chat_id AND e.position=j.trigger_position
		WHERE j.chat_id=$1 AND j.kind='chat' AND j.state='sent'
			AND j.visible_position IS NOT NULL AND e.expires_at>clock_timestamp()
			AND ($2::bigint IS NULL OR j.visible_position<$2) AND ($4::uuid IS NULL OR j.id=$4)
	) timeline ORDER BY position DESC LIMIT $3`, chatID, before, pageSize+1, jobID)
	if err != nil {
		return result, err
	}
	defer rows.Close()
	for rows.Next() {
		var id, side string
		var timestamp *time.Time
		var ciphertext []byte
		var message WebMessage
		if err := rows.Scan(&id, &side, &ciphertext, &message.Position, &timestamp); err != nil {
			return result, err
		}
		if len(result.Messages) == pageSize {
			cursor := result.Messages[pageSize-1].Position
			result.Older = &cursor
			break
		}
		scope := chatID + ":" + id + ":" + side
		switch side {
		case "request":
			var event Event
			if err := s.open(scope, ciphertext, &event); err != nil {
				return result, err
			}
			message.Text, message.At, message.Speaker = eventDisplay(event), &event.At, s.speaker(chatID, event)
		case "response":
			if err := s.open(scope, ciphertext, &message.Text); err != nil {
				return result, err
			}
			message.Speaker = "QQ 机器人"
			message.At = timestamp
		default:
			return result, errors.New("unexpected QQ history direction")
		}
		result.Messages = append(result.Messages, message)
	}
	return result, rows.Err()
}
