package backend

import (
	"context"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"personal-agent/backend-go/internal/timeouts"
)

func agentTraceStatus(ctx context.Context, db database, turnID string) (string, error) {
	var status string
	err := db.QueryRow(ctx, "SELECT status FROM conversation_turns WHERE id=$1", turnID).Scan(&status)
	if errors.Is(err, pgx.ErrNoRows) {
		err = conversationMissing
	}
	return status, err
}

func (s *Service) listTurnAgentTrace(r *request) error {
	turnID := r.param("turnID")
	if !uuidPattern.MatchString(turnID) {
		return conversationMissing
	}
	limit, ok := pageLimit(r.query("limit"), 40, 3, false)
	if !ok {
		return conversationInvalid
	}
	var before *int64
	if cursor := r.query("before"); cursor != nil {
		id, ok := positiveID(*cursor)
		if !ok {
			return conversationInvalid
		}
		before = &id
	}
	ctx := r.Context()
	data, err := transaction(ctx, s.db, pgx.TxOptions{IsoLevel: pgx.RepeatableRead}, func(tx pgx.Tx) (object, error) {
		status, err := agentTraceStatus(ctx, tx, turnID)
		if err != nil {
			return nil, err
		}
		events, err := queryRows(ctx, tx, agentActivitySQL+
			" WHERE a.turn_id=$1 AND ($2::bigint IS NULL OR e.id<$2) ORDER BY e.id DESC LIMIT $3",
			scanAgentActivity, turnID, before, limit+1)
		if err != nil {
			return nil, err
		}
		out := page(events, limit, func(item agentActivity) string { return item.ID })
		out["lastActivityId"], out["running"] = "0", oneOf(status, "queued", "generating")
		if len(events) > 0 {
			out["lastActivityId"] = events[0].ID
		}
		return out, audit(ctx, tx, r.account.ID, r.id, "conversation_trace.agents.read", turnID, "success", nil, nil)
	})
	if err != nil {
		return err
	}
	return r.json(200, data)
}

func (s *Service) streamTurnAgentTrace(r *request) error {
	turnID := r.URL.Query().Get("turnId")
	if !uuidPattern.MatchString(turnID) {
		return conversationMissing
	}
	cursor := r.URL.Query().Get("after")
	if values := r.Request.Header.Values("Last-Event-ID"); len(values) > 0 {
		cursor = strings.Join(values, ", ")
	}
	if cursor == "" {
		cursor = "0"
	}
	after, err := strconv.ParseInt(cursor, 10, 64)
	if err != nil || len(cursor) > 19 || !digits.MatchString(cursor) {
		return conversationInvalid
	}
	defer s.auth.monitorStream(r, "owner")()
	ctx := r.Context()
	err = pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		if _, err := agentTraceStatus(ctx, tx, turnID); err != nil {
			return err
		}
		return audit(ctx, tx, r.account.ID, r.id, "conversation_trace.agents.subscribe", turnID, "success", nil, nil)
	})
	if err != nil {
		return err
	}
	controller := r.startSSE()
	if r.writeSSE(controller, ": connected\n\n") != nil || r.head {
		return nil
	}
	heartbeat := time.Now().Add(timeouts.Current().Heartbeat())
	for ctx.Err() == nil {
		events, closed, err := s.turnAgentActivity(ctx, turnID, after)
		if err != nil {
			return nil
		}
		for _, item := range events {
			data, err := marshalJSON(item)
			if err != nil || r.writeSSE(controller, fmt.Sprintf("id: %s\nevent: agent.activity\ndata: %s\n\n", item.ID, data)) != nil {
				return nil
			}
			after = item.Cursor
		}
		if len(events) == 100 {
			continue
		}
		if closed {
			_ = r.writeSSE(controller, "event: turn.closed\ndata: {}\n\n")
			return nil
		}
		if time.Now().After(heartbeat) {
			if r.writeSSE(controller, ": heartbeat\n\n") != nil {
				return nil
			}
			heartbeat = time.Now().Add(timeouts.Current().Heartbeat())
		}
		if !pause(ctx, 250*time.Millisecond) {
			return nil
		}
	}
	return nil
}

func (s *Service) turnAgentActivity(ctx context.Context, turnID string, after int64) ([]agentActivity, bool, error) {
	type batch struct {
		items  []agentActivity
		closed bool
	}
	state, err := transaction(ctx, s.db, snapshot, func(tx pgx.Tx) (batch, error) {
		status, err := agentTraceStatus(ctx, tx, turnID)
		if err != nil {
			return batch{}, err
		}
		items, err := queryRows(ctx, tx, agentActivitySQL+" WHERE a.turn_id=$1 AND e.id>$2 ORDER BY e.id LIMIT 100",
			scanAgentActivity, turnID, after)
		return batch{items, !oneOf(status, "queued", "generating")}, err
	})
	return state.items, state.closed, err
}
