package im

import (
	"context"
	"time"

	"github.com/jackc/pgx/v5"
)

type Step struct {
	ID         string    `json:"id"`
	Kind       string    `json:"kind"`
	Status     string    `json:"status"`
	ProviderID string    `json:"providerId,omitempty"`
	ModelID    string    `json:"modelId,omitempty"`
	ErrorCode  string    `json:"errorCode,omitempty"`
	Summary    string    `json:"summary,omitempty"`
	StartedAt  time.Time `json:"startedAt"`
	FinishedAt time.Time `json:"finishedAt"`
	DurationMs int64     `json:"durationMs"`
}

const toolsNotice = "QQ 聊天默认可使用工具。触发网页搜索、读取、OCR 或语音转写时，工具服务商会处理当前消息中的查询、网址、图片或语音。发送 /工具撤销 可关闭工具，发送 /工具同意 可恢复。"

func (s *Store) toolConsent(ctx context.Context, tx pgx.Tx, chatID string, actor []byte, event Event,
	saved consentRecord, command, arg string) (string, error) {
	if !saved.granted || saved.version != s.settings.NoticeVersion {
		return "你已停止此聊天。发送 /同意 可恢复。", nil
	}
	if command == "/工具授权" || (command == "/工具同意" && arg != "" && arg != "v1") {
		return toolsNotice, nil
	}
	if command == "/工具撤销" {
		_, err := tx.Exec(ctx, `UPDATE im_consents SET tools_granted=false,tools_event_time=GREATEST(tools_event_time,$3)
			WHERE chat_id=$1 AND sender_key=$2`, chatID, actor, event.At)
		return "已取消本聊天的工具授权。", err
	}
	tag, err := tx.Exec(ctx, `UPDATE im_consents SET tools_granted=true,tools_event_time=$3
		WHERE chat_id=$1 AND sender_key=$2 AND event_time<$3 AND (tools_event_time IS NULL OR tools_event_time<$3)`, chatID, actor, event.At)
	if err != nil || tag.RowsAffected() == 0 {
		return "", err
	}
	return "已同意在本聊天中使用工具。", nil
}
