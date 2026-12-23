package backend

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"personal-agent/backend-go/internal/mailclient"
	"personal-agent/backend-go/internal/prompts"

	"personal-agent/backend-go/internal/timeouts"
)

type database interface {
	Exec(context.Context, string, ...any) (pgconn.CommandTag, error)
	Query(context.Context, string, ...any) (pgx.Rows, error)
	QueryRow(context.Context, string, ...any) pgx.Row
}

type transactionalDatabase interface {
	database
	BeginTx(context.Context, pgx.TxOptions) (pgx.Tx, error)
}

func transaction[T any](ctx context.Context, db transactionalDatabase, options pgx.TxOptions, run func(pgx.Tx) (T, error)) (T, error) {
	var zero T
	tx, err := db.BeginTx(ctx, options)
	if err != nil {
		return zero, err
	}
	defer tx.Rollback(context.Background())
	result, err := run(tx)
	if err != nil {
		return zero, err
	}
	return result, tx.Commit(ctx)
}

var snapshot = pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly}

type rowScanner interface{ Scan(...any) error }

func queryRows[T any](ctx context.Context, db database, sql string, scan func(rowScanner) (T, error), args ...any) ([]T, error) {
	rows, err := db.Query(ctx, sql, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	items := make([]T, 0)
	for rows.Next() {
		item, err := scan(rows)
		if err != nil {
			return nil, err
		}
		items = append(items, item)
	}
	return items, rows.Err()
}

func marshalJSON(value any) ([]byte, error) {
	var b bytes.Buffer
	encoder := json.NewEncoder(&b)
	encoder.SetEscapeHTML(false)
	err := encoder.Encode(value)
	return bytes.TrimSuffix(b.Bytes(), []byte("\n")), err
}

type requestKey struct{}

func withRequest(req *http.Request, r *request) *http.Request {
	return req.WithContext(context.WithValue(req.Context(), requestKey{}, r))
}

type Service struct {
	sharing       conversationShareConfig
	billing       *billingConfig
	qqMediaReader func(context.Context, string, int) ([]byte, string, error)
	db            *pgxpool.Pool
	auth          *authenticator
	runtime       *runtimeClient
	models        *modelConfig
	self          *selfService
	storage       *objectStorage
	wordPreviews  wordPreviewCache
	prompts       prompts.Store
	qq            *qqBindings
	mailCreds     *credentialStore
	mailDialOpts  mailclient.DialOptions
}

func envDefault(name, fallback string) string {
	if s, ok := os.LookupEnv(name); ok {
		return s
	}
	return fallback
}

func required(name string) (string, error) {
	s := os.Getenv(name)
	if s == "" || s != trim(s) {
		return "", fmt.Errorf("%s must be set without surrounding whitespace", name)
	}
	return s, nil
}

func trustedURL(raw string, loopbacks ...string) (*url.URL, error) {
	u, err := url.Parse(raw)
	if err != nil || u.Hostname() == "" || u.User != nil || strings.Contains(raw, "#") ||
		!(u.Scheme == "https" || (u.Scheme == "http" && os.Getenv("NODE_ENV") != "production" && oneOf(u.Hostname(), loopbacks...))) {
		return nil, fmt.Errorf("invalid service URL")
	}
	return u, nil
}

func noRedirect(_ *http.Request, _ []*http.Request) error { return http.ErrUseLastResponse }

func OpenDB(ctx context.Context) (*pgxpool.Pool, error) {
	dsn, err := required("DATABASE_URL")
	if err != nil {
		return nil, err
	}
	cfg, err := pgxpool.ParseConfig(dsn)
	if err != nil {
		return nil, fmt.Errorf("invalid DATABASE_URL")
	}
	cfg.MaxConns = 10
	cfg.MaxConnIdleTime = timeouts.Current().HTTPIdle
	cfg.ConnConfig.ConnectTimeout = timeouts.Current().Control
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		return nil, err
	}
	if err := pool.Ping(ctx); err != nil {
		pool.Close()
		return nil, fmt.Errorf("PostgreSQL connection failed (%T)", err)
	}
	return pool, nil
}

func ListenAddress() (string, error) {
	port, err := strconv.Atoi(envDefault("PORT", "3000"))
	if err != nil || port < 1 || port > 65535 {
		return "", fmt.Errorf("PORT must be an integer between 1 and 65535")
	}
	return net.JoinHostPort(envDefault("HOST", "127.0.0.1"), strconv.Itoa(port)), nil
}

func NewService(db *pgxpool.Pool) (*Service, error) {
	if err := timeouts.Validate(); err != nil {
		return nil, err
	}
	if legacyFeature(featureScheduled) && !scheduledInfrastructure() {
		ctx, cancel := context.WithTimeout(context.Background(), timeouts.Current().Control)
		setting, err := readFeature(ctx, db, featureScheduled, false)
		cancel()
		if err != nil {
			return nil, err
		}
		if setting.Revision == 0 {
			return nil, fmt.Errorf("scheduled tasks require RABBITMQ_URL and CONVERSATION_DISPATCH_MODE=rabbitmq")
		}
	}
	qq, err := newQQBindings()
	if err != nil {
		return nil, err
	}
	billing, err := loadBillingConfig()
	if err != nil {
		return nil, err
	}
	storage, err := newObjectStorage()
	if err != nil {
		return nil, err
	}
	runtime, err := newRuntimeClient()
	if err != nil {
		return nil, err
	}
	models, err := newModelConfig(db, runtime)
	if err != nil {
		return nil, err
	}
	self, err := newSelfService(db)
	if err != nil {
		return nil, err
	}
	auth, err := newAuthenticator(db)
	if err != nil {
		return nil, err
	}
	sharing, err := loadConversationShareConfig(auth.origin)
	if err != nil {
		auth.redis.Close()
		return nil, err
	}
	store := prompts.Store{Redis: auth.redis}
	ctx, cancel := context.WithTimeout(context.Background(), timeouts.Current().Control)
	defer cancel()
	if err := ensureBillingDrainConfig(ctx, db, true); err != nil {
		auth.redis.Close()
		return nil, err
	}
	if billing != nil {
		var persisted *string
		if err := db.QueryRow(ctx, "SELECT (SELECT currency FROM billing_wallet_currency WHERE singleton)").Scan(&persisted); err != nil {
			auth.redis.Close()
			return nil, fmt.Errorf("read billing currency: %w", err)
		}
		if persisted != nil && *persisted != billing.currency {
			auth.redis.Close()
			return nil, fmt.Errorf("configured billing currency differs from stored wallet currency")
		}
	}
	if err := store.Bootstrap(ctx); err != nil {
		auth.redis.Close()
		return nil, fmt.Errorf("initialize prompts: %w", err)
	}
	var mailCreds *credentialStore
	if creds, err := configuredCredentials(); err == nil {
		mailCreds = &creds
	}
	return &Service{db: db, auth: auth, runtime: runtime, models: models, self: self, storage: storage, prompts: store, qq: qq, sharing: sharing, billing: billing, mailCreds: mailCreds}, nil
}

func (s *Service) Close() { _ = s.auth.redis.Close() }

func (s *Service) activePrompt(ctx context.Context) (string, error) {
	if s.prompts.Redis == nil {
		return prompts.DefaultVersion()
	}
	version, err := s.prompts.Current(ctx)
	if err != nil {
		return "", problem(503, "PROMPTS_UNAVAILABLE", "系统提示词暂不可用，请稍后重试。")
	}
	return version, nil
}
