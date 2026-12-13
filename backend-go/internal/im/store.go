package im

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"personal-agent/backend-go/internal/messaging"
	"personal-agent/backend-go/internal/timeouts"
)

const (
	retention   = 7 * 24 * time.Hour
	replyWindow = 59 * time.Minute
)

type Attachment struct{ URL, Name, MIME string }

type Event struct {
	Kind, Peer, Sender, ID, Role, Text string
	At                                 time.Time
	Images                             []string
	Attachments                        []Attachment
}

type Reply struct {
	Kind, Peer, EventID, Text string
	Sequence                  int
}

type Input struct {
	ModelVersion *string
	Owner        string
	Question     string
	Text         string
	ChatID       string
	JobID        string
	At           time.Time
	Images       []string
	Attachments  []Attachment
	ToolsAllowed bool
	Trace        func(Step)
	History      []string
	Memory       []string
}

type Settings struct {
	PrepareAnswer         func(context.Context, pgx.Tx, string, time.Time) (*string, error)
	FinishAnswer          func(context.Context, pgx.Tx, string, bool, string) error
	Owner                 string
	Check                 func(context.Context, pgx.Tx) error
	Instance              uuid.UUID
	AppID                 string
	Key                   []byte
	NoticeVersion, Notice string
	RabbitURL             string
	AcceptAfter           time.Time
}

type Store struct {
	db       *pgxpool.Pool
	settings Settings
	aead     cipher.AEAD
	hashKey  []byte
}

func NewStore(db *pgxpool.Pool, settings Settings) (*Store, error) {
	if settings.Instance == uuid.Nil || settings.AppID == "" || len(settings.Key) != 32 ||
		strings.TrimSpace(settings.Notice) == "" || len(settings.Notice) > 1100 ||
		len(settings.NoticeVersion) > 32 || len(strings.Fields(settings.NoticeVersion)) != 1 ||
		strings.TrimSpace(settings.NoticeVersion) != settings.NoticeVersion {
		return nil, errors.New("QQ instance, 32-byte key and privacy notice/version are required")
	}
	derive := func(label string) []byte {
		mac := hmac.New(sha256.New, settings.Key)
		mac.Write([]byte(label))
		mac.Write(settings.Instance[:])
		return mac.Sum(nil)
	}
	block, err := aes.NewCipher(derive("qq-content"))
	if err != nil {
		return nil, err
	}
	aead, err := cipher.NewGCMWithRandomNonce(block)
	if err != nil {
		return nil, err
	}
	settings.Key = nil
	return &Store{db: db, settings: settings, aead: aead, hashKey: derive("qq-identifiers")}, nil
}

func (s *Store) digest(scope, value string) []byte {
	mac := hmac.New(sha256.New, s.hashKey)
	mac.Write([]byte(scope))
	mac.Write([]byte{0})
	mac.Write([]byte(value))
	return mac.Sum(nil)
}

func (s *Store) seal(scope string, value any) ([]byte, error) {
	data, err := json.Marshal(value)
	if err != nil {
		return nil, err
	}
	return s.aead.Seal(nil, nil, data, []byte(scope)), nil
}

func (s *Store) open(scope string, data []byte, value any) error {
	plain, err := s.aead.Open(nil, nil, data, []byte(scope))
	if err != nil {
		return err
	}
	return json.Unmarshal(plain, value)
}

func (s *Store) Ingest(ctx context.Context, event Event) error {
	now := time.Now()
	event.Text = strings.TrimSpace(event.Text)
	if (event.Kind != "group" && event.Kind != "direct") ||
		event.Peer == "" || event.Sender == "" || event.ID == "" ||
		(event.Text == "" && len(event.Images) == 0 && len(event.Attachments) == 0) || len(event.Text) > 6000 || !utf8.ValidString(event.Text) ||
		event.At.After(now.Add(time.Minute)) || !event.At.After(now.Add(-replyWindow)) ||
		!event.At.After(s.settings.AcceptAfter) {
		return nil
	}
	command, arg, _ := strings.Cut(event.Text, " ")
	webControl := command == "/网页授权" || command == "/网页同意" || command == "/网页撤销"
	toolControl := command == "/工具授权" || command == "/工具同意" || command == "/工具撤销"
	control := toolControl || command == "/隐私" || command == "/同意" || command == "/撤销" || webControl
	return pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		if err := s.check(ctx, tx); err != nil {
			return err
		}
		chatID, err := s.lockChat(ctx, tx, event)
		if err != nil {
			return err
		}
		actor := s.digest(chatID+":sender", event.Sender)
		consent, err := readConsent(ctx, tx, chatID, actor)
		if err != nil {
			return err
		}
		if consent.at.IsZero() && (!control || webControl || toolControl) {
			// Register the participant before saving their first message. Web
			// viewing remains disabled until each participant opts in.
			consent = consentRecord{granted: true, version: s.settings.NoticeVersion, at: time.Unix(0, 0)}
			_, err = tx.Exec(ctx, `INSERT INTO im_consents(chat_id,sender_key,notice_version,granted,event_time)
				VALUES ($1,$2,$3,true,$4)`, chatID, actor, consent.version, consent.at)
			if err != nil {
				return err
			}
		}
		if !control && (!consent.granted || consent.version != s.settings.NoticeVersion || !event.At.After(consent.at)) {
			return nil
		}
		var position int64
		err = tx.QueryRow(ctx, `INSERT INTO im_events(chat_id,message_key,expires_at)
			VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING position`, chatID,
			s.digest(chatID+":event", event.ID), now.Add(retention)).Scan(&position)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		kind, state := "chat", "queued"
		var response string
		if control {
			kind, state = "control", "ready"
			if toolControl {
				response, err = s.toolConsent(ctx, tx, chatID, actor, event, consent, command, strings.TrimSpace(arg))
			} else if webControl {
				response, err = s.webConsent(ctx, tx, chatID, actor, event, consent, command, strings.TrimSpace(arg))
			} else {
				response, err = s.control(ctx, tx, chatID, actor, event, consent, command)
			}
			event.Text, event.Images, event.Attachments = "", nil, nil
		} else if isMemoryCommand(command) {
			kind, state = "memory", "ready"
			response, err = s.memoryCommand(ctx, tx, chatID, position, actor, event, command, strings.TrimSpace(arg))
			event.Text, event.Images, event.Attachments = "", nil, nil
		}
		if err != nil || (state == "ready" && response == "") {
			return err
		}
		jobID := uuid.NewString()
		request, err := s.seal(chatID+":"+jobID+":request", event)
		if err != nil {
			return err
		}
		var result []byte
		if response != "" {
			result, err = s.seal(chatID+":"+jobID+":response", response)
			if err != nil {
				return err
			}
		}
		_, err = tx.Exec(ctx, `INSERT INTO im_jobs(id,chat_id,trigger_position,kind,state,request,response,deadline)
			VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, jobID, chatID, position, kind, state, request, result,
			event.At.Add(replyWindow))
		if err != nil || s.settings.RabbitURL == "" {
			return err
		}
		return messaging.Enqueue(ctx, tx, messaging.QQTopic(s.settings.Instance), jobID)
	})
}

func (s *Store) lockChat(ctx context.Context, tx pgx.Tx, event Event) (string, error) {
	peer := s.digest(event.Kind+":peer", event.Peer)
	_, err := tx.Exec(ctx, `INSERT INTO im_chats(id,instance_id,kind,peer_key)
		VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`, uuid.New(), s.settings.Instance, event.Kind, peer)
	if err != nil {
		return "", err
	}
	var id string
	err = tx.QueryRow(ctx, `SELECT id FROM im_chats
		WHERE instance_id=$1 AND kind=$2 AND peer_key=$3 FOR UPDATE`,
		s.settings.Instance, event.Kind, peer).Scan(&id)
	return id, err
}

type consentRecord struct {
	granted      bool
	toolsGranted bool
	toolsAt      *time.Time
	version      string
	at           time.Time
}

func readConsent(ctx context.Context, tx pgx.Tx, chatID string, actor []byte) (consentRecord, error) {
	var result consentRecord
	err := tx.QueryRow(ctx, `SELECT granted,notice_version,event_time,tools_granted,tools_event_time FROM im_consents
		WHERE chat_id=$1 AND sender_key=$2`, chatID, actor).Scan(&result.granted, &result.version, &result.at, &result.toolsGranted, &result.toolsAt)
	if errors.Is(err, pgx.ErrNoRows) {
		err = nil
	}
	return result, err
}

func (s *Store) control(ctx context.Context, tx pgx.Tx, chatID string, actor []byte, event Event, saved consentRecord, command string) (string, error) {
	if command == "/隐私" {
		return s.settings.Notice + "\n绑定后可直接聊天。之前退出的用户可以发送 /同意 恢复。网页查看说明请发送 /网页授权。", nil
	}
	granted := command == "/同意"
	if granted {
		if saved.granted {
			return "可以直接发送消息开始聊天。", nil
		}
		if !event.At.After(saved.at) {
			return "", nil
		}
	}
	// A delayed revocation is conservative. A subsequent opt-in must be newer
	// than both the revocation and any previously seen consent event.
	_, err := tx.Exec(ctx, `INSERT INTO im_consents(chat_id,sender_key,notice_version,granted,event_time)
		VALUES ($1,$2,$3,$4,$5)
		ON CONFLICT (chat_id,sender_key) DO UPDATE SET notice_version=EXCLUDED.notice_version,
			granted=EXCLUDED.granted,event_time=EXCLUDED.event_time,
			web_granted=EXCLUDED.granted AND im_consents.web_granted,
			web_event_time=CASE WHEN EXCLUDED.granted THEN im_consents.web_event_time
				ELSE GREATEST(im_consents.web_event_time,EXCLUDED.event_time) END`, chatID,
		actor, s.settings.NoticeVersion, granted, maxTime(event.At, saved.at))
	if err != nil {
		return "", err
	}
	if granted {
		return "已恢复聊天。可以直接发送消息。", nil
	}
	// Conservatively invalidate all short-term context in this chat, including
	// assistant text that could have quoted the withdrawing sender.
	_, err = tx.Exec(ctx, "DELETE FROM im_jobs WHERE chat_id=$1", chatID)
	if err != nil {
		return "", err
	}
	_, err = tx.Exec(ctx, `DELETE FROM im_memory_topics t WHERE t.chat_id=$1 AND
		(t.author_key=$2 OR EXISTS (SELECT 1 FROM im_memory_revisions r
			WHERE r.chat_id=t.chat_id AND r.topic_id=t.id AND r.author_key=$2))`, chatID, actor)
	return "已停止处理你在本会话中的消息，并清除相关本地记忆。发送 /同意 可恢复聊天。", err
}

func maxTime(a, b time.Time) time.Time {
	if a.After(b) {
		return a
	}
	return b
}

func (s *Store) Prune(ctx context.Context) error {
	_, err := s.db.Exec(ctx, `DELETE FROM im_events e USING im_chats c
		WHERE c.id=e.chat_id AND c.instance_id=$1 AND e.expires_at<=clock_timestamp()`, s.settings.Instance)
	return err
}

// FenceRestore discards work restored from a backup before connecting to QQ.
// An independently maintained deletion ledger must be replayed before calling it.
func (s *Store) FenceRestore(ctx context.Context) error {
	if s.settings.AcceptAfter.IsZero() {
		return fmt.Errorf("QQ restore requires an acceptance floor")
	}
	return pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `UPDATE im_jobs j SET state='unknown',sending_since=NULL,response=NULL
			FROM im_chats c WHERE c.id=j.chat_id AND c.instance_id=$1
			AND j.state IN ('queued','ready','sending')`, s.settings.Instance); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, "UPDATE im_instances SET accept_after=$2 WHERE id=$1",
			s.settings.Instance, s.settings.AcceptAfter)
		return err
	})
}

// Activate owns the gateway connection for this instance and verifies that a
// restart uses the same key and bot. It returns a dedicated connection release.
func (s *Store) Activate(ctx context.Context) (func(), error) {
	conn, err := s.db.Acquire(ctx)
	if err != nil {
		return nil, err
	}
	key := "qq-worker:" + s.settings.Instance.String()
	var locked bool
	err = conn.QueryRow(ctx, "SELECT pg_try_advisory_lock(hashtextextended($1,0))", key).Scan(&locked)
	if err != nil {
		// The server may have acquired the lock before the query was interrupted.
		shutdown, cancel := context.WithTimeout(context.Background(), timeouts.Current().Control)
		defer cancel()
		_ = conn.Hijack().Close(shutdown)
		return nil, err
	}
	if !locked {
		conn.Release()
		return nil, errors.New("QQ instance already has an active gateway")
	}
	release := sync.OnceFunc(func() {
		shutdown, cancel := context.WithTimeout(context.Background(), timeouts.Current().Control)
		defer cancel()
		session := conn.Hijack()
		// Wait for PostgreSQL to release the lock before returning to a caller that may restart immediately.
		_, _ = session.Exec(shutdown, "SELECT pg_advisory_unlock(hashtextextended($1,0))", key)
		_ = session.Close(shutdown)
	})
	err = s.Initialize(ctx)
	if err != nil {
		release()
		return nil, err
	}
	return release, nil
}

// Initialize verifies the persisted bot identity and prepares its memory scope.
func (s *Store) Initialize(ctx context.Context) error {
	binding := s.digest("binding", s.settings.AppID)
	notice := s.digest("notice", s.settings.Notice)
	return pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		if err := s.check(ctx, tx); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, `INSERT INTO im_instances(id,binding_key,notice_key,notice_version,owner_account_id)
			VALUES ($1,$2,$3,$4,NULLIF($5,'')) ON CONFLICT DO NOTHING`, s.settings.Instance, binding, notice, s.settings.NoticeVersion, s.settings.Owner)
		if err != nil {
			return err
		}
		var priorBinding, priorNotice []byte
		var priorVersion string
		var priorOwner *string
		var floor *time.Time
		err = tx.QueryRow(ctx, `SELECT binding_key,notice_key,notice_version,accept_after,owner_account_id
			FROM im_instances WHERE id=$1 FOR UPDATE`, s.settings.Instance).Scan(&priorBinding, &priorNotice, &priorVersion, &floor, &priorOwner)
		if err != nil {
			return err
		}
		if !hmac.Equal(binding, priorBinding) || (priorOwner == nil && s.settings.Owner != "") ||
			(priorOwner != nil && *priorOwner != s.settings.Owner) {
			return errors.New("QQ bot or memory key differs from the instance binding")
		}
		if floor != nil {
			s.settings.AcceptAfter = maxTime(s.settings.AcceptAfter, *floor)
		}
		if priorVersion == s.settings.NoticeVersion {
			if !hmac.Equal(notice, priorNotice) {
				return errors.New("QQ_PRIVACY_VERSION must change with the privacy notice")
			}
			return nil
		}
		// Bind all earlier content to the notice under which it was collected.
		// A changed notice requires fresh opt-in and a clean conversation view.
		if _, err := tx.Exec(ctx, "DELETE FROM im_chats WHERE instance_id=$1", s.settings.Instance); err != nil {
			return err
		}
		s.settings.AcceptAfter = maxTime(s.settings.AcceptAfter, time.Now())
		_, err = tx.Exec(ctx, `UPDATE im_instances SET notice_key=$2,notice_version=$3,accept_after=$4 WHERE id=$1`,
			s.settings.Instance, notice, s.settings.NoticeVersion, s.settings.AcceptAfter)
		return err
	})
}

func (s *Store) check(ctx context.Context, tx pgx.Tx) error {
	if s.settings.Check == nil {
		return nil
	}
	return s.settings.Check(ctx, tx)
}
