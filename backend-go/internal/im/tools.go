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

const toolsNotice = "QQ 工具授权 v1。授权后，你发送的当前问题可用于意图识别。触发搜索、网页读取或附件 OCR 或语音转写时，会把当前查询、网址、图片或语音发送给相应工具服务商处理。仅使用当前消息作为工具输入。发送 /工具同意 v1 同意，发送 /工具撤销 撤销。"

func (s *Store) toolConsent(ctx context.Context, tx pgx.Tx, chatID string, actor []byte, event Event,
	saved consentRecord, command, arg string) (string, error) {
	if !saved.granted || saved.version != s.settings.NoticeVersion {
		return "请先发送 /隐私 并完成本聊天的机器人授权。", nil
	}
	if command == "/工具授权" || (command == "/工具同意" && arg != "v1") {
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
