package backend

import (
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

type libraryFile struct {
	storedFile
	CreatedAt            time.Time `json:"createdAt"`
	ConversationID       string    `json:"conversationId"`
	ConversationTitle    string    `json:"conversationTitle"`
	ConversationArchived bool      `json:"conversationArchived"`
}

func parseFileLibraryCursor(raw string) (time.Time, string, bool) {
	if raw == "" {
		return time.Time{}, "", true
	}
	ts, id, ok := strings.Cut(raw, "|")
	if !ok || !uuidPattern.MatchString(id) {
		return time.Time{}, "", false
	}
	parsed, err := time.Parse(time.RFC3339Nano, ts)
	if err != nil {
		return time.Time{}, "", false
	}
	return parsed.UTC(), id, true
}

func formatFileLibraryCursor(createdAt time.Time, objectID string) string {
	return createdAt.UTC().Format(time.RFC3339Nano) + "|" + objectID
}

func escapeLikePattern(q string) string {
	replacer := strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`)
	return replacer.Replace(q)
}

func fileLibraryKindPredicate(kind string) (string, bool) {
	const (
		pdfExpr      = `(o.content_type='application/pdf' OR lower(o.filename) LIKE '%.pdf')`
		wordExpr     = `(lower(o.filename) LIKE '%.docx' OR lower(o.filename) LIKE '%.doc' OR o.content_type IN ('application/vnd.openxmlformats-officedocument.wordprocessingml.document','application/msword'))`
		excelExpr    = `(lower(o.filename) LIKE '%.xlsx' OR lower(o.filename) LIKE '%.xls' OR lower(o.filename) LIKE '%.csv' OR o.content_type IN ('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet','application/vnd.ms-excel','text/csv'))`
		imageExpr    = `(o.content_type LIKE 'image/%')`
		markdownExpr = `(lower(o.filename) LIKE '%.md' OR o.content_type LIKE 'text/markdown%')`
	)
	switch kind {
	case "", "all":
		return "", true
	case "pdf":
		return pdfExpr, true
	case "word":
		return wordExpr, true
	case "excel":
		return excelExpr, true
	case "image":
		return imageExpr, true
	case "markdown":
		return markdownExpr, true
	case "other":
		return fmt.Sprintf("NOT (%s OR %s OR %s OR %s OR %s)", pdfExpr, wordExpr, excelExpr, imageExpr, markdownExpr), true
	default:
		return "", false
	}
}

func (s *Service) listAccountFiles(r *request) error {
	query := r.URL.Query()
	source := strings.TrimSpace(query.Get("source"))
	if !oneOf(source, "", "all", "uploaded", "generated", "email_attachment") {
		return invalid("不支持的文件来源筛选。")
	}
	kind := strings.TrimSpace(query.Get("kind"))
	kindSQL, ok := fileLibraryKindPredicate(kind)
	if !ok {
		return invalid("不支持的文件类型筛选。")
	}
	q := strings.TrimSpace(query.Get("q"))
	if utf8.RuneCountInString(q) > 120 {
		return invalid("搜索关键词过长。")
	}
	limit := 40
	if rawLimit := strings.TrimSpace(query.Get("limit")); rawLimit != "" {
		parsed, err := strconv.Atoi(rawLimit)
		if err != nil || parsed < 1 || parsed > 100 {
			return invalid("分页数量须在 1 到 100 之间。")
		}
		limit = parsed
	}
	cursorRaw := strings.TrimSpace(query.Get("cursor"))
	cursorTime, cursorID, cursorOK := parseFileLibraryCursor(cursorRaw)
	if !cursorOK {
		return invalid("分页游标无效。")
	}

	clauses := []string{"c.account_id=$1", "NOT c.scheduled_execution"}
	args := []any{r.account.ID}
	nextArg := func(value any) string {
		args = append(args, value)
		return fmt.Sprintf("$%d", len(args))
	}
	switch source {
	case "uploaded":
		clauses = append(clauses, "f.source_kind='uploaded'")
	case "generated":
		clauses = append(clauses, "f.source_kind='generated'")
	case "email_attachment":
		clauses = append(clauses, "f.source_kind='email_attachment'")
	}
	if kindSQL != "" {
		clauses = append(clauses, kindSQL)
	}
	if q != "" {
		clauses = append(clauses, "o.filename ILIKE "+nextArg("%"+escapeLikePattern(q)+"%")+" ESCAPE '\\'")
	}
	if cursorRaw != "" {
		tsArg := nextArg(cursorTime)
		idArg := nextArg(cursorID)
		clauses = append(clauses, fmt.Sprintf("(f.created_at < %s OR (f.created_at = %s AND f.object_id < %s::uuid))", tsArg, tsArg, idArg))
	}
	limitArg := nextArg(limit + 1)

	sql := `SELECT ` + storedFileColumns + `,` + attachmentDocumentColumns + `,f.message_id,f.generated,f.source_kind,f.source_meta,` + agentFileOriginSQL + `,
		f.created_at,c.id,c.title,c.archived
		FROM conversation_files f
		JOIN conversations c ON c.id=f.conversation_id
		JOIN stored_objects o ON o.id=f.object_id
		LEFT JOIN attachment_documents d ON d.attachment_id=f.object_id
		WHERE ` + strings.Join(clauses, " AND ") + `
		ORDER BY f.created_at DESC,f.object_id DESC
		LIMIT ` + limitArg

	items, err := queryRows(r.Context(), s.db, sql, func(row rowScanner) (libraryFile, error) {
		var item libraryFile
		var doc attachmentDocument
		var status, code *string
		err := row.Scan(
			&item.ID, &item.Name, &item.ContentType, &item.Size, &item.key,
			&status, &code, &doc.PageCount, &doc.SegmentCount,
			&item.MessageID, &item.Generated, &item.SourceKind, &item.SourceMeta, &item.AgentSource,
			&item.CreatedAt, &item.ConversationID, &item.ConversationTitle, &item.ConversationArchived,
		)
		if err != nil {
			return item, err
		}
		populateAttachmentDocument(&item.storedFile, doc, status, code)
		return item, nil
	}, args...)
	if err != nil {
		return err
	}
	nextCursor := ""
	if len(items) > limit {
		items = items[:limit]
		last := items[len(items)-1]
		nextCursor = formatFileLibraryCursor(last.CreatedAt, last.ID)
	}
	response := object{"files": items}
	if nextCursor != "" {
		response["nextCursor"] = nextCursor
	}
	return r.json(http.StatusOK, response)
}
