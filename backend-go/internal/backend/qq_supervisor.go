package backend

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"log"
	"os"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"personal-agent/backend-go/internal/im"
)

type managedQQBinding struct {
	createdAt           time.Time
	id                  uuid.UUID
	owner, appID, model string
	revision            int64
	encrypted           []byte
}

type qqProcess struct {
	revision int64
	stop     context.CancelFunc
	done     <-chan struct{}
}

// MaintainQQ starts workers for enabled account bindings and reconciles changes.
func (s *Service) MaintainQQ(ctx context.Context) {
	if s.qq == nil || s.runtime == nil {
		return
	}
	ticker := time.NewTicker(2 * time.Second)
	defer ticker.Stop()
	running := make(map[uuid.UUID]qqProcess)
	defer func() {
		for _, process := range running {
			process.stop()
		}
		for _, process := range running {
			<-process.done
		}
	}()
	for ctx.Err() == nil {
		bindings, err := s.activeQQBindings(ctx)
		if err != nil {
			if ctx.Err() == nil {
				log.Printf("QQ binding reconciliation failed (%T)", err)
			}
		} else {
			for id, process := range running {
				if binding, ok := bindings[id]; !ok || binding.revision != process.revision {
					process.stop()
				}
				select {
				case <-process.done:
					delete(running, id)
				default:
				}
			}
			for id, binding := range bindings {
				if _, active := running[id]; active {
					continue
				}
				child, stop := context.WithCancel(ctx)
				done := make(chan struct{})
				running[id] = qqProcess{binding.revision, stop, done}
				go func() {
					defer close(done)
					s.runQQBinding(child, binding)
				}()
			}
		}
		select {
		case <-ctx.Done():
		case <-ticker.C:
		}
	}
}

func (s *Service) activeQQBindings(ctx context.Context) (map[uuid.UUID]managedQQBinding, error) {
	query, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()
	rows, err := s.db.Query(query, `SELECT q.id,q.account_id,q.app_id,q.model_id,q.revision,q.credentials,q.created_at
		FROM qq_bindings q JOIN accounts a ON a.id=q.account_id WHERE q.enabled AND a.status='active'`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	bindings := make(map[uuid.UUID]managedQQBinding)
	for rows.Next() {
		var binding managedQQBinding
		if err := rows.Scan(&binding.id, &binding.owner, &binding.appID, &binding.model, &binding.revision, &binding.encrypted, &binding.createdAt); err != nil {
			return nil, err
		}
		bindings[binding.id] = binding
	}
	return bindings, rows.Err()
}

var qqInactive = errors.New("QQ binding is no longer active")

// Lock the binding before any model or QQ call so a pause, rotation or delete
// cannot commit while an older revision is still starting external work.
func (binding managedQQBinding) check(ctx context.Context, tx pgx.Tx) error {
	var found int
	err := tx.QueryRow(ctx, `SELECT 1 FROM qq_bindings q JOIN accounts a ON a.id=q.account_id
		WHERE q.id=$1 AND q.revision=$2 AND q.enabled AND a.status='active'
		FOR SHARE OF q,a`, binding.id, binding.revision).Scan(&found)
	if errors.Is(err, pgx.ErrNoRows) {
		return qqInactive
	}
	return err
}

func (s *Service) runQQBinding(ctx context.Context, binding managedQQBinding) {
	if err := s.serveQQBinding(ctx, binding); err != nil && ctx.Err() == nil && !errors.Is(err, qqInactive) {
		log.Printf("QQ binding %s stopped (%T)", binding.id, err)
	}
}

func (s *Service) serveQQBinding(ctx context.Context, binding managedQQBinding) error {
	credentials, err := s.qq.open(binding.owner, binding.id.String(), binding.encrypted)
	if err != nil {
		return err
	}
	defer clear(credentials.MemoryKey)
	connection, err := s.qq.connect(binding.appID, credentials.Secret)
	if err != nil {
		return err
	}
	var broker string
	if os.Getenv("CONVERSATION_DISPATCH_MODE") == "rabbitmq" {
		broker = os.Getenv("RABBITMQ_URL")
	}
	provider, _, _ := strings.Cut(binding.model, "/")
	notice := fmt.Sprintf("本机器人处理你发给它的 QQ 单聊和群 @ 文本。近期消息保留 7 天，明确保存的主题会继续保留，直到删除或撤销。回复由 %s 供应商的 %s 模型生成。群回复及群记忆会在原群公开。发送 /撤销 可停止处理并删除相关本地数据。", provider, binding.model)
	store, err := im.NewStore(s.db, im.Settings{
		Instance: binding.id, Key: credentials.MemoryKey, AppID: binding.appID, Owner: binding.owner,
		RabbitURL: broker, Notice: notice, NoticeVersion: fmt.Sprintf("v1-%x", sha256.Sum256([]byte(notice)))[:23],
		Check: binding.check, AcceptAfter: binding.createdAt,
		PrepareAnswer: func(ctx context.Context, tx pgx.Tx, job string, deadline time.Time) (*string, error) {
			phase, err := newBillingPhase(ctx, tx, binding.owner, true)
			if err != nil || phase == "" {
				return nil, err
			}
			version, err := activeVersion(ctx, tx)
			if err != nil {
				return nil, err
			}
			return version, registerMeteredRequest(ctx, tx, "qq", job, binding.owner, binding.model, phase, nil, version, &deadline)
		},
		FinishAnswer: func(ctx context.Context, tx pgx.Tx, job string, delivered bool, reason string) error {
			outcome := "failed"
			if delivered {
				outcome = "delivered"
			}
			return markBillingDelivery(ctx, tx, "qq", job, outcome, reason)
		},
	})
	if err != nil {
		return err
	}
	generate, err := s.qqGenerator(binding.model)
	if err != nil {
		return err
	}
	lockKey := "managed-qq:" + binding.id.String()
	// Keep leadership on its own connection so many bots do not exhaust the API pool.
	config := s.db.Config().ConnConfig
	lock, err := pgx.ConnectConfig(ctx, config)
	if err != nil {
		return err
	}
	defer func() {
		shutdown, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		_ = lock.Close(shutdown)
	}()
	var elected bool
	if err := lock.QueryRow(ctx, "SELECT pg_try_advisory_lock(hashtextextended($1,0))", lockKey).Scan(&elected); err != nil || !elected {
		return err
	}
	if err := store.Initialize(ctx); err != nil {
		return err
	}
	worker, stop := context.WithCancel(ctx)
	defer stop()
	statusEvents := make(chan bool, 1)
	setStatus := func(connected bool) {
		select {
		case <-statusEvents:
		default:
		}
		statusEvents <- connected
	}
	jobsDone, socketDone := make(chan struct{}), make(chan struct{})
	go func() { defer close(jobsDone); store.Run(worker, generate, connection.Send) }()
	go func() { defer close(socketDone); connection.Run(worker, store.Ingest, setStatus) }()
	defer func() {
		stop()
		<-jobsDone
		<-socketDone
	}()
	ticker := time.NewTicker(10 * time.Second)
	defer ticker.Stop()
	connected := false
	for {
		select {
		case <-worker.Done():
			return nil
		case <-socketDone:
			return nil
		case connected = <-statusEvents:
		case <-ticker.C:
		}
		heartbeat, cancel := context.WithTimeout(worker, 4*time.Second)
		_, err := lock.Exec(heartbeat, "SELECT 1")
		if err == nil {
			span := 0
			if connected {
				span = 25
			}
			// The lease distinguishes a connected worker from a stopped process.
			_, err = s.db.Exec(heartbeat, `INSERT INTO qq_connection_status(binding_id,revision,connected_until)
				SELECT id,revision,clock_timestamp()+make_interval(secs=>$3)
				FROM qq_bindings WHERE id=$1 AND revision=$2 AND enabled
				ON CONFLICT (binding_id) DO UPDATE SET revision=EXCLUDED.revision,connected_until=EXCLUDED.connected_until
				WHERE qq_connection_status.revision<=EXCLUDED.revision`, binding.id, binding.revision, span)
		}
		cancel()
		if err != nil {
			return err
		}
	}
}
