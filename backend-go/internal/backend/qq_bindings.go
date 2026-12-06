package backend

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"personal-agent/backend-go/internal/im"
	"personal-agent/backend-go/internal/qqbot"
)

const qqBindingPath = "/v1/profile/im/qq"

type qqConnection interface {
	Verify(context.Context) error
	Run(context.Context, func(context.Context, im.Event) error, func(bool))
	Send(context.Context, im.Reply) error
}

type qqBindings struct {
	aead    cipher.AEAD
	connect func(string, string) (qqConnection, error)
}

func newQQBindings() (*qqBindings, error) {
	raw := os.Getenv("IM_CREDENTIAL_KEY")
	if raw == "" {
		return nil, nil
	}
	key, err := base64.StdEncoding.DecodeString(raw)
	if err != nil || len(key) != 32 {
		return nil, fmt.Errorf("IM_CREDENTIAL_KEY must be a base64-encoded 32-byte key")
	}
	defer clear(key)
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	aead, err := cipher.NewGCMWithRandomNonce(block)
	if err != nil {
		return nil, err
	}
	return &qqBindings{aead: aead, connect: func(appID, secret string) (qqConnection, error) {
		return qqbot.New(appID, secret)
	}}, nil
}

type qqBinding struct {
	ID       string `json:"id"`
	AppID    string `json:"appId"`
	ModelID  string `json:"modelId"`
	Enabled  bool   `json:"enabled"`
	Revision int64  `json:"revision"`
	Status   string `json:"status"`
}

type qqCredentials struct {
	Secret    string
	MemoryKey []byte
}

func (q *qqBindings) seal(accountID, bindingID string, credentials qqCredentials) ([]byte, error) {
	plain, err := json.Marshal(credentials)
	if err != nil {
		return nil, err
	}
	defer clear(plain)
	return q.aead.Seal(nil, nil, plain, []byte(accountID+"\x00"+bindingID)), nil
}

func (q *qqBindings) open(accountID, bindingID string, sealed []byte) (qqCredentials, error) {
	var credentials qqCredentials
	plain, err := q.aead.Open(nil, nil, sealed, []byte(accountID+"\x00"+bindingID))
	if err != nil {
		return credentials, err
	}
	defer clear(plain)
	return credentials, json.Unmarshal(plain, &credentials)
}

func (s *Service) qqRoutes(handle func(string, string, endpoint)) {
	handle("GET", qqBindingPath, s.getQQBinding)
	handle("PUT", qqBindingPath, s.saveQQBinding)
	handle("DELETE", qqBindingPath, s.removeQQBinding)
	handle("GET", qqBindingPath+"/sessions", s.listQQSessions)
	handle("GET", qqBindingPath+"/sessions/{id}", s.readQQSession)
}

func (s *Service) getQQBinding(r *request) error {
	var binding qqBinding
	err := s.db.QueryRow(r.Context(), `SELECT q.id,q.app_id,q.model_id,q.enabled,q.revision,
		CASE WHEN NOT enabled THEN 'paused'
		     WHEN c.connected_until > clock_timestamp() THEN 'connected' ELSE 'connecting' END
		FROM qq_bindings q LEFT JOIN qq_connection_status c ON c.binding_id=q.id AND c.revision=q.revision
		WHERE q.account_id=$1`, r.account.ID).
		Scan(&binding.ID, &binding.AppID, &binding.ModelID, &binding.Enabled, &binding.Revision, &binding.Status)
	available := s.qq != nil && s.runtime != nil
	if errors.Is(err, pgx.ErrNoRows) {
		return r.json(200, object{"available": available, "binding": nil})
	}
	if err != nil {
		return err
	}
	return r.json(200, object{"available": available, "binding": binding})
}

var qqBindingConflict = problem(409, "QQ_BINDING_CHANGED", "机器人配置已变更，请重新打开设置后再试。")

func (s *Service) saveQQBinding(r *request) error {
	if s.qq == nil || s.runtime == nil {
		return problem(503, "QQ_UNAVAILABLE", "当前部署尚未启用 QQ 接入。")
	}
	bad := invalid("请输入有效的 QQ 机器人配置。")
	body, err := r.body(2048, true, bad, bad)
	if err != nil {
		return err
	}
	if !allowedFields(body, "appId", "appSecret", "modelId", "enabled", "id", "revision") {
		return bad
	}
	appID, secret, model := trim(textValue(body["appId"])), trim(textValue(body["appSecret"])), textValue(body["modelId"])
	enabled, ok := body["enabled"].(bool)
	if !ok || !digits.MatchString(appID) || len(appID) > 40 || !modelIDPattern.MatchString(model) ||
		len(secret) > 256 || strings.ContainsAny(secret, "\x00\r\n \t") {
		return bad
	}
	if value, present := body["appSecret"]; present {
		if _, ok := value.(string); !ok || !wellFormedField(r.rawBody, "appSecret") {
			return bad
		}
	}
	id, existing := body["id"].(string)
	revision := integer(body["revision"], (1<<53)-1)
	if (existing && (!uuidPattern.MatchString(id) || revision == 0)) ||
		(!existing && (body["id"] != nil || body["revision"] != nil || secret == "")) {
		return bad
	}
	ctx := r.Context()
	accountID := r.account.ID
	var previous qqBinding
	if existing {
		err := s.db.QueryRow(ctx, "SELECT app_id,model_id,revision FROM qq_bindings WHERE account_id=$1 AND id=$2",
			accountID, id).Scan(&previous.AppID, &previous.ModelID, &previous.Revision)
		if errors.Is(err, pgx.ErrNoRows) || (err == nil && previous.Revision != revision) {
			return qqBindingConflict
		}
		if err != nil {
			return err
		}
		if previous.AppID != appID {
			return invalid("更换 AppID 前请先解除当前机器人绑定。")
		}
	}
	if !existing || previous.ModelID != model {
		version, err := s.models.active(ctx)
		if err != nil {
			return err
		}
		catalog, err := s.runtime.list(ctx, r.id, version)
		if err != nil {
			return err
		}
		valid := false
		for _, entry := range catalog {
			if entry.ID == model && entry.chatAvailable() {
				valid = true
				break
			}
		}
		if !valid {
			return invalid("请选择可用的回复模型。")
		}
	}
	if secret != "" {
		conn, err := s.qq.connect(appID, secret)
		if err != nil {
			return bad
		}
		probe, cancel := context.WithTimeout(ctx, 8*time.Second)
		err = conn.Verify(probe)
		cancel()
		if errors.Is(err, im.ErrSendRejected) {
			return invalid("QQ 拒绝了这组凭据，请检查 AppID 和 AppSecret。")
		}
		if err != nil {
			return problem(502, "QQ_VERIFY_FAILED", "暂时无法验证 QQ 凭据，请稍后再试。")
		}
	}
	err = pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		if !existing {
			id = uuid.NewString()
			key := make([]byte, 32)
			rand.Read(key)
			defer clear(key)
			sealed, err := s.qq.seal(accountID, id, qqCredentials{secret, key})
			if err != nil {
				return err
			}
			_, err = tx.Exec(ctx, `INSERT INTO qq_bindings(id,account_id,app_id,credentials,model_id,enabled)
				VALUES ($1,$2,$3,$4,$5,$6)`, id, accountID, appID, sealed, model, enabled)
			return err
		}
		var sealed, replacement []byte
		err := tx.QueryRow(ctx, `SELECT credentials FROM qq_bindings
			WHERE account_id=$1 AND id=$2 AND revision=$3 FOR UPDATE`, accountID, id, revision).Scan(&sealed)
		if errors.Is(err, pgx.ErrNoRows) {
			return qqBindingConflict
		}
		if err != nil {
			return err
		}
		if secret != "" {
			credentials, err := s.qq.open(accountID, id, sealed)
			if err != nil {
				return err
			}
			defer clear(credentials.MemoryKey)
			credentials.Secret = secret
			replacement, err = s.qq.seal(accountID, id, credentials)
			if err != nil {
				return err
			}
		}
		_, err = tx.Exec(ctx, `UPDATE qq_bindings SET credentials=COALESCE($2,credentials),
			model_id=$3,enabled=$4,revision=revision+1 WHERE id=$1`, id, replacement, model, enabled)
		if err != nil {
			return err
		}
		if !enabled || previous.ModelID != model {
			_, err = tx.Exec(ctx, `UPDATE im_jobs j SET state='unknown',sending_since=NULL,response=NULL
				FROM im_chats c WHERE c.id=j.chat_id AND c.instance_id=$1
				AND j.state IN ('queued','ready','sending')`, id)
		}
		return err
	})
	var duplicate *pgconn.PgError
	if errors.As(err, &duplicate) && duplicate.Code == "23505" {
		return problem(409, "QQ_ALREADY_BOUND", "此账号或 QQ 机器人已有绑定，请刷新设置。")
	}
	if err != nil {
		return err
	}
	return s.getQQBinding(r)
}

func (s *Service) removeQQBinding(r *request) error {
	bad := invalid("请选择要解除的 QQ 机器人绑定。")
	body, err := r.body(256, true, bad, bad)
	if err != nil {
		return err
	}
	id, revision := textValue(body["id"]), integer(body["revision"], (1<<53)-1)
	if !allowedFields(body, "id", "revision") || !uuidPattern.MatchString(id) || revision == 0 {
		return bad
	}
	err = pgx.BeginFunc(r.Context(), s.db, func(tx pgx.Tx) error {
		deleted, err := tx.Exec(r.Context(), "DELETE FROM qq_bindings WHERE account_id=$1 AND id=$2 AND revision=$3", r.account.ID, id, revision)
		if err != nil {
			return err
		}
		if deleted.RowsAffected() != 1 {
			return qqBindingConflict
		}
		if _, err := tx.Exec(r.Context(), `UPDATE model_calls m SET qq_account_id=NULL,qq_session_id=NULL
			FROM im_chats c WHERE m.qq_session_id=c.id AND c.instance_id=$1`, id); err != nil {
			return err
		}
		_, err = tx.Exec(r.Context(), "DELETE FROM im_instances WHERE id=$1 AND owner_account_id=$2", id, r.account.ID)
		return err
	})
	if err != nil {
		return err
	}
	return s.getQQBinding(r)
}
