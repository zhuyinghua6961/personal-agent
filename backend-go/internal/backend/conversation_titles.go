package backend

import (
	"context"
	"errors"
	"log"
	"strings"
	"time"
	"unicode"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"personal-agent/backend-go/internal/prompts"

	"personal-agent/backend-go/internal/timeouts"
)

func (c *runtimeClient) title(ctx context.Context, requestID string, input contextInput, content string) (string, error) {
	version, err := prompts.DefaultVersion()
	if err != nil {
		return "", err
	}
	var output struct{ Title string }
	err = c.postJSON(ctx, "/internal/v1/llm/title", requestID, struct {
		contextInput
		Default string `json:"defaultPromptVersion"`
		Content string `json:"content"`
	}{input, version, content}, &output)
	if err != nil {
		return "", err
	}
	title := firstTurnTitle(strings.Trim(strings.TrimSpace(output.Title), "\"`“”"))
	if !validText(title, 200) || strings.ContainsFunc(title, unicode.IsControl) {
		return "", upstreamError
	}
	return title, nil
}

func titleExcerpt(text string, limit int) string {
	points := []rune(text)
	if len(points) > limit {
		return string(points[:limit])
	}
	return text
}

func (s *Service) suggestTitle(r *request) error {
	ctx, id := r.Context(), r.param("id")
	if !uuidPattern.MatchString(id) {
		return conversationMissing
	}
	if _, err := ownedConversation(ctx, s.db, r.account.ID, id, false); err != nil {
		return err
	}
	if s.runtime == nil {
		return upstreamError
	}
	var input contextInput
	if err := s.db.QueryRow(ctx, `SELECT model_id,config_version_id FROM conversation_turns
		WHERE conversation_id=$1 ORDER BY queued_at DESC,id DESC LIMIT 1`, id).Scan(&input.ModelID, &input.Version); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return problem(409, "TITLE_UNAVAILABLE", "对话暂无可用于命名的消息。")
		}
		return err
	}
	var err error
	input.PromptVersion, err = s.activePrompt(ctx)
	if err != nil {
		return err
	}
	summary, err := readSummary(ctx, s.db, id)
	if err != nil {
		return err
	}
	lines, err := queryRows(ctx, s.db, `SELECT role,left(content,1200) FROM conversation_messages
		WHERE conversation_id=$1 AND position>$2 AND content<>'' ORDER BY position DESC LIMIT 8`, func(row rowScanner) (string, error) {
		var role, content string
		err := row.Scan(&role, &content)
		return role + ": " + content, err
	}, id, summary.Through)
	if err != nil {
		return err
	}
	var content strings.Builder
	if len(summary.Content) > 0 {
		content.WriteString("历史摘要\n" + titleExcerpt(string(summary.Content), 2500) + "\n")
	}
	for i := len(lines) - 1; i >= 0; i-- {
		content.WriteString(lines[i] + "\n")
	}
	ctx, cancel := context.WithTimeout(ctx, timeouts.Current().AuxLLM+timeouts.Current().Grace)
	defer cancel()
	title, err := s.runtime.title(ctx, r.id, input, content.String())
	if err != nil {
		return err
	}
	return r.json(200, object{"title": title})
}

func runTitleWorker(shutdown context.Context, db *pgxpool.Pool, client *runtimeClient) {
	for shutdown.Err() == nil {
		worked, err := nameNextConversation(shutdown, db, client)
		if err != nil && shutdown.Err() == nil {
			log.Printf("conversation title worker tick failed (%T)", err)
		}
		if !worked || err != nil {
			pause(shutdown, 400*time.Millisecond)
		}
	}
}

func nameNextConversation(shutdown context.Context, db *pgxpool.Pool, client *runtimeClient) (bool, error) {
	settings := timeouts.Current()
	ctx, cancel := context.WithTimeout(shutdown, settings.Control)
	defer cancel()
	var id, accountID, requestID, content string
	var input contextInput
	var lease time.Time
	err := db.QueryRow(ctx, `WITH candidate AS (
		SELECT c.id,t.model_id,t.config_version_id,t.request_id,t.prompt_version,left(m.content,6000) AS content
		FROM conversations c JOIN conversation_turns t ON t.conversation_id=c.id AND t.idempotency_key=c.first_turn_key
		JOIN conversation_messages m ON m.id=t.user_message_id
		WHERE c.title_pending AND (c.title_lease IS NULL OR c.title_lease<=clock_timestamp())
		ORDER BY c.updated_at,c.id LIMIT 1 FOR UPDATE OF c SKIP LOCKED
	) UPDATE conversations c SET title_lease=clock_timestamp()+($1::double precision*interval '1 millisecond')
	FROM candidate t WHERE c.id=t.id
	RETURNING c.id,c.account_id,c.title_lease,t.model_id,t.config_version_id,t.request_id,t.prompt_version,t.content`, (settings.Control+settings.AuxLLM+settings.Grace+settings.Control).Milliseconds()).
		Scan(&id, &accountID, &lease, &input.ModelID, &input.Version, &requestID, &input.PromptVersion, &content)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	cancel()
	title, failure := client.title(shutdown, requestID, input, content)
	if shutdown.Err() != nil {
		return true, shutdown.Err()
	}
	writeCtx, stop := context.WithTimeout(shutdown, timeouts.Current().Control)
	defer stop()
	_, err = transaction(writeCtx, db, pgx.TxOptions{}, func(tx pgx.Tx) (struct{}, error) {
		var zero struct{}
		if failure != nil {
			_, err := tx.Exec(writeCtx, `UPDATE conversations SET title_pending=false,title_lease=NULL
				WHERE id=$1 AND title_pending AND title_lease=$2`, id, lease)
			return zero, err
		}
		next, err := scanConversation(tx.QueryRow(writeCtx, `UPDATE conversations SET title=$3,title_pending=false,title_lease=NULL
			WHERE id=$1 AND title_pending AND title_lease=$2 RETURNING `+conversationColumns, id, lease, title))
		if errors.Is(err, pgx.ErrNoRows) {
			return zero, nil
		}
		if err != nil {
			return zero, err
		}
		return zero, appendEvent(writeCtx, tx, accountID, "conversation.updated", object{"conversation": next})
	})
	return true, err
}
