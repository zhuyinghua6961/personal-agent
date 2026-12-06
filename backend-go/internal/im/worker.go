package im

import (
	"context"
	"encoding/hex"
	"errors"
	"fmt"
	"log"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
)

type Generate func(context.Context, Input) (string, error)
type Send func(context.Context, Reply) error

type job struct {
	id, chatID, kind, state string
	position                int64
	deadline                time.Time
	request, response       []byte
}

func (s *Store) Run(ctx context.Context, generate Generate, send Send) {
	poll := time.NewTicker(250 * time.Millisecond)
	defer poll.Stop()
	prune := time.NewTicker(time.Minute)
	defer prune.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-prune.C:
			if err := s.Prune(ctx); err != nil && ctx.Err() == nil {
				log.Printf("QQ retention sweep failed (%T)", err)
			}
		case <-poll.C:
			for attempt := 0; attempt < 16 && ctx.Err() == nil; attempt++ {
				worked, err := s.Step(ctx, generate, send)
				if err != nil {
					if ctx.Err() == nil {
						log.Printf("QQ job processing failed (%T)", err)
					}
					break
				}
				if !worked {
					break
				}
			}
		}
	}
}

// Step commits a send-attempt marker before making the external request. A
// process interrupted after that marker leaves a lease that expires as unknown.
func (s *Store) Step(ctx context.Context, generate Generate, send Send) (bool, error) {
	var current job
	err := pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		err := tx.QueryRow(ctx, `SELECT c.id
			FROM im_chats c
			CROSS JOIN LATERAL (
				SELECT state,sending_since,trigger_position FROM im_jobs
				WHERE chat_id=c.id AND state IN ('queued','ready','sending')
				ORDER BY trigger_position LIMIT 1
			) j
			WHERE c.instance_id=$1 AND
				(j.state<>'sending' OR j.sending_since<=clock_timestamp()-interval '30 seconds')
			ORDER BY j.trigger_position LIMIT 1 FOR UPDATE OF c SKIP LOCKED`, s.settings.Instance).Scan(&current.chatID)
		if err != nil {
			return err
		}
		// Read in a fresh snapshot after acquiring the chat lock. The initial
		// candidate scan can race with cancellation or revocation.
		var sendingSince *time.Time
		err = tx.QueryRow(ctx, `SELECT id,kind,state,trigger_position,deadline,request,response,sending_since
			FROM im_jobs WHERE chat_id=$1 AND state IN ('queued','ready','sending')
			ORDER BY trigger_position LIMIT 1`, current.chatID).
			Scan(&current.id, &current.kind, &current.state, &current.position, &current.deadline,
				&current.request, &current.response, &sendingSince)
		if err != nil {
			return err
		}
		if sendingSince != nil && time.Since(*sendingSince) < 30*time.Second {
			current.id = ""
			return nil
		}
		switch {
		case current.state == "sending":
			return setJobState(ctx, tx, current.id, "unknown")
		case !time.Now().Before(current.deadline):
			return setJobState(ctx, tx, current.id, "failed")
		case current.state == "ready":
			_, err := tx.Exec(ctx, `UPDATE im_jobs SET state='sending',sending_since=clock_timestamp()
				WHERE id=$1`, current.id)
			return err
		default:
			return s.generate(ctx, tx, current, generate)
		}
	})
	if errors.Is(err, pgx.ErrNoRows) && current.id == "" {
		return false, nil
	}
	if err != nil || current.state != "ready" || !time.Now().Before(current.deadline) {
		return current.id != "", err
	}
	return true, s.deliver(ctx, current, send)
}

func setJobState(ctx context.Context, tx pgx.Tx, id, state string) error {
	_, err := tx.Exec(ctx, `UPDATE im_jobs SET state=$2,sending_since=NULL,response=NULL WHERE id=$1`, id, state)
	return err
}

func (s *Store) generate(ctx context.Context, tx pgx.Tx, current job, generate Generate) error {
	var event Event
	if err := s.open(current.chatID+":"+current.id+":request", current.request, &event); err != nil {
		return err
	}
	history, err := s.history(ctx, tx, current)
	if err != nil {
		return err
	}
	memory, err := s.recall(ctx, tx, current.chatID, current.position, event.Text)
	if err != nil {
		return err
	}
	cutoff := earlierTime(time.Now().Add(25*time.Second), current.deadline.Add(-5*time.Second))
	generation, cancel := context.WithDeadline(ctx, cutoff)
	defer cancel()
	question := s.attributed(current.chatID, event)
	answer, err := generate(generation, Input{Question: question, History: history, Memory: memory})
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if err != nil || strings.TrimSpace(answer) == "" {
		answer = "这次暂时无法生成回复，请稍后再试。"
	}
	answer = limitReply(answer)
	data, err := s.seal(current.chatID+":"+current.id+":response", answer)
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, "UPDATE im_jobs SET state='ready',response=$2 WHERE id=$1", current.id, data)
	return err
}

func (s *Store) deliver(ctx context.Context, current job, send Send) error {
	return pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		var id string
		err := tx.QueryRow(ctx, "SELECT id FROM im_chats WHERE id=$1 FOR UPDATE", current.chatID).Scan(&id)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		var state string
		err = tx.QueryRow(ctx, "SELECT state FROM im_jobs WHERE chat_id=$1 AND id=$2", id, current.id).Scan(&state)
		if errors.Is(err, pgx.ErrNoRows) || (err == nil && state != "sending") {
			return nil
		}
		if err != nil {
			return err
		}
		if !time.Now().Before(current.deadline) {
			return setJobState(ctx, tx, current.id, "failed")
		}
		var event Event
		var answer string
		if err := s.open(id+":"+current.id+":request", current.request, &event); err != nil {
			return err
		}
		if err := s.open(id+":"+current.id+":response", current.response, &answer); err != nil {
			return err
		}
		outbound, cancel := context.WithDeadline(ctx, earlierTime(time.Now().Add(10*time.Second), current.deadline))
		defer cancel()
		err = send(outbound, Reply{Kind: event.Kind, Peer: event.Peer, EventID: event.ID, Text: answer})
		if errors.Is(err, ErrSendRejected) {
			return setJobState(ctx, tx, current.id, "failed")
		}
		if err != nil {
			return setJobState(ctx, tx, current.id, "unknown")
		}
		_, err = tx.Exec(ctx, `UPDATE im_jobs SET state='sent',sending_since=NULL,
			visible_position=CASE WHEN kind='chat' THEN nextval('im_visible_position') END WHERE id=$1`, current.id)
		return err
	})
}

var ErrSendRejected = errors.New("QQ rejected the reply")

func (s *Store) history(ctx context.Context, tx pgx.Tx, current job) ([]string, error) {
	rows, err := tx.Query(ctx, `SELECT id,direction,body FROM (
		SELECT j.id,'request' AS direction,j.request AS body,j.trigger_position AS position
		  FROM im_jobs j JOIN im_events e ON e.chat_id=j.chat_id AND e.position=j.trigger_position
		  WHERE j.chat_id=$1 AND j.kind='chat' AND j.trigger_position<$2 AND e.expires_at>clock_timestamp()
		UNION ALL
		SELECT j.id,'response',j.response,j.visible_position
		  FROM im_jobs j JOIN im_events e ON e.chat_id=j.chat_id AND e.position=j.trigger_position
		  WHERE j.chat_id=$1 AND j.kind='chat' AND j.visible_position<$2 AND e.expires_at>clock_timestamp()
	) timeline ORDER BY position DESC LIMIT 20`, current.chatID, current.position)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var entries []string
	for rows.Next() {
		var id, direction string
		var data []byte
		if err := rows.Scan(&id, &direction, &data); err != nil {
			return nil, err
		}
		scope := current.chatID + ":" + id + ":" + direction
		if direction == "response" {
			var answer string
			if err := s.open(scope, data, &answer); err != nil {
				return nil, err
			}
			entries = append(entries, "助手已回复 "+answer)
		} else {
			var event Event
			if err := s.open(scope, data, &event); err != nil {
				return nil, err
			}
			entries = append(entries, s.attributed(current.chatID, event))
		}
	}
	return entries, rows.Err()
}

func (s *Store) attributed(chatID string, event Event) string {
	name := "用户"
	if event.Kind == "group" {
		key := s.digest(chatID+":sender", event.Sender)
		name = "成员 " + hex.EncodeToString(key[:6])
	}
	return fmt.Sprintf("%s %s %s", name, event.At.UTC().Format(time.RFC3339), event.Text)
}

func earlierTime(a, b time.Time) time.Time {
	if a.Before(b) {
		return a
	}
	return b
}

func limitReply(value string) string {
	const maxBytes = 1500
	value = strings.TrimSpace(value)
	if len(value) <= maxBytes {
		return value
	}
	end := maxBytes - len("…")
	for !utf8.RuneStart(value[end]) {
		end--
	}
	return value[:end] + "…"
}
