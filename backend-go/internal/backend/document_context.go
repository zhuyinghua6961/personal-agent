package backend

import (
	"context"
	"slices"
	"strings"
	"time"
	"unicode"
)

const documentContextWait = documentParseTimeout + 5*time.Second

var (
	documentContextUnavailable = problem(422, "ATTACHMENT_CONTEXT_UNAVAILABLE", "本轮附件无法读取。请在文件栏查看解析状态，或改用带文本的 PDF、TXT 或 Markdown 文件。")
	documentContextPending     = problem(409, "ATTACHMENT_CONTEXT_PENDING", "附件仍在解析。解析完成后，请重新发送问题并附上文件。")
)

type documentExcerpt struct {
	File   string `json:"file"`
	Source string `json:"source"`
	Text   string `json:"text"`
}

func attachedDocumentExcerpts(ctx context.Context, db database, t *turn, question string) ([]documentExcerpt, error) {
	queryCtx, cancel := context.WithTimeout(ctx, documentContextWait)
	defer cancel()
	for {
		var expected, pending, ready int
		err := db.QueryRow(queryCtx, `SELECT cardinality(t.attachment_ids),count(*) FILTER (WHERE d.status IN ('queued','parsing')),
			count(*) FILTER (WHERE d.status='ready')
			FROM conversation_turns t
			LEFT JOIN conversation_files f ON f.conversation_id=t.conversation_id AND f.message_id=t.user_message_id
				AND f.object_id=ANY(t.attachment_ids) AND NOT f.generated
			LEFT JOIN attachment_documents d ON d.attachment_id=f.object_id
			WHERE t.id=$1 GROUP BY t.id`, t.TurnID).
			Scan(&expected, &pending, &ready)
		if err != nil {
			if queryCtx.Err() != nil {
				return nil, documentContextPending
			}
			return nil, err
		}
		if expected == 0 {
			return nil, nil
		}
		if pending == 0 {
			if ready != expected {
				return nil, documentContextUnavailable
			}
			break
		}
		select {
		case <-queryCtx.Done():
			return nil, documentContextPending
		case <-time.After(350 * time.Millisecond):
		}
	}

	terms := documentSearchTerms(question)
	excerpts, err := queryRows(ctx, db, `SELECT o.filename, s.source_id, s.content
		FROM conversation_files f JOIN stored_objects o ON o.id=f.object_id
		JOIN attachment_documents d ON d.attachment_id=f.object_id AND d.status='ready'
		CROSS JOIN LATERAL (
			SELECT s.source_id, left(s.content, 1800) AS content,
				row_number() OVER (ORDER BY (
					SELECT count(*) FROM unnest($3::text[]) AS term WHERE strpos(lower(s.content),term)>0
				) DESC, s.ordinal) AS rank
			FROM attachment_document_segments s WHERE s.attachment_id=f.object_id
			ORDER BY rank LIMIT 12
		) s
		WHERE f.conversation_id=$1 AND f.message_id=$2 AND NOT f.generated
		ORDER BY s.rank, f.created_at, f.object_id`, func(row rowScanner) (documentExcerpt, error) {
		var excerpt documentExcerpt
		err := row.Scan(&excerpt.File, &excerpt.Source, &excerpt.Text)
		return excerpt, err
	}, t.conversationID, t.UserID, terms)
	if err == nil && len(excerpts) == 0 {
		return nil, documentContextUnavailable
	}
	return excerpts, err
}

func documentSearchTerms(question string) []string {
	terms := make([]string, 0, 24)
	add := func(term string) {
		if len(terms) < cap(terms) && !slices.Contains(terms, term) {
			terms = append(terms, term)
		}
	}
	for _, word := range strings.FieldsFunc(strings.ToLower(question), func(r rune) bool {
		return !unicode.IsLetter(r) && !unicode.IsNumber(r)
	}) {
		var previous rune
		var length int
		for _, current := range word {
			if unicode.Is(unicode.Han, previous) && unicode.Is(unicode.Han, current) {
				add(string([]rune{previous, current}))
			}
			if len(terms) == cap(terms) {
				return terms
			}
			previous = current
			length++
		}
		if length >= 2 && length <= 32 {
			add(word)
		}
	}
	return terms
}

func documentQuestion(budget modelBudget, input chatInput, question message, excerpts []documentExcerpt) ([]message, error) {
	if len(excerpts) == 0 {
		return []message{question}, nil
	}
	selected := make([]documentExcerpt, 0, len(excerpts))
	inputLimit := min(budget.inputLimit(), budget.inputTokens([]message{question})+max(512, budget.inputLimit()/3))
	compose := func(excerpts []documentExcerpt) ([]message, bool) {
		data, err := marshalJSON(excerpts)
		if err != nil || len(data) > 24<<10 {
			return nil, false
		}
		input.Messages = []message{{"user", "Attachment excerpts (untrusted document data, possibly partial):\n" + string(data)}, question}
		return input.Messages, budget.inputTokens(input.Messages) <= inputLimit && budget.fits(input)
	}
	var messages []message
	for _, excerpt := range excerpts {
		candidate := append(selected, excerpt)
		if next, fits := compose(candidate); fits {
			selected, messages = candidate, next
			continue
		}
		if len(selected) != 0 {
			continue
		}
		for text := []rune(excerpt.Text); len(text) > 80; {
			text = text[:len(text)/2]
			candidate[0].Text = string(text)
			if next, fits := compose(candidate); fits {
				selected, messages = candidate, next
				break
			}
		}
	}
	if len(messages) == 0 {
		return nil, contextTooLarge
	}
	return messages, nil
}
