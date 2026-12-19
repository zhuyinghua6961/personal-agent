package backend

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"fmt"
	"log"
	"math/big"
	"os"
	"regexp"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
)

const (
	selfRoot       = "/v1/account/"
	mobileSelfRoot = "/v1/mobile/account/"
)

var (
	usernameRule     = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._-]{2,63}$`)
	codeRule         = regexp.MustCompile(`^[0-9]{6}$`)
	passwordRule     = problem(400, "PASSWORD_POLICY", "密码需为 12–128 个字符")
	accountDuplicate = problem(409, "ACCOUNT_DUPLICATE", "用户名或邮箱已被使用")
	invalidCode      = problem(400, "INVALID_CODE", "邮箱验证码错误或已过期")
	codeLimited      = problem(429, "CODE_RATE_LIMITED", "操作过于频繁，请稍后重试")
	noVerifiedEmail  = problem(400, "VERIFIED_EMAIL_REQUIRED", "账号需要已验证的邮箱")
)

type selfService struct {
	db          *pgxpool.Pool
	credentials credentialStore
	codeKey     []byte
	proxy       bool
	mailSlots   chan struct{}
}

func newSelfService(db *pgxpool.Pool) (*selfService, error) {
	if !legacyFeature(featureAccounts) && os.Getenv("ACCOUNT_CODE_HMAC_KEY") == "" {
		return nil, nil
	}
	key, err := base64.StdEncoding.DecodeString(os.Getenv("ACCOUNT_CODE_HMAC_KEY"))
	if err != nil || len(key) < 32 {
		return nil, fmt.Errorf("ACCOUNT_CODE_HMAC_KEY must contain at least 32 base64-encoded bytes")
	}
	credentials, err := configuredCredentials()
	if err != nil {
		return nil, err
	}
	return &selfService{db: db, credentials: credentials, codeKey: key,
		proxy:     os.Getenv("ACCOUNT_TRUST_PROXY") == "true",
		mailSlots: make(chan struct{}, 16)}, nil
}

func publicAccountRoute(path, method string) bool {
	return method == "POST" && oneOf(path, selfRoot+"register/code", selfRoot+"register/confirm",
		selfRoot+"reset/code", selfRoot+"reset/confirm")
}

func mobilePublicAccountRoute(path, method string) bool {
	return method == "POST" && oneOf(path, mobileSelfRoot+"register/code", mobileSelfRoot+"register/confirm",
		mobileSelfRoot+"reset/code", mobileSelfRoot+"reset/confirm")
}

func (s *selfService) routes(handle func(string, string, endpoint)) {
	for _, purpose := range []string{"register", "reset", "change"} {
		handle("POST", selfRoot+purpose+"/code", s.issue(purpose))
		handle("POST", selfRoot+purpose+"/confirm", s.confirm(purpose))
	}
	for _, purpose := range []string{"register", "reset"} {
		handle("POST", mobileSelfRoot+purpose+"/code", s.issue(purpose))
		handle("POST", mobileSelfRoot+purpose+"/confirm", s.confirm(purpose))
	}
	handle("GET", selfRoot+"change/email", func(r *request) error {
		if err := requireFeature(r.Context(), s.db, featureAccounts, false, featureUnavailable); err != nil {
			return err
		}
		email, _, err := s.recipient(r, "change", nil)
		if err != nil {
			return err
		}
		return r.json(200, object{"email": email})
	})
	handle("GET", "/v1/admin/mail-settings", ownerOnly(s.getMailSettings))
	handle("PUT", "/v1/admin/mail-settings", ownerOnly(s.saveMailSettings))
	handle("POST", "/v1/admin/mail-settings/test", ownerOnly(s.testMail))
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

func (s *selfService) recipient(r *request, purpose string, body object) (string, string, error) {
	ctx := r.Context()
	if purpose == "change" {
		var email string
		err := s.db.QueryRow(ctx, "SELECT email FROM accounts WHERE id=$1 AND email_verified AND status='active'", r.account.ID).Scan(&email)
		if errors.Is(err, pgx.ErrNoRows) || err == nil && normalizeEmail(email) == "" {
			return "", "", noVerifiedEmail
		}
		return normalizeEmail(email), r.account.ID, err
	}
	email := normalizeEmail(textValue(body["email"]))
	if email == "" {
		return "", "", invalid("请输入有效的邮箱地址")
	}
	if purpose == "register" {
		return email, "", nil
	}
	var subject string
	err := s.db.QueryRow(ctx, `SELECT id FROM accounts WHERE lower(btrim(email))=$1 AND email_verified
		AND status='active' AND login_name IS NOT NULL`, email).Scan(&subject)
	if errors.Is(err, pgx.ErrNoRows) {
		err = nil
	}
	return email, subject, err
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
		if err := requireFeature(ctx, s.db, featureAccounts, false, featureUnavailable); err != nil {
			return err
		}
		if err := useLimit(ctx, s.db, "send-ip", s.digest(clientIP(r, s.proxy)), 3600, 30); err != nil {
			return err
		}
		email, subject, err := s.recipient(r, purpose, body)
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
		eligible := purpose == "register" || subject != ""
		n, err := rand.Int(rand.Reader, big.NewInt(1_000_000))
		if err != nil {
			return err
		}
		code := fmt.Sprintf("%06d", n.Int64())
		digest := s.digest("code", purpose, email, subject, code)
		if !eligible {
			subject = "-"
		}
		masked := purpose == "reset"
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
		err = pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
			setting, err := readFeature(ctx, tx, featureAccounts, true)
			if err != nil {
				return err
			}
			if !setting.Enabled {
				return featureUnavailable
			}
			_, err = tx.Exec(ctx, `INSERT INTO account_email_codes (purpose,recipient,subject,digest,expires_at,feature_revision)
				VALUES ($1,$2,$3,$4,now()+interval '5 minutes',$5) ON CONFLICT (purpose,recipient)
				DO UPDATE SET subject=excluded.subject,digest=excluded.digest,expires_at=excluded.expires_at,attempts=0,
					feature_revision=excluded.feature_revision`, purpose, id, subject, digest, setting.Revision)
			return err
		})
		if err != nil {
			return err
		}
		send := func(ctx context.Context) error {
			if !eligible {
				return nil
			}
			labels := map[string]string{"register": "注册账号", "change": "修改密码", "reset": "重置密码"}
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

// A bad attempt commits its attempt count. A valid code is consumed together with
// the account write so a transient write failure leaves the code available to retry.
func (s *selfService) consumeCode(ctx context.Context, tx pgx.Tx, revision int64, purpose, email, subject, code string) (bool, error) {
	recipient := s.digest("email", email)
	var digest []byte
	var stored string
	err := tx.QueryRow(ctx, `SELECT subject,digest FROM account_email_codes
		WHERE purpose=$1 AND recipient=$2 AND expires_at>now() AND attempts<5
		AND (feature_revision=$3 OR ($3=1 AND feature_revision=0)) FOR UPDATE`, purpose, recipient, revision).
		Scan(&stored, &digest)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if stored != subject || !hmac.Equal(digest, s.digest("code", purpose, email, subject, code)) {
		_, err = tx.Exec(ctx, "UPDATE account_email_codes SET attempts=attempts+1 WHERE purpose=$1 AND recipient=$2", purpose, recipient)
		return false, err
	}
	_, err = tx.Exec(ctx, "DELETE FROM account_email_codes WHERE purpose=$1 AND recipient=$2", purpose, recipient)
	return true, err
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
		if !wellFormedField(r.rawBody, "password") || !validNewPassword(password) {
			return passwordRule
		}
		username := strings.ToLower(trim(textValue(body["username"])))
		if purpose == "register" && !usernameRule.MatchString(username) {
			return invalid("用户名需为 3–64 位字母、数字、点、下划线或连字符，并以字母或数字开头")
		}
		ctx := r.Context()
		if err := requireFeature(ctx, s.db, featureAccounts, false, featureUnavailable); err != nil {
			return err
		}
		if err := useLimit(ctx, s.db, "verify-ip", s.digest(clientIP(r, s.proxy)), 900, 90); err != nil {
			return err
		}
		email, subject, err := s.recipient(r, purpose, body)
		if err != nil {
			return err
		}
		accepted, err := transaction(ctx, s.db, pgx.TxOptions{}, func(tx pgx.Tx) (bool, error) {
			setting, err := readFeature(ctx, tx, featureAccounts, true)
			if err != nil {
				return false, err
			}
			if !setting.Enabled {
				return false, featureUnavailable
			}
			verified, err := s.consumeCode(ctx, tx, setting.Revision, purpose, email, subject, code)
			if err != nil || !verified {
				return false, err
			}
			credential, err := newPassword(password)
			if err != nil {
				return false, err
			}
			if purpose == "register" {
				_, err = tx.Exec(ctx, `INSERT INTO accounts (id,email,email_verified,login_name,password_credential)
					VALUES ($1,$2,true,$3,$4)`, uuid.NewString(), email, username, credential)
				var conflict *pgconn.PgError
				if errors.As(err, &conflict) && conflict.Code == "23505" {
					return false, accountDuplicate
				}
				return err == nil, err
			}
			var epoch *int64
			if purpose == "change" {
				epoch = &r.account.sessionEpoch
			}
			tag, err := tx.Exec(ctx, `UPDATE accounts SET password_credential=$3, session_epoch=session_epoch+1
				WHERE id=$1 AND lower(btrim(email))=$2 AND email_verified AND status='active'
				AND ($4='reset' OR session_epoch=$5)`, subject, email, credential, purpose, epoch)
			if err == nil && tag.RowsAffected() != 1 {
				err = invalidCode
			}
			return err == nil, err
		})
		if err != nil {
			return err
		}
		if !accepted {
			return invalidCode
		}
		if purpose == "register" {
			return r.json(201, object{"registered": true})
		}
		if purpose == "change" && r.sessionKey != "" {
			writeSessionCookie(r, "", -1)
		}
		return r.json(200, object{"updated": true})
	}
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
}
