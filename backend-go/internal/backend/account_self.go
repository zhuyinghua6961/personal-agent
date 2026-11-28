package backend

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"fmt"
	"log"
	"math/big"
	"net"
	"os"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

const selfRoot = "/v1/account/"
const loginRoot = "/internal/v1/account/login/"

var (
	usernameRule     = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._-]{2,63}$`)
	codeRule         = regexp.MustCompile(`^[0-9]{6}$`)
	passwordRule     = problem(400, "PASSWORD_POLICY", "密码需满足 12–128 个字符及身份服务的密码规则")
	accountDuplicate = problem(409, "ACCOUNT_DUPLICATE", "用户名或邮箱已被使用")
	invalidCode      = problem(400, "INVALID_CODE", "验证码错误或已过期")
	codeLimited      = problem(429, "CODE_RATE_LIMITED", "操作过于频繁，请稍后重试")
	noVerifiedEmail  = problem(400, "VERIFIED_EMAIL_REQUIRED", "账号需要已验证的邮箱")
)

type selfService struct {
	db          *pgxpool.Pool
	identity    *keycloakAdmin
	credentials credentialStore
	codeKey     []byte
	bridgeHash  [32]byte
	proxy       bool
	mailSlots   chan struct{}
}

func newSelfService(db *pgxpool.Pool, issuer string) (*selfService, error) {
	if !accountFeatureEnabled() {
		return nil, nil
	}
	key, err := base64.StdEncoding.DecodeString(os.Getenv("ACCOUNT_CODE_HMAC_KEY"))
	if err != nil || len(key) < 32 {
		return nil, fmt.Errorf("ACCOUNT_CODE_HMAC_KEY must contain at least 32 base64-encoded bytes")
	}
	token, err := required("ACCOUNT_KEYCLOAK_BRIDGE_TOKEN")
	if err != nil || len(token) < 32 || !bearerToken.MatchString(token) {
		return nil, fmt.Errorf("invalid ACCOUNT_KEYCLOAK_BRIDGE_TOKEN")
	}
	identity, err := newKeycloakAdmin(issuer)
	if err != nil {
		return nil, err
	}
	credentials, err := configuredCredentials()
	if err != nil {
		return nil, err
	}
	return &selfService{db: db, credentials: credentials, identity: identity, codeKey: key,
		bridgeHash: sha256.Sum256([]byte(token)), proxy: os.Getenv("ACCOUNT_TRUST_PROXY") == "true",
		mailSlots: make(chan struct{}, 16)}, nil
}

func publicAccountRoute(path, method string) bool {
	return method == "POST" && oneOf(path, selfRoot+"register/code", selfRoot+"register/confirm",
		selfRoot+"reset/code", selfRoot+"reset/confirm")
}

func (s *selfService) routes(handle func(string, string, endpoint)) {
	for _, purpose := range []string{"register", "reset", "change"} {
		handle("POST", selfRoot+purpose+"/code", s.issue(purpose))
		handle("POST", selfRoot+purpose+"/confirm", s.confirm(purpose))
	}
	handle("GET", selfRoot+"change/email", func(r *request) error {
		user, err := s.identity.userByID(r.Context(), r.account.ID)
		if err != nil {
			return err
		}
		if !user.Enabled || !user.EmailVerified || normalizeEmail(user.Email) == "" {
			return noVerifiedEmail
		}
		return r.json(200, object{"email": user.Email})
	})
	handle("POST", loginRoot+"code", s.bridge(s.issue("login")))
	handle("POST", loginRoot+"confirm", s.bridge(s.confirm("login")))
	handle("GET", "/v1/admin/mail-settings", ownerOnly(s.getMailSettings))
	handle("PUT", "/v1/admin/mail-settings", ownerOnly(s.saveMailSettings))
	handle("POST", "/v1/admin/mail-settings/test", ownerOnly(s.testMail))
}

func (s *selfService) bridge(next endpoint) endpoint {
	return func(r *request) error {
		r.ResponseWriter.Header().Set("Cache-Control", "no-store")
		value, _ := strings.CutPrefix(r.Request.Header.Get("Authorization"), "Bearer ")
		digest := sha256.Sum256([]byte(value))
		if subtle.ConstantTimeCompare(digest[:], s.bridgeHash[:]) != 1 {
			return unauthenticated
		}
		return next(r)
	}
}

func selfBody(r *request, fields ...string) (object, error) {
	invalidBody := invalid("请检查表单内容")
	body, err := r.body(8192, true, invalidBody, llmTooLarge)
	if err != nil {
		return nil, err
	}
	if !allowedFields(body, fields...) {
		return nil, invalidBody
	}
	return body, nil
}

func (s *selfService) digest(fields ...string) []byte {
	mac := hmac.New(sha256.New, s.codeKey)
	for _, field := range fields {
		_, _ = mac.Write([]byte(field))
		_, _ = mac.Write([]byte{0})
	}
	return mac.Sum(nil)
}

func (s *selfService) clientIP(r *request, purpose string) string {
	if purpose == "login" {
		if ip := net.ParseIP(r.Request.Header.Get("X-Account-Client-IP")); ip != nil {
			return ip.String()
		}
	} else if s.proxy {
		if ip := net.ParseIP(r.Request.Header.Get("X-Real-IP")); ip != nil {
			return ip.String()
		}
	}
	host, _, _ := net.SplitHostPort(r.RemoteAddr)
	return host
}

func useLimit(ctx context.Context, db database, scope string, key []byte, seconds, max int) error {
	var used int
	err := db.QueryRow(ctx, `INSERT INTO account_email_limits (scope,identifier,expires_at,used)
		VALUES ($1,$2,now()+make_interval(secs => $3),1)
		ON CONFLICT (scope,identifier) DO UPDATE
		SET used=CASE WHEN account_email_limits.expires_at<=now() THEN 1 ELSE account_email_limits.used+1 END,
		expires_at=CASE WHEN account_email_limits.expires_at<=now() THEN excluded.expires_at ELSE account_email_limits.expires_at END
		WHERE account_email_limits.expires_at<=now() OR account_email_limits.used < $4
		RETURNING used`, scope, key, seconds, max).Scan(&used)
	if errors.Is(err, pgx.ErrNoRows) {
		return codeLimited
	}
	return err
}

func (s *selfService) activeUser(ctx context.Context, user keycloakUser) (bool, error) {
	if user.ID == "" || !user.Enabled || !user.EmailVerified {
		return false, nil
	}
	var blocked bool
	err := s.db.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM accounts WHERE id=$1 AND status='suspended')
		OR EXISTS (SELECT 1 FROM account_session_revocations WHERE subject=$1 AND logout_pending)`, user.ID).Scan(&blocked)
	return !blocked, err
}

func (s *selfService) recipient(r *request, purpose string, body object) (string, keycloakUser, error) {
	ctx := r.Context()
	if purpose == "change" {
		user, err := s.identity.userByID(ctx, r.account.ID)
		if err != nil {
			return "", keycloakUser{}, err
		}
		email := normalizeEmail(user.Email)
		if !user.Enabled || !user.EmailVerified || email == "" {
			return "", keycloakUser{}, noVerifiedEmail
		}
		return email, user, nil
	}
	email := normalizeEmail(textValue(body["email"]))
	if email == "" {
		return "", keycloakUser{}, invalid("请输入有效的邮箱地址")
	}
	if purpose == "register" {
		return email, keycloakUser{}, nil
	}
	user, err := s.identity.userBy(ctx, "email", email)
	if err != nil {
		return "", keycloakUser{}, err
	}
	return email, user, nil
}

func (s *selfService) issue(purpose string) endpoint {
	return func(r *request) error {
		fields := []string{"email"}
		if purpose == "change" {
			fields = nil
		}
		body, err := selfBody(r, fields...)
		if err != nil {
			return err
		}
		ctx := r.Context()
		if err := useLimit(ctx, s.db, "send-ip", s.digest(s.clientIP(r, purpose)), 3600, 30); err != nil {
			return err
		}
		email, user, err := s.recipient(r, purpose, body)
		if err != nil {
			return err
		}
		id := s.digest("email", email)
		if err := useLimit(ctx, s.db, "cooldown:"+purpose, id, 60, 1); err != nil {
			r.ResponseWriter.Header().Set("Retry-After", "60")
			return err
		}
		if err := useLimit(ctx, s.db, "send-email", id, 3600, 12); err != nil {
			return err
		}
		mail, password, err := s.mailSender(ctx)
		if err != nil {
			return err
		}
		eligible := purpose == "register"
		if !eligible {
			eligible, err = s.activeUser(ctx, user)
			if err != nil {
				return err
			}
		}
		n, err := rand.Int(rand.Reader, big.NewInt(1_000_000))
		if err != nil {
			return err
		}
		code := fmt.Sprintf("%06d", n.Int64())
		digest := s.digest("code", purpose, email, user.ID, code)
		subject := user.ID
		if !eligible {
			subject = "-"
		}
		masked := oneOf(purpose, "login", "reset")
		select {
		case s.mailSlots <- struct{}{}:
		default:
			return mailUnavailable
		}
		release := true
		defer func() {
			if release {
				<-s.mailSlots
			}
		}()
		_, err = s.db.Exec(ctx, `INSERT INTO account_email_codes (purpose,recipient,subject,digest,expires_at)
			VALUES ($1,$2,$3,$4,now()+interval '5 minutes') ON CONFLICT (purpose,recipient)
			DO UPDATE SET subject=excluded.subject,digest=excluded.digest,expires_at=excluded.expires_at,attempts=0`,
			purpose, id, subject, digest)
		if err != nil {
			return err
		}
		send := func(ctx context.Context) error {
			if !eligible {
				return nil
			}
			labels := map[string]string{"register": "注册账号", "login": "登录", "change": "修改密码", "reset": "重置密码"}
			return mail.send(ctx, password, email, "Personal Agent "+labels[purpose]+"验证码",
				"验证码："+code+"\n验证码 5 分钟内有效，仅可使用一次。")
		}
		if masked {
			release = false
			go func() {
				defer func() { <-s.mailSlots }()
				if send(context.Background()) != nil {
					log.Print("account verification mail delivery failed")
				}
			}()
		} else if err := send(ctx); err != nil {
			return err
		}
		return r.json(202, object{"retryAfter": 60})
	}
}

func (s *selfService) consumeCode(ctx context.Context, purpose, email, subject, code string) error {
	accepted, err := transaction(ctx, s.db, pgx.TxOptions{}, func(tx pgx.Tx) (bool, error) {
		var digest []byte
		var stored string
		err := tx.QueryRow(ctx, `SELECT subject,digest FROM account_email_codes
			WHERE purpose=$1 AND recipient=$2 AND expires_at>now() AND attempts<5 FOR UPDATE`,
			purpose, s.digest("email", email)).Scan(&stored, &digest)
		if errors.Is(err, pgx.ErrNoRows) {
			return false, nil
		}
		if err != nil {
			return false, err
		}
		if stored != subject || !hmac.Equal(digest, s.digest("code", purpose, email, subject, code)) {
			_, err = tx.Exec(ctx, "UPDATE account_email_codes SET attempts=attempts+1 WHERE purpose=$1 AND recipient=$2",
				purpose, s.digest("email", email))
			return false, err
		}
		_, err = tx.Exec(ctx, "DELETE FROM account_email_codes WHERE purpose=$1 AND recipient=$2",
			purpose, s.digest("email", email))
		return true, err
	})
	if err != nil {
		return err
	}
	if !accepted {
		return invalidCode
	}
	return nil
}

func (s *selfService) confirm(purpose string) endpoint {
	return func(r *request) error {
		fields := []string{"email", "code", "username", "password"}
		body, err := selfBody(r, fields...)
		if err != nil {
			return err
		}
		code := textValue(body["code"])
		if !codeRule.MatchString(code) {
			return invalidCode
		}
		password := textValue(body["password"])
		if purpose != "login" && (!wellFormedField(r.rawBody, "password") ||
			utf8.RuneCountInString(password) < 12 || utf8.RuneCountInString(password) > 128 ||
			strings.TrimSpace(password) == "" || strings.ContainsAny(password, "\x00\r\n")) {
			return passwordRule
		}
		username := strings.ToLower(trim(textValue(body["username"])))
		if purpose == "register" && !usernameRule.MatchString(username) {
			return invalid("用户名需为 3–64 位字母、数字、点、下划线或连字符，并以字母或数字开头")
		}
		ctx := r.Context()
		if err := useLimit(ctx, s.db, "verify-ip", s.digest(s.clientIP(r, purpose)), 900, 90); err != nil {
			return err
		}
		email, user, err := s.recipient(r, purpose, body)
		if err != nil {
			return err
		}
		if err := s.consumeCode(ctx, purpose, email, user.ID, code); err != nil {
			return err
		}
		if purpose == "register" {
			if err := s.identity.create(ctx, username, email, password); err != nil {
				return err
			}
			return r.json(201, object{"registered": true})
		}
		active, err := s.activeUser(ctx, user)
		if err != nil {
			return err
		}
		if !active {
			return invalidCode
		}
		if purpose == "login" {
			return r.json(200, object{"subject": user.ID})
		}
		if err := s.updatePassword(ctx, user.ID, password); err != nil {
			return err
		}
		return r.json(200, object{"updated": true})
	}
}

func (s *selfService) updatePassword(ctx context.Context, subject, password string) error {
	tag, err := s.db.Exec(ctx, `INSERT INTO account_session_revocations (subject,issued_through,logout_pending,retry_at)
		VALUES ($1,0,true,now()+interval '1 minute') ON CONFLICT (subject) DO UPDATE
		SET logout_pending=true,retry_at=excluded.retry_at WHERE NOT account_session_revocations.logout_pending`, subject)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		return authUnavailable
	}
	// Finish even if the browser closes after the code has been consumed.
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 25*time.Second)
	defer cancel()
	if err := s.identity.setPassword(ctx, subject, password); err != nil {
		if errors.Is(err, passwordRule) {
			_, _ = s.db.Exec(ctx, "UPDATE account_session_revocations SET logout_pending=false WHERE subject=$1", subject)
		}
		return err
	}
	return s.finishLogout(ctx, s.db, subject)
}

func (s *selfService) finishLogout(ctx context.Context, db database, subject string) error {
	if err := s.identity.logout(ctx, subject); err != nil {
		return err
	}
	_, err := db.Exec(ctx, `UPDATE account_session_revocations SET logout_pending=false,
		issued_through=GREATEST(issued_through,floor(extract(epoch from clock_timestamp()))::bigint) WHERE subject=$1`, subject)
	return err
}

func (s *Service) MaintainAccountSelfService(ctx context.Context) {
	if s.self == nil {
		return
	}
	ticker := time.NewTicker(30 * time.Second)
	defer ticker.Stop()
	for {
		s.self.maintain(ctx)
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

func (s *selfService) maintain(ctx context.Context) {
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	_, _ = s.db.Exec(ctx, "DELETE FROM account_email_codes WHERE expires_at<=now()")
	_, _ = s.db.Exec(ctx, "DELETE FROM account_email_limits WHERE expires_at<=now()")
	_, err := transaction(ctx, s.db, pgx.TxOptions{}, func(tx pgx.Tx) (bool, error) {
		var subject string
		err := tx.QueryRow(ctx, `SELECT subject FROM account_session_revocations
			WHERE logout_pending AND retry_at<=now() ORDER BY retry_at LIMIT 1 FOR UPDATE SKIP LOCKED`).Scan(&subject)
		if errors.Is(err, pgx.ErrNoRows) {
			return false, nil
		}
		if err != nil {
			return false, err
		}
		if err := s.finishLogout(ctx, tx, subject); errors.Is(err, authUnavailable) {
			_, err = tx.Exec(ctx, "UPDATE account_session_revocations SET retry_at=now()+interval '1 minute' WHERE subject=$1", subject)
			return false, err
		} else {
			return err == nil, err
		}
	})
	if err != nil && ctx.Err() == nil {
		log.Print("account session maintenance failed")
	}
}
