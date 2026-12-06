package im

import (
	"context"
	"errors"
	"fmt"
	"html"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"golang.org/x/text/unicode/norm"
)

const maxTopics = 64
const maxRevisions = 8

type heading struct {
	Title   string
	Aliases []string
}

type topic struct {
	id string
	heading
}

func isMemoryCommand(command string) bool {
	switch command {
	case "/记住", "/更新", "/忘记", "/记忆":
		return true
	}
	return false
}

func (s *Store) topics(ctx context.Context, tx pgx.Tx, chatID string) ([]topic, error) {
	rows, err := tx.Query(ctx, `SELECT id,heading FROM im_memory_topics
		WHERE chat_id=$1 ORDER BY id LIMIT $2`, chatID, maxTopics)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var result []topic
	for rows.Next() {
		var t topic
		var data []byte
		if err := rows.Scan(&t.id, &data); err != nil {
			return nil, err
		}
		if err := s.open(chatID+":"+t.id+":heading", data, &t.heading); err != nil {
			return nil, err
		}
		result = append(result, t)
	}
	return result, rows.Err()
}

func markdownText(value string) string {
	return strings.NewReplacer("\n", " ", "\r", " ", "[", "&#91;", "]", "&#93;",
		"*", "&#42;", "_", "&#95;", "\\", "&#92;", "`", "&#96;").Replace(html.EscapeString(value))
}

func (s *Store) memoryCommand(ctx context.Context, tx pgx.Tx, chatID string, position int64, actor []byte, event Event, command, arg string) (string, error) {
	if command == "/记忆" {
		all, err := s.topics(ctx, tx, chatID)
		if err != nil {
			return "", err
		}
		if id, err := uuid.Parse(arg); err == nil {
			for _, t := range all {
				if t.id == id.String() {
					document, err := s.topicText(ctx, tx, chatID, t, position, false)
					if err != nil {
						return "", err
					}
					return limitReply(document), nil
				}
			}
			return "本会话没有这个记忆条目。", nil
		}
		var index strings.Builder
		index.WriteString("# MEMORY.md\n")
		for _, t := range all {
			if arg != "" && !topicMatches(t.heading, normalize(arg)) {
				continue
			}
			line := fmt.Sprintf("- [%s](topics/%s.md)\n", markdownText(t.Title), t.id)
			if index.Len()+len(line) > 1250 {
				index.WriteString("可用 /记忆 <关键词> 查找其他主题。\n")
				break
			}
			index.WriteString(line)
		}
		if index.String() == "# MEMORY.md\n" {
			return "没有匹配的持久记忆。", nil
		}
		return index.String(), nil
	}
	if event.Kind == "group" && event.Role != "owner" && event.Role != "admin" {
		return "仅群主或管理员可以修改群记忆。", nil
	}
	if command == "/忘记" {
		id, err := uuid.Parse(arg)
		if err != nil {
			return "用法 /忘记 <条目ID>。", nil
		}
		tag, err := tx.Exec(ctx, "DELETE FROM im_memory_topics WHERE chat_id=$1 AND id=$2", chatID, id)
		if err != nil {
			return "", err
		}
		if tag.RowsAffected() == 0 {
			return "本会话没有这个记忆条目。", nil
		}
		_, err = tx.Exec(ctx, "DELETE FROM im_jobs WHERE chat_id=$1 AND kind IN ('chat','memory')", chatID)
		return "已删除该条目的所有版本，并清空本会话的短时记忆。", err
	}
	target, body, ok := strings.Cut(arg, "|")
	target, body = strings.TrimSpace(target), strings.TrimSpace(body)
	if !ok || body == "" || len(body) > 900 {
		return "用法 /记住 <主题 / 别名> | <内容>，更新用 /更新 <条目ID> | <内容>。", nil
	}
	var id uuid.UUID
	if command == "/记住" {
		all, err := s.topics(ctx, tx, chatID)
		if err != nil {
			return "", err
		}
		if len(all) >= maxTopics {
			return "本会话记忆已满。可以用 /忘记 清理旧条目。", nil
		}
		parts := strings.FieldsFunc(target, func(r rune) bool { return r == '/' || r == '、' })
		if len(parts) < 1 || len(parts) > 8 || len(target) > 150 {
			return "请输入主题，可用 / 分隔别名。", nil
		}
		for i, part := range parts {
			parts[i] = strings.TrimSpace(part)
			if parts[i] == "" || len(parts[i]) > 90 {
				return "请输入较短的主题和别名。", nil
			}
		}
		for _, t := range all {
			if normalize(t.Title) == normalize(parts[0]) {
				return "已有同名主题。请用 /更新 " + t.id + " | <内容>。", nil
			}
		}
		id = uuid.New()
		data, err := s.seal(chatID+":"+id.String()+":heading", heading{parts[0], parts[1:]})
		if err != nil {
			return "", err
		}
		if _, err := tx.Exec(ctx, `INSERT INTO im_memory_topics(chat_id,id,author_key,heading)
			VALUES ($1,$2,$3,$4)`, chatID, id, actor, data); err != nil {
			return "", err
		}
	} else {
		var err error
		id, err = uuid.Parse(target)
		if err != nil {
			return "请使用 /记忆 查到的条目 ID。", nil
		}
		var exists bool
		if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM im_memory_topics
			WHERE chat_id=$1 AND id=$2)`, chatID, id).Scan(&exists); err != nil {
			return "", err
		}
		if !exists {
			return "本会话没有这个记忆条目。", nil
		}
	}
	note := fmt.Sprintf("## %s\n\n- 确认时间：%s\n- 来源：消息 %d\n\n> %s",
		id, event.At.UTC().Format("2006-01-02T15:04:05Z"), position, markdownText(body))
	data, err := s.seal(revisionScope(chatID, id.String(), position), note)
	if err != nil {
		return "", err
	}
	_, err = tx.Exec(ctx, `INSERT INTO im_memory_revisions(chat_id,topic_id,source_position,author_key,markdown)
		VALUES ($1,$2,$3,$4,$5)`, chatID, id, position, actor, data)
	if err != nil {
		return "", err
	}
	_, err = tx.Exec(ctx, `DELETE FROM im_memory_revisions
		WHERE chat_id=$1 AND topic_id=$2 AND source_position IN (
			SELECT source_position FROM im_memory_revisions WHERE chat_id=$1 AND topic_id=$2
			ORDER BY source_position DESC OFFSET $3
		)`, chatID, id, maxRevisions)
	return "已保存记忆 " + id.String() + "。", err
}

func revisionScope(chatID, topicID string, position int64) string {
	return fmt.Sprintf("%s:%s:revision:%d", chatID, topicID, position)
}

func normalize(value string) string {
	return strings.ToLower(norm.NFKC.String(strings.TrimSpace(value)))
}

func topicMatches(h heading, query string) bool {
	if query == "" {
		return false
	}
	for _, name := range append([]string{h.Title}, h.Aliases...) {
		key := normalize(name)
		if strings.Contains(query, key) || (len([]rune(query)) >= 2 && strings.Contains(key, query)) {
			return true
		}
	}
	return false
}

func (s *Store) recall(ctx context.Context, tx pgx.Tx, chatID string, before int64, question string) ([]string, error) {
	topics, err := s.topics(ctx, tx, chatID)
	if err != nil {
		return nil, err
	}
	query := normalize(question)
	history := strings.Contains(query, "原来") || strings.Contains(query, "之前") || strings.Contains(query, "历史")
	var result []string
	for _, t := range topics {
		if !topicMatches(t.heading, query) && !strings.Contains(query, t.id) {
			continue
		}
		note, err := s.topicText(ctx, tx, chatID, t, before, history)
		if errors.Is(err, pgx.ErrNoRows) {
			continue
		}
		if err != nil {
			return nil, err
		}
		result = append(result, note)
		if len(result) == 3 {
			break
		}
	}
	return result, nil
}

func (s *Store) topicText(ctx context.Context, tx pgx.Tx, chatID string, t topic, before int64, history bool) (string, error) {
	limit := 1
	if history {
		limit = 3
	}
	rows, err := tx.Query(ctx, `SELECT source_position,markdown FROM im_memory_revisions
		WHERE chat_id=$1 AND topic_id=$2 AND source_position<$3
		ORDER BY source_position DESC LIMIT $4`, chatID, t.id, before, limit)
	if err != nil {
		return "", err
	}
	defer rows.Close()
	var document strings.Builder
	document.WriteString("# " + markdownText(t.Title) + "\n\n")
	count := 0
	for rows.Next() {
		var position int64
		var data []byte
		var body string
		if err := rows.Scan(&position, &data); err != nil {
			return "", err
		}
		if err := s.open(revisionScope(chatID, t.id, position), data, &body); err != nil {
			return "", err
		}
		status := "当前版本"
		if count != 0 {
			status = "历史版本"
		}
		document.WriteString("**" + status + "**\n\n" + body + "\n\n")
		count++
	}
	if err := rows.Err(); err != nil {
		return "", err
	}
	if count == 0 {
		return "", pgx.ErrNoRows
	}
	return document.String(), nil
}
