package backend

import (
	"context"
	"errors"
	"fmt"
	"log"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
)

const (
	maxSearchTerms = 8
	searchLimitMax = 50
)

var messageMissing = problem(http.StatusNotFound, "MESSAGE_NOT_FOUND", "Message not found")

var likeEscaper = strings.NewReplacer("\\", "\\\\", "%", "\\%", "_", "\\_")

// searchConversations searches only text visible in the owner's Web
// conversations: titles, user questions and assistant answers. Attachment
// bodies, tool traces and reasoning are intentionally not indexed here.
func (s *Service) searchConversations(r *request) error {
	started := time.Now()
	raw := ""
	if value := r.query("q"); value != nil {
		raw = *value
	}
	query := trim(raw)
	if !validText(query, 100) || !utf8.ValidString(query) {
		return invalid("请输入 1–100 个字符的搜索关键词。")
	}
	terms := strings.Fields(query)
	if len(terms) == 0 || len(terms) > maxSearchTerms {
		return invalid("搜索关键词不能超过 8 个词。")
	}
	limit, ok := pageLimit(r.query("limit"), 20, 2, false)
	if !ok || limit > searchLimitMax {
		return invalid("limit 须为 1–50 的整数。")
	}
	var cursorTime *time.Time
	var cursorID *string
	if cursor := r.query("cursor"); cursor != nil {
		var pair []string
		if !decodeCursor(*cursor, 1024, &pair) || len(pair) != 2 || pair[1] == "" || len(pair[1]) > 160 {
			return invalid("搜索分页游标无效。")
		}
		at, err := time.Parse(time.RFC3339Nano, pair[0])
		if err != nil {
			return invalid("搜索分页游标无效。")
		}
		cursorTime, cursorID = &at, &pair[1]
	}

	var projectID *string
	if value := r.query("projectId"); value != nil {
		if _, err := ownedCloudProject(r.Context(), s.db, r.account.ID, *value, ""); err != nil {
			return err
		}
		projectID = value
	}
	firstPattern := 6
	args := make([]any, 0, 5+len(terms))
	args = append(args, r.account.ID, cursorTime, cursorID, limit+1, projectID)
	titleConditions := make([]string, len(terms))
	messageConditions := make([]string, len(terms))
	for index, term := range terms {
		args = append(args, "%"+likeEscaper.Replace(term)+"%")
		titleConditions[index] = fmt.Sprintf("c.title ILIKE $%d ESCAPE '\\'", firstPattern+index)
		messageConditions[index] = fmt.Sprintf("m.content ILIKE $%d ESCAPE '\\'", firstPattern+index)
	}
	deliveredConditions := make([]string, len(terms))
	for index := range terms {
		deliveredConditions[index] = fmt.Sprintf("a.content ILIKE $%d ESCAPE '\\'", firstPattern+index)
	}
	titleWhere := strings.Join(titleConditions, " AND ")
	messageWhere := strings.Join(messageConditions, " AND ")
	deliveredWhere := strings.Join(deliveredConditions, " AND ")

	// A single statement keeps the title, regular message and delivered report
	// result sets on one snapshot. The trigram GIN indexes accelerate the ILIKE
	// predicates; ownership and the conversation join remain on every branch so
	// stale or deleted conversations cannot be returned.
	rows, err := queryRows(r.Context(), s.db, `WITH hits AS (
		SELECT 'title'::text AS kind, c.id AS conversation_id, NULL::uuid AS message_id, NULL::text AS role,
			c.title AS conversation_title, c.archived AS conversation_archived, c.title AS content,
			c.updated_at AS hit_time, 't:' || c.id::text AS hit_id,c.project_id
		FROM conversations c
		WHERE c.account_id=$1 AND ($5::uuid IS NULL OR c.project_id=$5) AND NOT c.scheduled_execution AND c.local_device_id IS NULL AND `+titleWhere+`
		UNION ALL
		SELECT 'message'::text, c.id, m.id, m.role, c.title, c.archived, m.content,
			t.queued_at, 'm:' || c.id::text || ':' || m.id::text,c.project_id
		FROM conversation_messages m
		JOIN conversations c ON c.id=m.conversation_id
		JOIN conversation_turns t ON t.id=m.turn_id
		WHERE c.account_id=$1 AND ($5::uuid IS NULL OR c.project_id=$5) AND NOT c.scheduled_execution AND c.local_device_id IS NULL AND m.content <> '' AND `+messageWhere+`
		UNION ALL
		SELECT 'message'::text, c.id, a.id, a.role, c.title, c.archived, a.content,
			COALESCE(d.delivered_at,t.queued_at), 'm:' || c.id::text || ':' || a.id::text,c.project_id
		FROM task_run_deliveries d
		JOIN conversations c ON c.id=d.destination_id
		JOIN scheduled_task_runs run ON run.id=d.run_id
		JOIN conversation_turns t ON t.id=run.turn_id
		JOIN conversation_messages a ON a.id=t.assistant_message_id
		WHERE d.status='delivered' AND c.account_id=$1 AND ($5::uuid IS NULL OR c.project_id=$5) AND NOT c.scheduled_execution
			AND a.content <> '' AND `+deliveredWhere+`
	) SELECT kind,conversation_id,message_id,role,conversation_title,conversation_archived,content,hit_time,hit_id,hits.project_id,p.name
	FROM hits LEFT JOIN cloud_projects p ON p.id=hits.project_id AND p.account_id=$1
	WHERE ($2::timestamptz IS NULL OR hit_time < $2::timestamptz OR (hit_time = $2::timestamptz AND hit_id > $3::text))
	ORDER BY hit_time DESC,hit_id ASC
	LIMIT $4`, func(row rowScanner) (searchHit, error) {
		var hit searchHit
		err := row.Scan(&hit.kind, &hit.conversationID, &hit.messageID, &hit.role, &hit.conversationTitle,
			&hit.archived, &hit.content, &hit.hitTime, &hit.hitID, &hit.projectID, &hit.projectName)
		return hit, err
	}, args...)
	if err != nil {
		log.Printf("conversation search failed request=%s stage=query duration=%s", r.id, time.Since(started).Round(time.Millisecond))
		return err
	}
	var nextCursor any
	if len(rows) > limit {
		rows = rows[:limit]
		last := rows[len(rows)-1]
		nextCursor = encodeCursor([]string{last.hitTime.UTC().Format(time.RFC3339Nano), last.hitID})
	}
	items := make([]object, 0, len(rows))
	for _, hit := range rows {
		item := object{
			"type":                 hit.kind,
			"conversationId":       hit.conversationID,
			"conversationTitle":    hit.conversationTitle,
			"conversationArchived": hit.archived,
			"time":                 isoTime(hit.hitTime),
		}
		if hit.projectID != nil {
			item["projectId"], item["projectName"] = hit.projectID, hit.projectName
		}
		if hit.kind == "title" {
			item["snippet"] = hit.conversationTitle
		} else {
			item["snippet"] = messageSnippet(hit.content, terms)
			item["messageId"] = *hit.messageID
			if hit.role != nil {
				item["role"] = *hit.role
			}
		}
		items = append(items, item)
	}
	return r.json(http.StatusOK, object{"items": items, "nextCursor": nextCursor})
}

type searchHit struct {
	kind                   string
	conversationID         string
	messageID              *string
	role                   *string
	conversationTitle      string
	archived               bool
	content                string
	hitTime                time.Time
	hitID                  string
	projectID, projectName *string
}

func messageSnippet(content string, terms []string) string {
	text := strings.Join(strings.Fields(content), " ")
	if text == "" {
		return ""
	}
	lower := strings.ToLower(text)
	matchAt := -1
	for _, term := range terms {
		index := strings.Index(lower, strings.ToLower(term))
		if index < 0 {
			continue
		}
		runeIndex := utf8.RuneCountInString(lower[:index])
		if matchAt < 0 || runeIndex < matchAt {
			matchAt = runeIndex
		}
	}
	if matchAt < 0 {
		matchAt = 0
	}
	runes := []rune(text)
	const before, after = 36, 96
	start := max(0, matchAt-before)
	end := min(len(runes), matchAt+after)
	snippet := string(runes[start:end])
	if start > 0 {
		snippet = "…" + snippet
	}
	if end < len(runes) {
		snippet += "…"
	}
	return snippet
}

// visibleMessagePositions is the lightweight position index shared by the
// message window loader. It mirrors the message union exposed by
// conversationDetail, including legacy scheduled reports delivered into chat.
const visibleMessagePositions = `SELECT m.id,m.position
	FROM conversation_messages m WHERE m.conversation_id=$1
	UNION ALL
	SELECT a.id,d.position
	FROM task_run_deliveries d
	JOIN scheduled_task_runs r ON r.id=d.run_id
	JOIN conversation_turns t ON t.id=r.turn_id
	JOIN conversation_messages a ON a.id=t.assistant_message_id
	WHERE d.destination_id=$1 AND d.status='delivered'`

func visiblePositionRows(ctx context.Context, db database, conversationID, condition, order string, limit int, args ...any) ([]int64, error) {
	query := "SELECT position FROM (" + visibleMessagePositions + ") visible"
	if condition != "" {
		query += " WHERE " + condition
	}
	query += " ORDER BY position " + order + " LIMIT $" + fmt.Sprint(len(args)+2)
	queryArgs := append([]any{conversationID}, args...)
	queryArgs = append(queryArgs, limit)
	return queryRows(ctx, db, query, func(row rowScanner) (int64, error) {
		var position int64
		return position, row.Scan(&position)
	}, queryArgs...)
}

func visiblePositionExists(ctx context.Context, db database, conversationID, condition string, args ...any) (bool, error) {
	var exists bool
	query := "SELECT EXISTS(SELECT 1 FROM (" + visibleMessagePositions + ") visible"
	if condition != "" {
		query += " WHERE " + condition
	}
	query += ")"
	queryArgs := append([]any{conversationID}, args...)
	err := db.QueryRow(ctx, query, queryArgs...).Scan(&exists)
	return exists, err
}

func visibleTargetPosition(ctx context.Context, db database, conversationID, messageID string) (int64, error) {
	var position int64
	err := db.QueryRow(ctx, `SELECT position FROM (`+visibleMessagePositions+`) visible WHERE id=$2`,
		conversationID, messageID).Scan(&position)
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, messageMissing
	}
	return position, err
}
