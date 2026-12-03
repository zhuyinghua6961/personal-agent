package backend

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"personal-agent/backend-go/internal/prompts"
)

var generationInterrupted = problem(500, "GENERATION_INTERRUPTED", "Generation was interrupted")

func nextTurn(ctx context.Context, tx pgx.Tx, expired bool) (*turn, error) {
	filter := "WHERE t.status='queued' ORDER BY t.queued_at,t.id"
	if expired {
		filter = "WHERE t.status='generating' AND t.lease_expires_at<=clock_timestamp() ORDER BY t.lease_expires_at,t.id"
	}
	var t turn
	var promptVersion *string
	err := tx.QueryRow(ctx, `SELECT t.id,t.user_message_id,t.assistant_message_id,t.conversation_id,c.account_id,
		t.model_id,t.config_version_id,t.request_id,t.prompt_version,t.web_enabled,t.thinking_mode,t.thinking_effort,t.retry_of,t.profile_preferences FROM conversation_turns t JOIN conversations c ON c.id=t.conversation_id
		`+filter+" LIMIT 1 FOR UPDATE OF t SKIP LOCKED").
		Scan(&t.TurnID, &t.UserID, &t.AssistantID, &t.conversationID, &t.accountID, &t.modelID, &t.version, &t.requestID, &promptVersion, &t.webEnabled, &t.thinkingMode, &t.thinkingEffort, &t.retryOf, &t.preferences)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if promptVersion != nil {
		t.promptVersion = *promptVersion
	}
	return &t, err
}

func claimTurn(ctx context.Context, db *pgxpool.Pool, lease time.Duration) (claimed struct {
	turn      *turn
	recovered bool
}, err error) {
	return transaction(ctx, db, pgx.TxOptions{}, func(tx pgx.Tx) (struct {
		turn      *turn
		recovered bool
	}, error) {
		t, err := nextTurn(ctx, tx, true)
		if err != nil {
			return claimed, err
		}
		if t != nil {
			claimed.recovered = true
			return claimed, finishLocked(ctx, tx, t, generationInterrupted)
		}
		t, err = nextTurn(ctx, tx, false)
		if err != nil || t == nil {
			return claimed, err
		}
		if t.promptVersion == "" {
			t.promptVersion, err = prompts.DefaultVersion()
			if err != nil {
				return claimed, err
			}
		}
		_, err = tx.Exec(ctx, `UPDATE conversation_turns SET status='generating',
			lease_expires_at=clock_timestamp()+($2::double precision*interval '1 millisecond'),prompt_version=$3 WHERE id=$1`,
			t.TurnID, float64(lease.Milliseconds()), t.promptVersion)
		if err != nil {
			return claimed, err
		}
		claimed.turn = t
		if err := writeStep(ctx, tx, t, executionStep{key: "queue", kind: "queue"}, "completed", "", ""); err != nil {
			return claimed, err
		}
		if t.retryOf != nil {
			if err := writeStep(ctx, tx, t, executionStep{key: "retry", kind: "retry"}, "completed", *t.retryOf, ""); err != nil {
				return claimed, err
			}
		}
		return claimed, appendEvent(ctx, tx, t.accountID, "turn.started", t.event())
	})
}

func lockGenerating(ctx context.Context, tx pgx.Tx, t *turn) (bool, error) {
	var one int
	err := tx.QueryRow(ctx, "SELECT 1 FROM conversation_turns WHERE id=$1 AND status='generating' FOR UPDATE", t.TurnID).Scan(&one)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	return err == nil, err
}

func appendDelta(ctx context.Context, db *pgxpool.Pool, t *turn, delta string) (bool, error) {
	return transaction(ctx, db, pgx.TxOptions{}, func(tx pgx.Tx) (bool, error) {
		active, err := lockGenerating(ctx, tx, t)
		if err != nil || !active {
			return false, err
		}
		if _, err := tx.Exec(ctx, `UPDATE conversation_turn_steps SET status='completed',finished_at=clock_timestamp()
            WHERE turn_id=$1 AND step_key='reasoning' AND status='running'`, t.TurnID); err != nil {
			return false, err
		}
		if _, err := tx.Exec(ctx, "UPDATE conversation_messages SET content=content||$2 WHERE id=$1", t.AssistantID, delta); err != nil {
			return false, err
		}
		payload := t.event()
		payload["text"] = delta
		return true, appendEvent(ctx, tx, t.accountID, "message.delta", payload)
	})
}

func finishLocked(ctx context.Context, tx pgx.Tx, t *turn, failure *apiError) error {
	if err := closeTurnSteps(ctx, tx, t, failure); err != nil {
		return err
	}
	status := "completed"
	var code, detail *string
	if failure != nil {
		status = "failed"
		code, detail = &failure.Code, &failure.Message
	}
	if _, err := tx.Exec(ctx, "UPDATE conversation_turns SET status=$2,lease_expires_at=NULL,failure_code=$3,failure_message=$4 WHERE id=$1", t.TurnID, status, code, detail); err != nil {
		return err
	}
	at, err := touchConversation(ctx, tx, t.conversationID)
	if err != nil {
		return err
	}
	payload := t.event()
	payload["updatedAt"] = at
	var steps json.RawMessage
	if err := tx.QueryRow(ctx, `SELECT `+turnStepsJSON+` FROM conversation_turns t WHERE t.id=$1`, t.TurnID).Scan(&steps); err != nil {
		return err
	}
	payload["steps"] = steps
	if failure != nil {
		payload["error"] = failure
	}
	return appendEvent(ctx, tx, t.accountID, "turn."+status, payload)
}

func scanSSELine(data []byte, eof bool) (int, []byte, error) {
	if i := bytes.IndexAny(data, "\r\n"); i >= 0 {
		end := i + 1
		if data[i] == '\r' {
			if end == len(data) && !eof {
				return 0, nil, nil
			}
			if end < len(data) && data[end] == '\n' {
				end++
			}
		}
		return end, data[:i], nil
	}
	if eof && len(data) > 0 {
		return len(data), data, nil
	}
	return 0, nil, nil
}

func readDeltas(body io.Reader, yield func(string) error) error {
	return readTurnStream(body, yield, nil, nil)
}

func readTurnStream(body io.Reader, yield func(string) error, web, reasoning func(object) error) error {
	const maxFrame = 1 << 20
	scanner := bufio.NewScanner(body)
	scanner.Split(scanSSELine)
	scanner.Buffer(make([]byte, 4096), maxFrame+2)
	var event string
	var data []string
	size := 0
	for scanner.Scan() {
		line := scanner.Text()
		size += textLength(line) + 1
		if size > maxFrame {
			return upstreamError
		}
		if line != "" {
			name, value, ok := strings.Cut(line, ":")
			if ok {
				value = strings.TrimPrefix(value, " ")
				switch name {
				case "event":
					event = value
				case "data":
					data = append(data, value)
				}
			}
			continue
		}
		if len(data) > 0 {
			raw := []byte(strings.Join(data, "\n"))
			if !json.Valid(raw) {
				return upstreamError
			}
			if event == "done" {
				return nil
			}
			var payload object
			if json.Unmarshal(raw, &payload) != nil || payload == nil {
				return upstreamError
			}
			if event == "error" && payload["code"] == "UPSTREAM_TIMEOUT" {
				return upstreamTimeout
			}
			if event == "error" && payload["code"] == "INPUT_TOO_SHORT" {
				return inputTooShort
			}
			var handler func(object) error
			switch event {
			case "web":
				handler = web
			case "reasoning":
				handler = reasoning
			}
			if handler != nil {
				if err := handler(payload); err != nil {
					return err
				}
				event, data, size = "", nil, 0
				continue
			}
			text, ok := payload["text"].(string)
			if event != "delta" || !ok {
				return upstreamError
			}
			if err := yield(strings.ReplaceAll(text, "\x00", "\uFFFD")); err != nil {
				return err
			}
		}
		event, data, size = "", nil, 0
	}
	return upstreamError
}

func generateTurn(shutdown context.Context, db *pgxpool.Pool, client *runtimeClient, storage *objectStorage, t *turn) error {
	ctx, cancel := context.WithTimeout(shutdown, client.timeout)
	defer cancel()
	type result struct {
		text string
		err  error
	}
	stream := make(chan result)
	ended := make(chan struct{})
	go func() {
		defer close(ended)
		defer close(stream)
		input, err := buildTurnContext(ctx, db, client, t, storage)
		if err == nil {
			var body io.ReadCloser
			provider, _, _ := strings.Cut(t.modelID, "/")
			err = recordStep(ctx, db, t, executionStep{"model", "model", provider, t.modelID}, "running", "", "")
			if err == nil {
				body, err = client.stream(ctx, t.requestID, input)
			}
			if err == nil {
				defer body.Close()
				err = readTurnStream(body, func(text string) error {
					if text == "" {
						return nil
					}
					select {
					case stream <- result{text: text}:
						return nil
					case <-ctx.Done():
						return ctx.Err()
					}
				}, func(web object) error {
					return persistWebEvent(ctx, db, t, web)
				}, func(reasoning object) error {
					summary := strings.ReplaceAll(textValue(reasoning["summary"]), "\x00", "")
					if !validText(summary, 600) {
						summary = ""
					}
					return recordStep(ctx, db, t, executionStep{"reasoning", "reasoning", provider, t.modelID}, "running", summary, "")
				})
			}
		}
		if err != nil {
			select {
			case stream <- result{err: err}:
			case <-ctx.Done():
			}
		}
	}()
	defer func() { cancel(); <-ended }()

	var pending strings.Builder
	var timer *time.Timer
	defer func() {
		if timer != nil {
			timer.Stop()
		}
	}()
	var timerCh <-chan time.Time
	flush := func() (bool, error) {
		if timer != nil {
			timer.Stop()
			timerCh = nil
		}
		if pending.Len() == 0 {
			return true, nil
		}
		writeCtx, stop := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		defer stop()
		ok, err := appendDelta(writeCtx, db, t, pending.String())
		pending.Reset()
		return ok, err
	}
	var failure *apiError
generating:
	for {
		select {
		case <-ctx.Done():
			break generating
		case next, ok := <-stream:
			if !ok {
				break generating
			}
			if next.err != nil {
				if !errors.As(next.err, &failure) {
					failure = upstreamError
				}
				break generating
			}
			pending.WriteString(next.text)
			if textLength(pending.String()) >= 2048 {
				if ok, err := flush(); err != nil || !ok {
					return err
				}
			} else if timerCh == nil {
				if timer == nil {
					timer = time.NewTimer(40 * time.Millisecond)
				} else {
					timer.Reset(40 * time.Millisecond)
				}
				timerCh = timer.C
			}
		case <-timerCh:
			if ok, err := flush(); err != nil || !ok {
				return err
			}
		}
	}
	if shutdown.Err() != nil {
		failure = generationInterrupted
	} else if errors.Is(ctx.Err(), context.DeadlineExceeded) {
		failure = upstreamTimeout
	}
	if t.webEnabled && failure == upstreamError {
		failure = problem(502, "WEB_TOOLS_FAILED", "联网请求失败。可重试或关闭联网后继续。")
	}
	if ok, err := flush(); err != nil || !ok {
		return err
	}
	writeCtx, stop := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer stop()
	_, err := transaction(writeCtx, db, pgx.TxOptions{}, func(tx pgx.Tx) (struct{}, error) {
		ok, err := lockGenerating(writeCtx, tx, t)
		if err == nil && ok {
			err = finishLocked(writeCtx, tx, t, failure)
		}
		return struct{}{}, err
	})
	return err
}

func persistWebEvent(ctx context.Context, db *pgxpool.Pool, t *turn, web object) error {
	if !t.webEnabled {
		return upstreamError
	}
	_, err := transaction(ctx, db, pgx.TxOptions{}, func(tx pgx.Tx) (struct{}, error) {
		var zero struct{}
		active, err := lockGenerating(ctx, tx, t)
		if err != nil || !active {
			return zero, err
		}
		if _, err = tx.Exec(ctx, "UPDATE conversation_messages SET web=$2 WHERE id=$1", t.AssistantID, web); err != nil {
			return zero, err
		}
		provider, _, _ := strings.Cut(t.modelID, "/")
		calls, _ := web["calls"].([]any)
		for _, raw := range calls {
			call, ok := raw.(map[string]any)
			if !ok {
				continue
			}
			id, action, status := textValue(call["id"]), textValue(call["action"]), textValue(call["status"])
			if !validText(id, 200) || !oneOf(action, "search", "read_link", "open_page", "find_in_page") ||
				!oneOf(status, "running", "completed", "failed") {
				continue
			}
			kind, code := "web_fetch", ""
			if action == "search" {
				kind = "web_search"
			}
			if status == "failed" {
				code = "WEB_TOOL_FAILED"
			}
			if err := writeStep(ctx, tx, t, executionStep{"web:" + id, kind, provider, t.modelID}, status, "", code); err != nil {
				return zero, err
			}
		}
		payload := t.event()
		payload["web"] = web
		return zero, appendEvent(ctx, tx, t.accountID, "message.web", payload)
	})
	return err
}

func RunConversationWorker(ctx context.Context, db *pgxpool.Pool) error {
	client, err := newRuntimeClient()
	if err != nil {
		return err
	}
	if client == nil {
		return fmt.Errorf("set LLM_RUNTIME_URL and RUNTIME_SERVICE_TOKEN to run the conversation worker")
	}
	if _, err := db.Exec(ctx, "SELECT 1 FROM conversation_turns LIMIT 0"); err != nil {
		return err
	}
	storage, err := newObjectStorage()
	if err != nil {
		return err
	}
	log.Print("Conversation worker started")
	titleDone := make(chan struct{})
	go func() {
		defer close(titleDone)
		runTitleWorker(ctx, db, client)
	}()
	defer func() { <-titleDone }()
	for ctx.Err() == nil {
		claimCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		claimed, err := claimTurn(claimCtx, db, client.timeout+30*time.Second)
		cancel()
		if err == nil && claimed.recovered {
			continue
		}
		if err == nil && claimed.turn != nil {
			err = generateTurn(ctx, db, client, storage, claimed.turn)
			if err == nil {
				continue
			}
		}
		if err != nil {
			log.Printf("conversation worker tick failed (%T)", err)
		}
		pause(ctx, 200*time.Millisecond)
	}
	return nil
}
