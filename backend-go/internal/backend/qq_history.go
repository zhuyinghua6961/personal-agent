package backend

import (
	"context"
	"errors"
	"strconv"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"personal-agent/backend-go/internal/im"
)

type qqSession struct {
	ID        string     `json:"id"`
	Kind      string     `json:"kind"`
	UpdatedAt *time.Time `json:"updatedAt"`
}

func (s *Service) listQQSessions(r *request) error {
	var after *string
	if raw := r.query("after"); raw != nil {
		if !uuidPattern.MatchString(*raw) {
			return invalid("无效的 QQ 会话游标。")
		}
		after = raw
	}
	const pageSize = 50
	sessions, err := queryRows(r.Context(), s.db, `SELECT c.id,c.kind,h.activity_at
		FROM qq_bindings q JOIN im_instances i ON i.id=q.id AND i.owner_account_id=q.account_id
		JOIN im_chats c ON c.instance_id=i.id
		CROSS JOIN LATERAL (
			SELECT max(e.expires_at - interval '7 days') AS activity_at
			FROM im_events e JOIN im_jobs j ON j.chat_id=e.chat_id AND j.trigger_position=e.position
			WHERE e.chat_id=c.id AND j.kind='chat' AND e.expires_at>clock_timestamp()
		) h
		WHERE q.account_id=$1 AND ($2::uuid IS NULL OR c.id>$2)
			AND (h.activity_at IS NOT NULL OR EXISTS (SELECT 1 FROM im_consents a WHERE a.chat_id=c.id AND a.granted))
		ORDER BY c.id LIMIT $3`, func(row rowScanner) (qqSession, error) {
		var item qqSession
		err := row.Scan(&item.ID, &item.Kind, &item.UpdatedAt)
		return item, err
	}, r.account.ID, after, pageSize+1)
	if err != nil {
		return err
	}
	var next *string
	if len(sessions) > pageSize {
		sessions = sessions[:pageSize]
		next = &sessions[pageSize-1].ID
	}
	return r.json(200, object{"sessions": sessions, "next": next})
}

func (s *Service) readQQSession(r *request) error {
	id := r.param("id")
	if !uuidPattern.MatchString(id) {
		return notFound
	}
	var before *int64
	if raw := r.query("before"); raw != nil {
		position, err := strconv.ParseInt(*raw, 10, 64)
		if err != nil || position < 1 {
			return invalid("无效的 QQ 消息游标。")
		}
		before = &position
	}
	if s.qq == nil {
		return problem(503, "QQ_UNAVAILABLE", "当前部署尚未启用 QQ 接入。")
	}
	history, err := transaction(r.Context(), s.db, pgx.TxOptions{}, func(tx pgx.Tx) (im.WebHistory, error) {
		return s.readOwnedQQHistory(r.Context(), tx, r.account.ID, id, before)
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return notFound
	}
	if err != nil {
		return err
	}
	return r.json(200, history)
}

func (s *Service) readOwnedQQHistory(ctx context.Context, tx pgx.Tx, owner, chat string, before *int64) (im.WebHistory, error) {
	store, err := s.ownedQQStore(ctx, tx, owner, chat)
	if err != nil {
		return im.WebHistory{}, err
	}
	return store.ReadWebHistory(ctx, tx, chat, before)
}

func (s *Service) ownedQQStore(ctx context.Context, tx pgx.Tx, owner, chat string) (*im.Store, error) {
	var id uuid.UUID
	var appID string
	var sealed []byte
	err := tx.QueryRow(ctx, `SELECT q.id,q.app_id,q.credentials FROM qq_bindings q
		JOIN im_instances i ON i.id=q.id AND i.owner_account_id=q.account_id
		JOIN im_chats c ON c.instance_id=i.id
		WHERE q.account_id=$1 AND c.id=$2 FOR SHARE OF q`, owner, chat).Scan(&id, &appID, &sealed)
	if err != nil {
		return nil, err
	}
	credentials, err := s.qq.open(owner, id.String(), sealed)
	if err != nil {
		return nil, err
	}
	defer clear(credentials.MemoryKey)
	return im.NewStore(s.db, im.Settings{
		Instance: id, AppID: appID, Owner: owner, Key: credentials.MemoryKey, Notice: "QQ", NoticeVersion: "v1",
	})
}
