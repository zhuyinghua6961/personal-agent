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
)

var generationInterrupted = problem(500, "GENERATION_INTERRUPTED", "Generation was interrupted")

func nextTurn(ctx context.Context, tx pgx.Tx, expired bool) (*turn, error) {
	filter := "WHERE t.status='queued' ORDER BY t.queued_at,t.id"
	if expired {
		filter = "WHERE t.status='generating' AND t.lease_expires_at<=clock_timestamp() ORDER BY t.lease_expires_at,t.id"
	}
	var t turn
	err := tx.QueryRow(ctx, `SELECT t.id,t.user_message_id,t.assistant_message_id,t.conversation_id,c.account_id,
		t.model_id,t.config_version_id,t.request_id FROM conversation_turns t JOIN conversations c ON c.id=t.conversation_id
		`+filter+" LIMIT 1 FOR UPDATE OF t SKIP LOCKED").
		Scan(&t.TurnID, &t.UserID, &t.AssistantID, &t.conversationID, &t.accountID, &t.modelID, &t.version, &t.requestID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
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
		_, err = tx.Exec(ctx, `UPDATE conversation_turns SET status='generating',
			lease_expires_at=clock_timestamp()+($2::double precision*interval '1 millisecond') WHERE id=$1`,
			t.TurnID, float64(lease.Milliseconds()))
		if err != nil {
			return claimed, err
		}
		claimed.turn = t
		return claimed, appendEvent(ctx, tx, t.accountID, "turn.started", t.event())
	})
}

func history(ctx context.Context, db *pgxpool.Pool, t *turn) ([]message, error) {
	rows, err := queryRows(ctx, db, `SELECT m.role,m.content FROM conversation_messages m JOIN conversation_turns t ON t.id=m.turn_id
		WHERE m.conversation_id=$1 AND (m.id=$2 OR t.status='completed')
		AND m.position<=(SELECT position FROM conversation_messages WHERE id=$2) ORDER BY m.position DESC LIMIT 49`,
		func(row rowScanner) (message, error) {
			var m message
			err := row.Scan(&m.Role, &m.Content)
			return m, err
		}, t.conversationID, t.UserID)
	if err != nil {
		return nil, err
	}
	messages := make([]message, 0, len(rows))
	for i := len(rows) - 1; i >= 0; i-- {
		if trim(rows[i].Content) != "" {
			messages = append(messages, rows[i])
		}
	}
	for len(messages) > 1 {
		data, _ := marshalJSON(chatInput{t.modelID, messages, t.version})
		if messages[0].Role != "assistant" && len(data) <= runtimeBodyLimit {
			break
		}
		remove := 1
		if messages[0].Role == "user" && messages[1].Role == "assistant" {
			remove++
		}
		messages = messages[remove:]
	}
	return messages, nil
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
		if _, err := tx.Exec(ctx, "UPDATE conversation_messages SET content=content||$2 WHERE id=$1", t.AssistantID, delta); err != nil {
			return false, err
		}
		payload := t.event()
		payload["text"] = delta
		return true, appendEvent(ctx, tx, t.accountID, "message.delta", payload)
	})
}

func finishLocked(ctx context.Context, tx pgx.Tx, t *turn, failure *apiError) error {
	status := "completed"
	if failure != nil {
		status = "failed"
	}
	if _, err := tx.Exec(ctx, "UPDATE conversation_turns SET status=$2,lease_expires_at=NULL WHERE id=$1", t.TurnID, status); err != nil {
		return err
	}
	at, err := touchConversation(ctx, tx, t.conversationID)
	if err != nil {
		return err
	}
	payload := t.event()
	payload["updatedAt"] = at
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

func generateTurn(shutdown context.Context, db *pgxpool.Pool, client *runtimeClient, t *turn) error {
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
		messages, err := history(ctx, db, t)
		if err == nil {
			var body io.ReadCloser
			body, err = client.stream(ctx, t.requestID, chatInput{t.modelID, messages, t.version})
			if err == nil {
				defer body.Close()
				err = readDeltas(body, func(text string) error {
					if text == "" {
						return nil
					}
					select {
					case stream <- result{text: text}:
						return nil
					case <-ctx.Done():
						return ctx.Err()
					}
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
	log.Print("Conversation worker started")
	for ctx.Err() == nil {
		claimCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		claimed, err := claimTurn(claimCtx, db, client.timeout+30*time.Second)
		cancel()
		if err == nil && claimed.recovered {
			continue
		}
		if err == nil && claimed.turn != nil {
			err = generateTurn(ctx, db, client, claimed.turn)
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
