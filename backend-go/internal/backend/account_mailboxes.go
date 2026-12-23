package backend

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"personal-agent/backend-go/internal/mailclient"
	"personal-agent/backend-go/internal/timeouts"
)

const maxAccountMailboxes = 20

var (
	mailboxInvalid     = invalid("请检查邮箱名称、地址、IMAP/SMTP 服务器配置和授权码。")
	mailboxMissing     = problem(404, "MAILBOX_NOT_FOUND", "找不到该邮箱配置。")
	mailboxDuplicate   = problem(409, "MAILBOX_DUPLICATE", "该邮箱地址已添加到当前账号。")
	mailboxChanged     = problem(409, "MAILBOX_CHANGED", "邮箱配置已更新，请刷新后重试。")
	mailboxLimitHit    = problem(422, "MAILBOX_LIMIT_REACHED", "单个账号最多可添加 20 个授权邮箱。")
	mailboxUnavailable = problem(503, "MAILBOX_UNAVAILABLE", "邮箱凭据存储暂不可用，请稍后重试。")
)

type accountMailbox struct {
	ID                  string     `json:"id"`
	AccountID           string     `json:"-"`
	Label               string     `json:"label"`
	Email               string     `json:"email"`
	Provider            string     `json:"provider"`
	IMAPHost            string     `json:"imapHost"`
	IMAPPort            int        `json:"imapPort"`
	IMAPEncryption      string     `json:"imapEncryption"`
	SMTPHost            string     `json:"smtpHost"`
	SMTPPort            int        `json:"smtpPort"`
	SMTPEncryption      string     `json:"smtpEncryption"`
	Username            string     `json:"username"`
	HasSecret           bool       `json:"hasSecret"`
	IsDefault           bool       `json:"isDefault"`
	Enabled             bool       `json:"enabled"`
	LastVerifiedAt      *time.Time `json:"lastVerifiedAt,omitempty"`
	LastVerifyStatus    string     `json:"lastVerifyStatus"`
	LastVerifyErrorCode string     `json:"lastVerifyErrorCode,omitempty"`
	Revision            int64      `json:"revision"`
	CreatedAt           time.Time  `json:"createdAt"`
	UpdatedAt           time.Time  `json:"updatedAt"`
	secretRef           string
}

const mailboxColumns = `id::text,account_id,label,email,provider,imap_host,imap_port,imap_encryption,smtp_host,smtp_port,smtp_encryption,username,secret_ref,is_default,enabled,last_verified_at,last_verify_status,last_verify_error_code,revision,created_at,updated_at`

func scanMailbox(row rowScanner) (accountMailbox, error) {
	var m accountMailbox
	err := row.Scan(
		&m.ID, &m.AccountID, &m.Label, &m.Email, &m.Provider,
		&m.IMAPHost, &m.IMAPPort, &m.IMAPEncryption,
		&m.SMTPHost, &m.SMTPPort, &m.SMTPEncryption,
		&m.Username, &m.secretRef, &m.IsDefault, &m.Enabled,
		&m.LastVerifiedAt, &m.LastVerifyStatus, &m.LastVerifyErrorCode,
		&m.Revision, &m.CreatedAt, &m.UpdatedAt,
	)
	if err != nil {
		return m, err
	}
	m.HasSecret = m.secretRef != ""
	return m, nil
}

func mailboxSecretBinding(accountID, mailboxID string) binding {
	return binding{ProviderID: "account.mailbox", Origin: accountID + ":" + mailboxID}
}

func (s *Service) mailboxCredentialStore() (credentialStore, error) {
	if s.mailCreds != nil {
		return *s.mailCreds, nil
	}
	if s.models != nil && (s.models.credentials.dir != "" || s.models.credentials.command != "") {
		return s.models.credentials, nil
	}
	if s.self != nil && (s.self.credentials.dir != "" || s.self.credentials.command != "") {
		return s.self.credentials, nil
	}
	store, err := configuredCredentials()
	if err != nil {
		return credentialStore{}, mailboxUnavailable
	}
	return store, nil
}

func (s *Service) resolveMailboxConfig(ctx context.Context, m accountMailbox) (mailclient.Config, error) {
	store, err := s.mailboxCredentialStore()
	if err != nil {
		return mailclient.Config{}, err
	}
	password, err := store.resolve(ctx, mailboxSecretBinding(m.AccountID, m.ID), m.secretRef)
	if err != nil || password == "" {
		return mailclient.Config{}, problem(503, "MAILBOX_SECRET_UNAVAILABLE", "无法读取邮箱授权码，请重新保存授权码。")
	}
	return mailclient.Config{
		Email:    m.Email,
		Username: m.Username,
		Password: password,
		Provider: m.Provider,
		IMAP: mailclient.ServerEndpoint{
			Host:       m.IMAPHost,
			Port:       m.IMAPPort,
			Encryption: m.IMAPEncryption,
		},
		SMTP: mailclient.ServerEndpoint{
			Host:       m.SMTPHost,
			Port:       m.SMTPPort,
			Encryption: m.SMTPEncryption,
		},
	}, nil
}

type mailboxVerifyResult struct {
	OK           bool   `json:"ok"`
	IMAPOK       bool   `json:"imapOk"`
	SMTPOK       bool   `json:"smtpOk"`
	ErrorCode    string `json:"errorCode,omitempty"`
	ErrorMessage string `json:"errorMessage,omitempty"`
}

func classifyMailError(stage string, err error) (string, string) {
	if err == nil {
		return "", ""
	}
	switch {
	case errors.Is(err, mailclient.ErrDeliveryUncertain):
		return "EMAIL_DELIVERY_UNCERTAIN", "邮箱服务器未确认是否已发送，请先在邮箱中核对发送结果。"
	case errors.Is(err, mailclient.ErrOrganizeUncertain):
		return "EMAIL_ORGANIZE_UNCERTAIN", "邮箱服务器未确认整理结果，请先在邮箱中核对邮件状态。"
	case errors.Is(err, mailclient.ErrMailboxChanged), errors.Is(err, mailclient.ErrFolderNotFound):
		return "EMAIL_FOLDER_CHANGED", "邮箱文件夹不存在或已变化，请重新生成整理卡片。"
	case errors.Is(err, mailclient.ErrSelectiveExpunge):
		return "EMAIL_SELECTIVE_DELETE_UNSUPPORTED", "当前邮箱服务器无法仅移除已勾选邮件。"
	case errors.Is(err, mailclient.ErrHostBlocked):
		return "MAILBOX_HOST_BLOCKED", "服务器地址不符合安全策略（不支持内网或本地地址）。"
	case errors.Is(err, mailclient.ErrTimeout) || errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled):
		if stage == "imap" {
			return "MAILBOX_IMAP_TIMEOUT", "连接 IMAP 服务器超时，请检查主机与端口。"
		}
		return "MAILBOX_SMTP_TIMEOUT", "连接 SMTP 服务器超时，请检查主机与端口。"
	case errors.Is(err, mailclient.ErrTLSFailed):
		if stage == "imap" {
			return "MAILBOX_IMAP_TLS_FAILED", "IMAP TLS 握手失败，请检查加密方式与端口是否匹配。"
		}
		return "MAILBOX_SMTP_TLS_FAILED", "SMTP TLS 握手失败，请检查加密方式与端口是否匹配。"
	case errors.Is(err, mailclient.ErrAuthFailed):
		if stage == "imap" {
			return "MAILBOX_IMAP_AUTH_FAILED", "IMAP 认证失败，请确认已开启 IMAP 服务并填写正确的授权码/应用密码。"
		}
		return "MAILBOX_SMTP_AUTH_FAILED", "SMTP 认证失败，请确认已开启 SMTP 服务并填写正确的授权码/应用密码。"
	default:
		if stage == "imap" {
			return "MAILBOX_IMAP_CONNECT_FAILED", "无法连接 IMAP 服务器，请检查服务器地址和端口。"
		}
		return "MAILBOX_SMTP_CONNECT_FAILED", "无法连接 SMTP 服务器，请检查服务器地址和端口。"
	}
}

func (s *Service) verifyMailboxConnectivity(ctx context.Context, cfg mailclient.Config) mailboxVerifyResult {
	verifyCtx, cancel := context.WithTimeout(ctx, timeouts.Current().Standard)
	defer cancel()

	res := mailboxVerifyResult{}
	imapErr := mailclient.TestIMAP(verifyCtx, cfg, s.mailDialOpts)
	if imapErr == nil {
		res.IMAPOK = true
	}
	smtpErr := mailclient.TestSMTP(verifyCtx, cfg, s.mailDialOpts)
	if smtpErr == nil {
		res.SMTPOK = true
	}
	if imapErr == nil && smtpErr == nil {
		res.OK = true
		return res
	}
	if imapErr != nil {
		res.ErrorCode, res.ErrorMessage = classifyMailError("imap", imapErr)
		return res
	}
	res.ErrorCode, res.ErrorMessage = classifyMailError("smtp", smtpErr)
	return res
}

type mailboxInput struct {
	Label          string
	Email          string
	Provider       string
	IMAPHost       string
	IMAPPort       int
	IMAPEncryption string
	SMTPHost       string
	SMTPPort       int
	SMTPEncryption string
	Username       string
	Password       string
	IsDefault      *bool
	Enabled        *bool
	Revision       int64
}

func parseMailboxPayload(body object, creating bool) (mailboxInput, error) {
	var in mailboxInput
	in.Label = strings.TrimSpace(textValue(body["label"]))
	in.Email = mailclient.NormalizeEmail(textValue(body["email"]))
	in.Provider = strings.ToLower(strings.TrimSpace(textValue(body["provider"])))
	if in.Provider == "" {
		in.Provider = "custom"
	}
	preset, ok := mailclient.FindPreset(in.Provider)
	if !ok {
		return in, mailboxInvalid
	}
	in.IMAPHost = strings.ToLower(strings.TrimSpace(textValue(body["imapHost"])))
	in.IMAPPort = int(integer(body["imapPort"], 65535))
	in.IMAPEncryption = strings.ToLower(strings.TrimSpace(textValue(body["imapEncryption"])))
	in.SMTPHost = strings.ToLower(strings.TrimSpace(textValue(body["smtpHost"])))
	in.SMTPPort = int(integer(body["smtpPort"], 65535))
	in.SMTPEncryption = strings.ToLower(strings.TrimSpace(textValue(body["smtpEncryption"])))
	if !preset.Custom {
		if in.IMAPHost == "" {
			in.IMAPHost = preset.IMAPHost
		}
		if in.IMAPPort == 0 {
			in.IMAPPort = preset.IMAPPort
		}
		if in.IMAPEncryption == "" {
			in.IMAPEncryption = preset.IMAPEncryption
		}
		if in.SMTPHost == "" {
			in.SMTPHost = preset.SMTPHost
		}
		if in.SMTPPort == 0 {
			in.SMTPPort = preset.SMTPPort
		}
		if in.SMTPEncryption == "" {
			in.SMTPEncryption = preset.SMTPEncryption
		}
	}
	in.Username = strings.TrimSpace(textValue(body["username"]))
	if in.Username == "" {
		in.Username = in.Email
	}
	in.Password = textValue(body["password"])
	if v, ok := body["isDefault"].(bool); ok {
		in.IsDefault = &v
	}
	if v, ok := body["enabled"].(bool); ok {
		in.Enabled = &v
	}
	in.Revision = integer(body["revision"], 1<<53-1)

	if in.Email == "" || len(in.Username) == 0 || len(in.Username) > 254 || strings.ContainsAny(in.Username, "\x00\r\n") {
		return in, mailboxInvalid
	}
	if in.Label == "" {
		in.Label = in.Email
		if utf8.RuneCountInString(in.Label) > 40 {
			in.Label = string([]rune(in.Label)[:40])
		}
	}
	if utf8.RuneCountInString(in.Label) < 1 || utf8.RuneCountInString(in.Label) > 40 || strings.ContainsFunc(in.Label, unicode.IsControl) {
		return in, mailboxInvalid
	}
	if !mailclient.ValidEndpoint(mailclient.ServerEndpoint{Host: in.IMAPHost, Port: in.IMAPPort, Encryption: in.IMAPEncryption}) ||
		!mailclient.ValidEndpoint(mailclient.ServerEndpoint{Host: in.SMTPHost, Port: in.SMTPPort, Encryption: in.SMTPEncryption}) {
		return in, mailboxInvalid
	}
	if creating && strings.TrimSpace(in.Password) == "" {
		return in, invalid("请填写邮箱授权码或应用专用密码。")
	}
	if len(in.Password) > 4096 || strings.ContainsAny(in.Password, "\x00\r\n") {
		return in, mailboxInvalid
	}
	return in, nil
}

func (s *Service) mailboxRoutes(handle func(string, string, endpoint)) {
	handle("GET", "/v1/profile/mailboxes", s.listMailboxes)
	handle("POST", "/v1/profile/mailboxes", s.createMailbox)
	handle("POST", "/v1/profile/mailboxes/test", s.testMailboxDraft)
	handle("PATCH", "/v1/profile/mailboxes/{id}", s.updateMailbox)
	handle("DELETE", "/v1/profile/mailboxes/{id}", s.deleteMailbox)
	handle("POST", "/v1/profile/mailboxes/{id}/test", s.testSavedMailbox)
}

func listAccountMailboxes(ctx context.Context, db database, accountID string, enabledOnly bool) ([]accountMailbox, error) {
	sql := "SELECT " + mailboxColumns + " FROM account_mailboxes WHERE account_id=$1"
	if enabledOnly {
		sql += " AND enabled"
	}
	sql += " ORDER BY is_default DESC, created_at ASC, id ASC"
	return queryRows(ctx, db, sql, scanMailbox, accountID)
}

func (s *Service) listMailboxes(r *request) error {
	items, err := listAccountMailboxes(r.Context(), s.db, r.account.ID, false)
	if err != nil {
		return err
	}
	return r.json(http.StatusOK, object{
		"mailboxes": items,
		"presets":   mailclient.Presets(),
	})
}

func (s *Service) testMailboxDraft(r *request) error {
	body, err := r.body(16<<10, true, mailboxInvalid, llmTooLarge)
	if err != nil {
		return err
	}
	if !allowedFields(body, "label", "email", "provider", "imapHost", "imapPort", "imapEncryption", "smtpHost", "smtpPort", "smtpEncryption", "username", "password") {
		return mailboxInvalid
	}
	in, err := parseMailboxPayload(body, true)
	if err != nil {
		return err
	}
	cfg := mailclient.Config{
		Email:    in.Email,
		Username: in.Username,
		Password: in.Password,
		Provider: in.Provider,
		IMAP:     mailclient.ServerEndpoint{Host: in.IMAPHost, Port: in.IMAPPort, Encryption: in.IMAPEncryption},
		SMTP:     mailclient.ServerEndpoint{Host: in.SMTPHost, Port: in.SMTPPort, Encryption: in.SMTPEncryption},
	}
	res := s.verifyMailboxConnectivity(r.Context(), cfg)
	return r.json(http.StatusOK, res)
}

func (s *Service) createMailbox(r *request) error {
	body, err := r.body(16<<10, true, mailboxInvalid, llmTooLarge)
	if err != nil {
		return err
	}
	if !allowedFields(body, "label", "email", "provider", "imapHost", "imapPort", "imapEncryption", "smtpHost", "smtpPort", "smtpEncryption", "username", "password", "isDefault", "enabled") {
		return mailboxInvalid
	}
	in, err := parseMailboxPayload(body, true)
	if err != nil {
		return err
	}
	store, err := s.mailboxCredentialStore()
	if err != nil {
		return err
	}
	cfg := mailclient.Config{
		Email:    in.Email,
		Username: in.Username,
		Password: in.Password,
		Provider: in.Provider,
		IMAP:     mailclient.ServerEndpoint{Host: in.IMAPHost, Port: in.IMAPPort, Encryption: in.IMAPEncryption},
		SMTP:     mailclient.ServerEndpoint{Host: in.SMTPHost, Port: in.SMTPPort, Encryption: in.SMTPEncryption},
	}
	verify := s.verifyMailboxConnectivity(r.Context(), cfg)
	if !verify.OK {
		return problem(422, verify.ErrorCode, verify.ErrorMessage)
	}

	ctx := r.Context()
	mailboxID := uuid.NewString()
	ref, err := store.write(ctx, mailboxSecretBinding(r.account.ID, mailboxID), in.Password)
	if err != nil {
		return mailboxUnavailable
	}

	enabled := true
	if in.Enabled != nil {
		enabled = *in.Enabled
	}
	now := time.Now().UTC()

	created, err := transaction(ctx, s.db, pgx.TxOptions{}, func(tx pgx.Tx) (accountMailbox, error) {
		var zero accountMailbox
		var existingCount int
		if err := tx.QueryRow(ctx, "SELECT count(*) FROM account_mailboxes WHERE account_id=$1", r.account.ID).Scan(&existingCount); err != nil {
			return zero, err
		}
		if existingCount >= maxAccountMailboxes {
			return zero, mailboxLimitHit
		}
		isDefault := existingCount == 0
		if in.IsDefault != nil {
			isDefault = *in.IsDefault
		}
		if isDefault {
			if _, err := tx.Exec(ctx, "UPDATE account_mailboxes SET is_default=false, updated_at=clock_timestamp() WHERE account_id=$1 AND is_default", r.account.ID); err != nil {
				return zero, err
			}
		}
		row := tx.QueryRow(ctx, `INSERT INTO account_mailboxes
			(id,account_id,label,email,provider,imap_host,imap_port,imap_encryption,smtp_host,smtp_port,smtp_encryption,username,secret_ref,is_default,enabled,last_verified_at,last_verify_status,last_verify_error_code)
			VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,'verified','')
			RETURNING `+mailboxColumns,
			mailboxID, r.account.ID, in.Label, in.Email, in.Provider,
			in.IMAPHost, in.IMAPPort, in.IMAPEncryption,
			in.SMTPHost, in.SMTPPort, in.SMTPEncryption,
			in.Username, ref, isDefault, enabled, now)
		m, err := scanMailbox(row)
		if err != nil {
			var pgErr *pgconn.PgError
			if errors.As(err, &pgErr) && pgErr.Code == "23505" {
				return zero, mailboxDuplicate
			}
			return zero, err
		}
		return m, nil
	})
	if err != nil {
		return err
	}
	return r.json(http.StatusCreated, object{"mailbox": created, "verify": verify})
}

func (s *Service) updateMailbox(r *request) error {
	id := r.param("id")
	if !uuidPattern.MatchString(id) {
		return mailboxMissing
	}
	body, err := r.body(16<<10, true, mailboxInvalid, llmTooLarge)
	if err != nil {
		return err
	}
	if !allowedFields(body, "label", "email", "provider", "imapHost", "imapPort", "imapEncryption", "smtpHost", "smtpPort", "smtpEncryption", "username", "password", "isDefault", "enabled", "revision") {
		return mailboxInvalid
	}
	revision := integer(body["revision"], 1<<53-1)
	if revision == 0 {
		return mailboxInvalid
	}

	ctx := r.Context()
	current, err := scanMailbox(s.db.QueryRow(ctx, "SELECT "+mailboxColumns+" FROM account_mailboxes WHERE id=$1 AND account_id=$2", id, r.account.ID))
	if errors.Is(err, pgx.ErrNoRows) {
		return mailboxMissing
	}
	if err != nil {
		return err
	}
	if current.Revision != revision {
		return mailboxChanged
	}

	merged := object{
		"label":          current.Label,
		"email":          current.Email,
		"provider":       current.Provider,
		"imapHost":       current.IMAPHost,
		"imapPort":       float64(current.IMAPPort),
		"imapEncryption": current.IMAPEncryption,
		"smtpHost":       current.SMTPHost,
		"smtpPort":       float64(current.SMTPPort),
		"smtpEncryption": current.SMTPEncryption,
		"username":       current.Username,
		"password":       "",
	}
	for _, key := range []string{"label", "email", "provider", "imapHost", "imapPort", "imapEncryption", "smtpHost", "smtpPort", "smtpEncryption", "username", "password", "isDefault", "enabled"} {
		if v, exists := body[key]; exists {
			merged[key] = v
		}
	}
	in, err := parseMailboxPayload(merged, false)
	if err != nil {
		return err
	}

	connectionChanged := in.Email != current.Email ||
		in.Provider != current.Provider ||
		in.IMAPHost != current.IMAPHost ||
		in.IMAPPort != current.IMAPPort ||
		in.IMAPEncryption != current.IMAPEncryption ||
		in.SMTPHost != current.SMTPHost ||
		in.SMTPPort != current.SMTPPort ||
		in.SMTPEncryption != current.SMTPEncryption ||
		in.Username != current.Username ||
		strings.TrimSpace(in.Password) != ""

	store, err := s.mailboxCredentialStore()
	if err != nil {
		return err
	}

	nextSecretRef := current.secretRef
	nextVerifyAt := current.LastVerifiedAt
	nextVerifyStatus := current.LastVerifyStatus
	nextVerifyErr := current.LastVerifyErrorCode
	var verify *mailboxVerifyResult

	if connectionChanged {
		password := in.Password
		if password == "" {
			resolved, err := store.resolve(ctx, mailboxSecretBinding(r.account.ID, current.ID), current.secretRef)
			if err != nil || resolved == "" {
				return invalid("请重新输入邮箱授权码以验证连接。")
			}
			password = resolved
		}
		cfg := mailclient.Config{
			Email:    in.Email,
			Username: in.Username,
			Password: password,
			Provider: in.Provider,
			IMAP:     mailclient.ServerEndpoint{Host: in.IMAPHost, Port: in.IMAPPort, Encryption: in.IMAPEncryption},
			SMTP:     mailclient.ServerEndpoint{Host: in.SMTPHost, Port: in.SMTPPort, Encryption: in.SMTPEncryption},
		}
		check := s.verifyMailboxConnectivity(ctx, cfg)
		verify = &check
		if !check.OK {
			return problem(422, check.ErrorCode, check.ErrorMessage)
		}
		if strings.TrimSpace(in.Password) != "" {
			ref, err := store.write(ctx, mailboxSecretBinding(r.account.ID, current.ID), in.Password)
			if err != nil {
				return mailboxUnavailable
			}
			nextSecretRef = ref
		}
		now := time.Now().UTC()
		nextVerifyAt = &now
		nextVerifyStatus = "verified"
		nextVerifyErr = ""
	}

	updated, err := transaction(ctx, s.db, pgx.TxOptions{}, func(tx pgx.Tx) (accountMailbox, error) {
		var zero accountMailbox
		locked, err := scanMailbox(tx.QueryRow(ctx, "SELECT "+mailboxColumns+" FROM account_mailboxes WHERE id=$1 AND account_id=$2 FOR UPDATE", id, r.account.ID))
		if errors.Is(err, pgx.ErrNoRows) {
			return zero, mailboxMissing
		}
		if err != nil {
			return zero, err
		}
		if locked.Revision != revision {
			return zero, mailboxChanged
		}
		isDefault := locked.IsDefault
		if in.IsDefault != nil {
			isDefault = *in.IsDefault
		}
		enabled := locked.Enabled
		if in.Enabled != nil {
			enabled = *in.Enabled
		}
		if isDefault {
			if _, err := tx.Exec(ctx, "UPDATE account_mailboxes SET is_default=false, updated_at=clock_timestamp() WHERE account_id=$1 AND id<>$2 AND is_default", r.account.ID, id); err != nil {
				return zero, err
			}
		}
		row := tx.QueryRow(ctx, `UPDATE account_mailboxes
			SET label=$3,email=$4,provider=$5,imap_host=$6,imap_port=$7,imap_encryption=$8,
			    smtp_host=$9,smtp_port=$10,smtp_encryption=$11,username=$12,secret_ref=$13,
			    is_default=$14,enabled=$15,last_verified_at=$16,last_verify_status=$17,last_verify_error_code=$18,
			    revision=revision+1,updated_at=clock_timestamp()
			WHERE id=$1 AND account_id=$2
			RETURNING `+mailboxColumns,
			id, r.account.ID, in.Label, in.Email, in.Provider,
			in.IMAPHost, in.IMAPPort, in.IMAPEncryption,
			in.SMTPHost, in.SMTPPort, in.SMTPEncryption,
			in.Username, nextSecretRef, isDefault, enabled,
			nextVerifyAt, nextVerifyStatus, nextVerifyErr)
		m, err := scanMailbox(row)
		if err != nil {
			var pgErr *pgconn.PgError
			if errors.As(err, &pgErr) && pgErr.Code == "23505" {
				return zero, mailboxDuplicate
			}
			return zero, err
		}
		return m, nil
	})
	if err != nil {
		return err
	}
	res := object{"mailbox": updated}
	if verify != nil {
		res["verify"] = verify
	}
	return r.json(http.StatusOK, res)
}

func (s *Service) deleteMailbox(r *request) error {
	id := r.param("id")
	if !uuidPattern.MatchString(id) {
		return mailboxMissing
	}
	ctx := r.Context()
	_, err := transaction(ctx, s.db, pgx.TxOptions{}, func(tx pgx.Tx) (struct{}, error) {
		var empty struct{}
		var wasDefault bool
		err := tx.QueryRow(ctx, "SELECT is_default FROM account_mailboxes WHERE id=$1 AND account_id=$2 FOR UPDATE", id, r.account.ID).Scan(&wasDefault)
		if errors.Is(err, pgx.ErrNoRows) {
			return empty, mailboxMissing
		}
		if err != nil {
			return empty, err
		}
		// Mark any pending drafts pointing to this mailbox as expired before removal.
		if _, err := tx.Exec(ctx, `UPDATE email_action_drafts
			SET status='expired', error_code='MAILBOX_DELETED', error_message='关联邮箱已被移除，请重新生成操作卡片。', updated_at=clock_timestamp()
			WHERE account_id=$1 AND mailbox_id=$2 AND status='pending'`, r.account.ID, id); err != nil {
			return empty, err
		}
		if _, err := tx.Exec(ctx, "DELETE FROM account_mailboxes WHERE id=$1 AND account_id=$2", id, r.account.ID); err != nil {
			return empty, err
		}
		if wasDefault {
			_, err = tx.Exec(ctx, `UPDATE account_mailboxes SET is_default=true, updated_at=clock_timestamp()
				WHERE id=(SELECT id FROM account_mailboxes WHERE account_id=$1 AND enabled ORDER BY created_at ASC, id ASC LIMIT 1)`, r.account.ID)
			if err != nil {
				return empty, err
			}
		}
		return empty, nil
	})
	if err != nil {
		return err
	}
	r.WriteHeader(http.StatusNoContent)
	return nil
}

func (s *Service) testSavedMailbox(r *request) error {
	id := r.param("id")
	if !uuidPattern.MatchString(id) {
		return mailboxMissing
	}
	ctx := r.Context()
	m, err := scanMailbox(s.db.QueryRow(ctx, "SELECT "+mailboxColumns+" FROM account_mailboxes WHERE id=$1 AND account_id=$2", id, r.account.ID))
	if errors.Is(err, pgx.ErrNoRows) {
		return mailboxMissing
	}
	if err != nil {
		return err
	}
	cfg, err := s.resolveMailboxConfig(ctx, m)
	if err != nil {
		return err
	}
	verify := s.verifyMailboxConnectivity(ctx, cfg)
	status := "failed"
	if verify.OK {
		status = "verified"
	}
	updated, err := scanMailbox(s.db.QueryRow(ctx, `UPDATE account_mailboxes
		SET last_verified_at=clock_timestamp(), last_verify_status=$3, last_verify_error_code=$4, updated_at=clock_timestamp()
		WHERE id=$1 AND account_id=$2 RETURNING `+mailboxColumns,
		id, r.account.ID, status, verify.ErrorCode))
	if err != nil {
		return err
	}
	return r.json(http.StatusOK, object{"mailbox": updated, "verify": verify})
}
