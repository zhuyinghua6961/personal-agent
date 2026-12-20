package backend

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"regexp"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/redis/go-redis/v9"
)

var (
	bearerToken     = regexp.MustCompile(`^[A-Za-z0-9._~+/-]+=*$`)
	authUnavailable = problem(503, "AUTH_UNAVAILABLE", "登录服务暂不可用，请稍后重试")
	badOrigin       = problem(403, "INVALID_ORIGIN", "请求来源无效")
)

const sessionCookie = "__Host-personal_agent"

type authenticator struct {
	db                                          *pgxpool.Pool
	redis                                       *redis.Client
	origin                                      string
	idle, absolute                              time.Duration
	mobileAccessLifetime, mobileRefreshLifetime time.Duration
	proxy                                       bool
}

type deviceSession struct {
	Account  string `json:"account"`
	Epoch    int64  `json:"epoch"`
	Deadline int64  `json:"deadline"`
}

func newAuthenticator(db *pgxpool.Pool) (*authenticator, error) {
	a := &authenticator{db: db, proxy: os.Getenv("ACCOUNT_TRUST_PROXY") == "true"}
	a.origin = os.Getenv("PUBLIC_USER_ORIGIN")
	u, err := trustedURL(a.origin, "127.0.0.1", "localhost", "::1")
	if err != nil || a.origin != u.Scheme+"://"+u.Host {
		return nil, fmt.Errorf("PUBLIC_USER_ORIGIN must be an origin without a trailing slash")
	}
	a.idle, err = time.ParseDuration(envDefault("SESSION_IDLE_TTL", "30m"))
	if err != nil || a.idle < time.Second {
		return nil, fmt.Errorf("invalid SESSION_IDLE_TTL")
	}
	a.absolute, err = time.ParseDuration(envDefault("SESSION_ABSOLUTE_TTL", "24h"))
	if err != nil || a.absolute < a.idle || a.absolute > 365*24*time.Hour {
		return nil, fmt.Errorf("invalid SESSION_ABSOLUTE_TTL")
	}
	a.mobileAccessLifetime, err = time.ParseDuration(envDefault("MOBILE_ACCESS_TTL", "1h"))
	if err != nil || a.mobileAccessLifetime < time.Second || a.mobileAccessLifetime > 24*time.Hour {
		return nil, fmt.Errorf("invalid MOBILE_ACCESS_TTL")
	}
	a.mobileRefreshLifetime, err = time.ParseDuration(envDefault("MOBILE_REFRESH_TTL", "720h"))
	if err != nil || a.mobileRefreshLifetime < a.mobileAccessLifetime || a.mobileRefreshLifetime > 365*24*time.Hour {
		return nil, fmt.Errorf("invalid MOBILE_REFRESH_TTL")
	}
	options, err := redis.ParseURL(os.Getenv("REDIS_URL"))
	if err != nil {
		return nil, fmt.Errorf("invalid REDIS_URL")
	}
	options.DialTimeout, options.ReadTimeout, options.WriteTimeout = 2*time.Second, 2*time.Second, 2*time.Second
	options.MaxRetries = -1
	a.redis = redis.NewClient(options)
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if err := a.redis.Ping(ctx).Err(); err != nil {
		a.redis.Close()
		return nil, authUnavailable
	}
	return a, nil
}

func (a *authenticator) requestOrigin(req *http.Request) string {
	scheme := "http"
	if req.TLS != nil || (a.proxy && req.Header.Get("X-Forwarded-Proto") == "https") {
		scheme = "https"
	}
	return scheme + "://" + req.Host
}

func (a *authenticator) checkTargetOrigin(req *http.Request) error {
	if a.requestOrigin(req) != a.origin {
		return badOrigin
	}
	return nil
}

func (a *authenticator) checkOrigin(req *http.Request) error {
	if err := a.checkTargetOrigin(req); err != nil {
		return err
	}
	if oneOf(req.Method, http.MethodGet, http.MethodHead) {
		return nil
	}
	values := req.Header.Values("Origin")
	if len(values) != 1 || values[0] != a.origin {
		return badOrigin
	}
	return nil
}

func randomToken() (string, error) {
	var bytes [32]byte
	if _, err := rand.Read(bytes[:]); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(bytes[:]), nil
}

func validToken(value string) bool {
	return len(value) == 43 && base64url.MatchString(value)
}

func redisKey(scope, token string) string {
	hash := sha256.Sum256([]byte(token))
	return "personal-agent:" + scope + ":" + hex.EncodeToString(hash[:])
}

func (a *authenticator) loadAccount(ctx context.Context, session deviceSession) (account, error) {
	var epoch int64
	var current account
	row := a.db.QueryRow(ctx, "SELECT "+accountColumns+", session_epoch FROM accounts WHERE id=$1", session.Account)
	current, err := scanAccountWith(row, &epoch)
	if errors.Is(err, pgx.ErrNoRows) {
		return account{}, unauthenticated
	}
	if err != nil {
		return account{}, err
	}
	if current.Status != "active" {
		return account{}, problem(403, "ACCOUNT_SUSPENDED", "当前账号已停用")
	}
	if epoch != session.Epoch {
		return account{}, unauthenticated
	}
	current.sessionEpoch = epoch
	return current, nil
}

func (a *authenticator) authenticate(req *http.Request, admin bool) (account, string, error) {
	cookie, err := req.Cookie(sessionCookie)
	if err != nil || !validToken(cookie.Value) {
		return account{}, "", unauthenticated
	}
	key := redisKey("session", cookie.Value)
	raw, err := a.redis.Get(req.Context(), key).Bytes()
	if errors.Is(err, redis.Nil) {
		return account{}, "", unauthenticated
	}
	if err != nil {
		return account{}, "", authUnavailable
	}
	var session deviceSession
	if json.Unmarshal(raw, &session) != nil || session.Deadline <= time.Now().UnixMilli() {
		return account{}, "", unauthenticated
	}
	current, err := a.loadAccount(req.Context(), session)
	if err == nil && admin && !oneOf(current.Role, "owner", "operator") {
		return account{}, "", forbidden
	}
	return current, key, err
}

func (a *authenticator) monitorStream(r *request, roles ...string) func() {
	ctx, cancel := context.WithCancel(r.Context())
	req := r.Request.WithContext(ctx)
	r.Request = req
	go func() {
		defer cancel()
		ticker := time.NewTicker(time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				if a.isMobileBearerRequest(req, req.URL.EscapedPath()) {
					if _, err := a.authenticateMobile(req); err != nil {
						return
					}
					continue
				}
				current, _, err := a.authenticate(req, len(roles) > 0)
				if err != nil || len(roles) > 0 && !oneOf(current.Role, roles...) {
					return
				}
			}
		}
	}()
	return cancel
}

func (a *authenticator) createSession(r *request, session deviceSession) error {
	token, err := randomToken()
	if err != nil {
		return err
	}
	session.Deadline = time.Now().Add(a.absolute).UnixMilli()
	raw, err := json.Marshal(session)
	if err != nil {
		return err
	}
	if err := a.redis.Set(r.Context(), redisKey("session", token), raw, a.idle).Err(); err != nil {
		return authUnavailable
	}
	writeSessionCookie(r, token, int(a.absolute.Seconds()))
	return nil
}

func writeSessionCookie(r *request, value string, lifetime int) {
	http.SetCookie(r.ResponseWriter, &http.Cookie{Name: sessionCookie, Value: value, Path: "/", MaxAge: lifetime,
		HttpOnly: true, Secure: true, SameSite: http.SameSiteLaxMode})
}

var touchSession = redis.NewScript(`
	local session = redis.call('GET', KEYS[1])
	if not session then return 0 end
	local ttl = math.min(tonumber(ARGV[1]), cjson.decode(session).deadline - tonumber(ARGV[2]))
	if ttl <= 0 then return 0 end
	return redis.call('PEXPIRE', KEYS[1], ttl)
`)

func (a *authenticator) activity(r *request) error {
	if r.sessionKey == "" {
		return unauthenticated
	}
	ok, err := touchSession.Run(r.Context(), a.redis, []string{r.sessionKey}, a.idle.Milliseconds(), time.Now().UnixMilli()).Int()
	if err != nil {
		return authUnavailable
	}
	if ok != 1 {
		return unauthenticated
	}
	r.WriteHeader(http.StatusNoContent)
	return nil
}

func (a *authenticator) logout(r *request) error {
	if cookie, err := r.Cookie(sessionCookie); err == nil && validToken(cookie.Value) {
		if err := a.redis.Del(r.Context(), redisKey("session", cookie.Value)).Err(); err != nil {
			return authUnavailable
		}
	}
	writeSessionCookie(r, "", -1)
	r.WriteHeader(http.StatusNoContent)
	return nil
}

func clientIP(r *request, proxy bool) string {
	if proxy {
		if ip := net.ParseIP(r.Request.Header.Get("X-Real-IP")); ip != nil {
			return ip.String()
		}
	}
	host, _, _ := net.SplitHostPort(r.RemoteAddr)
	return host
}
