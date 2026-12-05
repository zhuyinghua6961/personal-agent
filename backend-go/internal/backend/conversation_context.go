package backend

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

type conversationSummary struct {
	Through   int64
	MessageID string
	Content   json.RawMessage
}

type historyTurn struct {
	first, last int64
	lastID      string
	messages    []message
}

func readSummary(ctx context.Context, db database, conversationID string) (conversationSummary, error) {
	var summary conversationSummary
	err := db.QueryRow(ctx, `SELECT through_position,through_message_id,summary FROM conversation_context_summaries
		WHERE conversation_id=$1`, conversationID).Scan(&summary.Through, &summary.MessageID, &summary.Content)
	if errors.Is(err, pgx.ErrNoRows) {
		err = nil
	}
	if err == nil && summary.Content != nil {
		var compact bytes.Buffer
		if err = json.Compact(&compact, summary.Content); err == nil {
			summary.Content = compact.Bytes()
		}
	}
	return summary, err
}

func readHistoryTurns(ctx context.Context, db database, conversationID string, after, before int64,
	limit int, newestFirst bool) ([]historyTurn, error) {
	order := "ASC"
	if newestFirst {
		order = "DESC"
	}
	return queryRows(ctx, db, `SELECT u.position,a.position,a.id,u.content,a.content
		FROM conversation_messages u
		JOIN conversation_turns t ON t.id=u.turn_id AND t.status='completed'
		JOIN conversation_messages a ON a.id=t.assistant_message_id
		WHERE u.conversation_id=$1 AND u.role='user' AND u.position>$2 AND u.position<$3
		ORDER BY u.position `+order+` LIMIT $4`, func(row rowScanner) (historyTurn, error) {
		var item historyTurn
		var question, answer string
		err := row.Scan(&item.first, &item.last, &item.lastID, &question, &answer)
		item.messages = []message{{"user", question}}
		if trim(answer) != "" {
			item.messages = append(item.messages, message{"assistant", answer})
		}
		return item, err
	}, conversationID, after, before, limit)
}

func selectRecent(budget modelBudget, input chatInput, summary conversationSummary, recent []historyTurn,
	question []message, tokenLimit int) ([]message, int) {
	background := summaryBackground(summary)
	input.Messages = append(slices.Clone(background), question...)
	tokens, count := budget.inputTokens(input.Messages), len(input.Messages)
	body, _ := marshalJSON(input)
	bytes := len(body)
	start := len(recent)
	for i := start - 1; i >= 0; i-- {
		for _, message := range recent[i].messages {
			tokens += budget.messageTokens(message)
			encoded, _ := marshalJSON(message)
			bytes += len(encoded) + 1
			count++
		}
		if tokens > tokenLimit || bytes > internalContextBodyLimit || count+1 > maxModelMessages {
			break
		}
		start = i
	}
	messages := slices.Clone(background)
	for _, turn := range recent[start:] {
		messages = append(messages, turn.messages...)
	}
	return append(messages, question...), start
}

type turnSummarizer struct {
	db     *pgxpool.Pool
	client *runtimeClient
	turn   *turn
	input  contextInput
	budget modelBudget
}

func (s turnSummarizer) request(previous json.RawMessage, messages []message) summaryInput {
	data, _ := marshalJSON(object{"previousSummary": previous, "transcript": messages})
	return summaryInput{s.input, string(data), s.budget.summaryOutput()}
}

func structuredSummary(text string) (json.RawMessage, error) {
	var entries map[string][]string
	if len(text) > 16<<10 || json.Unmarshal([]byte(text), &entries) != nil || len(entries) != 5 {
		return nil, errors.New("invalid structured summary")
	}
	for _, key := range []string{"goals", "constraints", "facts", "decisions", "todos"} {
		if entries[key] == nil {
			return nil, errors.New("incomplete structured summary")
		}
	}
	return marshalJSON(entries)
}

func (s turnSummarizer) generate(ctx context.Context, input summaryInput) (json.RawMessage, error) {
	if !s.budget.summaryFits(input) || !minimumSummaryInput(s.budget, input) {
		return nil, summaryTooLarge
	}
	var result struct{ Summary string }
	if err := s.client.postJSON(ctx, "/internal/v1/llm/summary", s.turn.requestID, input, &result); err != nil {
		return nil, err
	}
	content, err := structuredSummary(result.Summary)
	if err != nil {
		return nil, err
	}
	// Keep the result small enough to be merged again on this model.
	if !s.budget.summaryFits(s.request(content, []message{{"user", "Continuation."}})) {
		return nil, summaryTooLarge
	}
	return content, nil
}

func (s turnSummarizer) save(ctx context.Context, summary conversationSummary) error {
	_, err := transaction(ctx, s.db, pgx.TxOptions{}, func(tx pgx.Tx) (struct{}, error) {
		active, err := lockGenerating(ctx, tx, s.turn)
		if err != nil {
			return struct{}{}, err
		}
		if !active {
			return struct{}{}, generationInterrupted
		}
		_, err = tx.Exec(ctx, `INSERT INTO conversation_context_summaries
			(conversation_id,through_position,through_message_id,summary,prompt_version,model_id,upstream_model,config_version_id)
			VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (conversation_id) DO UPDATE SET
			through_position=EXCLUDED.through_position, through_message_id=EXCLUDED.through_message_id,
			summary=EXCLUDED.summary, prompt_version=EXCLUDED.prompt_version, model_id=EXCLUDED.model_id,
			upstream_model=EXCLUDED.upstream_model, config_version_id=EXCLUDED.config_version_id, updated_at=clock_timestamp()
			WHERE conversation_context_summaries.through_position<=EXCLUDED.through_position`,
			s.turn.conversationID, summary.Through, summary.MessageID, summary.Content,
			s.input.PromptVersion, s.input.ModelID, s.budget.UpstreamModel, s.input.Version)
		return struct{}{}, err
	})
	return err
}

func (s turnSummarizer) summarizeLargeTurn(ctx context.Context, previous json.RawMessage, turn historyTurn) (json.RawMessage, error) {
	for _, m := range turn.messages {
		runes := []rune(m.Content)
		for len(runes) > 0 {
			if err := ctx.Err(); err != nil {
				return nil, err
			}
			size := min(len(runes), runtimeBodyLimit/2)
			input := s.request(previous, []message{{m.Role, string(runes[:size])}})
			for size > 1 && !s.budget.summaryFits(input) {
				size /= 2
				input = s.request(previous, []message{{m.Role, string(runes[:size])}})
			}
			var err error
			previous, err = s.generate(ctx, input)
			if err != nil {
				return nil, err
			}
			runes = runes[size:]
		}
	}
	return previous, nil
}

func (s turnSummarizer) cover(ctx context.Context, summary conversationSummary, before int64) (conversationSummary, error) {
	for {
		pending, err := readHistoryTurns(ctx, s.db, s.turn.conversationID, summary.Through, before, 16, false)
		if err != nil || len(pending) == 0 {
			return summary, err
		}
		for len(pending) > 0 {
			var messages []message
			var content json.RawMessage
			count := 0
			for _, item := range pending {
				candidate := append(messages, item.messages...)
				if !s.budget.summaryFits(s.request(summary.Content, candidate)) {
					break
				}
				messages = candidate
				count++
			}
			if count == 0 {
				count = 1
				content, err = s.summarizeLargeTurn(ctx, summary.Content, pending[0])
			} else {
				content, err = s.generate(ctx, s.request(summary.Content, messages))
			}
			if err != nil {
				return summary, err
			}
			last := pending[count-1]
			next := conversationSummary{last.last, last.lastID, content}
			if err := s.save(ctx, next); err != nil {
				return summary, err
			}
			summary, pending = next, pending[count:]
		}
	}
}

func buildTurnContext(ctx context.Context, db *pgxpool.Pool, client *runtimeClient, t *turn, storage *objectStorage) (input chatInput, resultErr error) {
	input.contextInput = contextInput{t.modelID, t.version, t.promptVersion}
	input.Preferences = t.preferences
	budget, err := client.budget(ctx, t.requestID, input)
	if err != nil {
		return input, err
	}
	// Queued turns can predate automatic capability detection. Keep their saved
	// settings for history and idempotency, and send only compatible parameters.
	if budget.Thinking.supports(t.thinkingMode, "") && t.thinkingMode != "default" {
		input.ThinkingMode = t.thinkingMode
	}
	if budget.Thinking.supports(input.ThinkingMode, t.thinkingEffort) {
		input.ThinkingEffort = t.thinkingEffort
	}
	summary, err := readSummary(ctx, db, t.conversationID)
	if err != nil {
		return input, err
	}
	question := message{Role: "user"}
	var position int64
	err = db.QueryRow(ctx, "SELECT position,content FROM conversation_messages WHERE id=$1", t.UserID).Scan(&position, &question.Content)
	if err != nil {
		return input, err
	}
	input.Messages = []message{question}
	summaryStatus := "unchanged"
	compressionBefore, attachmentTokens, webTokens, historyTokens := 0, 0, 0, 0
	baseTokens := budget.inputTokens(nil)
	defer func() {
		trace := object{"contextWindow": budget.ContextWindow, "inputLimit": budget.inputLimit(),
			"outputReserve": budget.OutputReserve, "inputTokensEstimate": budget.inputTokens(input.Messages),
			"messageCount": len(input.Messages) + 1, "tokenizer": budget.Tokenizer, "upstreamModel": budget.UpstreamModel,
			"minimumInputTokens": budget.MinimumInput, "minimumInputScope": budget.MinimumInputScope,
			"summaryStatus": summaryStatus, "baseTokens": baseTokens, "historyTokens": historyTokens,
			"attachmentTokens": attachmentTokens, "webTokens": webTokens}
		if compressionBefore > 0 {
			trace["compressionBeforeTokens"] = compressionBefore
		}
		if summary.MessageID != "" {
			trace["summaryThroughMessageId"], trace["summaryThroughPosition"] = summary.MessageID, summary.Through
		}
		_, err := db.Exec(ctx, "UPDATE conversation_turns SET context_budget=$2 WHERE id=$1 AND status='generating'", t.TurnID, trace)
		if resultErr == nil && err != nil {
			resultErr = err
		}
	}()
	if !budget.fits(input) {
		return input, contextTooLarge
	}
	execution := turnExecution{db, client, t}
	if err := execution.runHarness(ctx, storage, budget, &input, question, position, summaryBackground(summary)); err != nil {
		return input, err
	}
	current := input.Messages
	for _, m := range current[:len(current)-1] {
		switch {
		case strings.HasPrefix(m.Content, webContextPrefix):
			webTokens += budget.messageTokens(m)
		case strings.HasPrefix(m.Content, attachmentContextPrefix), strings.HasPrefix(m.Content, visionContextPrefix), strings.HasPrefix(m.Content, toolContextPrefix):
			attachmentTokens += budget.messageTokens(m)
		default:
			baseTokens += budget.messageTokens(m)
		}
	}
	recent, err := readHistoryTurns(ctx, db, t.conversationID, summary.Through, position, maxModelMessages/2+1, true)
	if err != nil {
		return input, err
	}
	slices.Reverse(recent)
	var start int
	input.Messages, start = selectRecent(budget, input, summary, recent, current, budget.inputLimit())
	needsSummary := len(recent) == maxModelMessages/2+1 || start > 0
	if needsSummary || !budget.fits(input) {
		compressionBefore = budget.inputTokens(append(summaryBackground(summary), current...))
		for _, turn := range recent {
			for _, m := range turn.messages {
				compressionBefore += budget.messageTokens(m)
			}
		}
		stage := executionStep{key: "compression", kind: "compression"}
		if err := recordStep(ctx, db, t, stage, "running", "", ""); err != nil {
			return input, err
		}
		finishCompression := func() {
			status, code := "completed", ""
			if summaryStatus == "fallback" {
				status, code = "failed", "CONTEXT_SUMMARY_FALLBACK"
			}
			err := recordStep(ctx, db, t, stage, status, "", code,
				object{"beforeTokens": compressionBefore, "afterTokens": budget.inputTokens(input.Messages)})
			if resultErr == nil && err != nil {
				resultErr = err
			}
		}
		defer finishCompression()
		compactCtx, cancel := context.WithTimeout(ctx, min(time.Minute, client.timeout/2))
		defer cancel()
		summarizer := turnSummarizer{db, client, t, input.contextInput, budget}
		candidate := input
		candidate.Messages = append(summaryBackground(summary), current...)
		if !budget.fits(candidate) {
			next := summary
			next.Content, err = summarizer.generate(compactCtx, summarizer.request(summary.Content, nil))
			candidate.Messages = append(summaryBackground(next), current...)
			if err == nil && !budget.fits(candidate) {
				err = summaryTooLarge
			}
			if err == nil {
				err = summarizer.save(compactCtx, next)
			}
			if err != nil {
				summaryStatus = "fallback"
				return input, summaryTooLarge
			}
			summary, summaryStatus = next, "updated"
		}
		if needsSummary {
			_, start := selectRecent(budget, input, summary, recent, current, budget.inputLimit()-budget.summaryOutput())
			before := position
			if start < len(recent) {
				before = recent[start].first
			}
			previous := summary.Through
			summary, err = summarizer.cover(compactCtx, summary, before)
			if err != nil {
				log.Printf("conversation context summary failed for turn %s (%T)", t.TurnID, err)
				summaryStatus = "fallback"
			} else if summary.Through != previous {
				summaryStatus = "updated"
			}
			for len(recent) != 0 && recent[0].last <= summary.Through {
				recent = recent[1:]
			}
		}
		input.Messages, _ = selectRecent(budget, input, summary, recent, current, budget.inputLimit())
	}
	historyTokens = budget.inputTokens(input.Messages) - budget.inputTokens(current)
	if !budget.fits(input) {
		return input, summaryTooLarge
	}
	if !budget.minimumMet(input.Messages) {
		return input, inputTooShort
	}
	return input, nil
}
