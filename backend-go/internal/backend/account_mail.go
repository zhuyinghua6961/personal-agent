package backend

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net"
	"net/mail"
	"net/smtp"
	"net/textproto"
	"personal-agent/backend-go/internal/timeouts"
	"regexp"
	"strconv"
	"strings"

	"github.com/jackc/pgx/v5"
)

var (
	mailUnavailable = problem(503, "MAIL_UNAVAILABLE", "暂时无法发送邮件，请稍后重试")
	mailInvalid     = invalid("请检查发件地址、SMTP 主机、端口和认证设置")
	smtpHost        = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9.-]{0,252}$`)
)

type smtpSettings struct {
	Host       string `json:"host"`
	Port       int    `json:"port"`
	Encryption string `json:"encryption"`
	Username   string `json:"username"`
	From       string `json:"from"`
}

func normalizeEmail(raw string) string {
	email := strings.ToLower(strings.TrimSpace(raw))
	parsed, err := mail.ParseAddress(email)
	if err != nil || parsed.Address != email || len(email) > 254 || !emailPattern.MatchString(email) {
		return ""
	}
	for _, c := range email {
		if c < 33 || c > 126 {
			return ""
		}
	}
	return email
}

func (m smtpSettings) binding() binding {
	return binding{"account.smtp", m.Encryption + "://" + net.JoinHostPort(m.Host, strconv.Itoa(m.Port)) + "/" + m.Username}
}

func (m smtpSettings) configured(ref string) bool {
	return (smtpHost.MatchString(m.Host) || net.ParseIP(m.Host) != nil) && m.Port > 0 && m.Port <= 65535 &&
		oneOf(m.Encryption, "tls", "starttls", "none") && normalizeEmail(m.From) == m.From && m.From != "" &&
		(m.Username == "" || m.Encryption != "none" && ref != "")
}

type smtpOutcome struct {
	status string
	code   string
	stage  string
}

func smtpFailure(stage string, err error) smtpOutcome {
	var reply *textproto.Error
	if errors.As(err, &reply) {
		switch reply.Code / 100 {
		case 4:
			return smtpOutcome{"pending", "SMTP_TEMPORARY_FAILURE", stage}
		case 5:
			return smtpOutcome{"failed", "SMTP_REJECTED", stage}
		case 2:
			if stage == "receipt" {
				return smtpOutcome{status: "sent", stage: stage}
			}
		}
	}
	if stage == "receipt" {
		return smtpOutcome{"unknown", "SMTP_RESULT_UNKNOWN", stage}
	}
	var transport net.Error
	if errors.As(err, &transport) || errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) ||
		errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) || errors.Is(err, io.ErrClosedPipe) {
		return smtpOutcome{"pending", "SMTP_TEMPORARY_FAILURE", stage}
	}
	return smtpOutcome{"failed", "SMTP_UNAVAILABLE", stage}
}

func (m smtpSettings) send(ctx context.Context, password, to, title, message string) error {
	if m.submit(ctx, password, to, title, message).status != "sent" {
		return mailUnavailable
	}
	return nil
}

func (m smtpSettings) submit(ctx context.Context, password, to, title, message string) smtpOutcome {
	ctx, cancel := context.WithTimeout(ctx, timeouts.Current().Standard)
	defer cancel()
	address := net.JoinHostPort(m.Host, strconv.Itoa(m.Port))
	tlsConfig := &tls.Config{ServerName: m.Host, MinVersion: tls.VersionTLS12}
	var conn net.Conn
	var err error
	dialer := net.Dialer{}
	if m.Encryption == "tls" {
		conn, err = (&tls.Dialer{NetDialer: &dialer, Config: tlsConfig}).DialContext(ctx, "tcp", address)
	} else {
		conn, err = dialer.DialContext(ctx, "tcp", address)
	}
	if err != nil {
		return smtpFailure("connect", err)
	}
	defer conn.Close()
	stop := context.AfterFunc(ctx, func() { _ = conn.Close() })
	defer stop()
	deadline, _ := ctx.Deadline()
	if err := conn.SetDeadline(deadline); err != nil {
		return smtpFailure("connect", err)
	}
	client, err := smtp.NewClient(conn, m.Host)
	if err != nil {
		return smtpFailure("greeting", err)
	}
	defer client.Close()
	if m.Encryption == "starttls" {
		if err := client.StartTLS(tlsConfig); err != nil {
			return smtpFailure("starttls", err)
		}
	}
	if m.Username != "" {
		if err := client.Auth(smtp.PlainAuth("", m.Username, password, m.Host)); err != nil {
			return smtpFailure("authenticate", err)
		}
	}
	if err := client.Mail(m.From); err != nil {
		return smtpFailure("sender", err)
	}
	if err := client.Rcpt(to); err != nil {
		return smtpFailure("recipient", err)
	}
	writer, err := client.Data()
	if err != nil {
		return smtpFailure("data", err)
	}
	header := "From: " + m.From + "\r\nTo: " + to + "\r\nSubject: " +
		mime.QEncoding.Encode("UTF-8", title) + "\r\nMIME-Version: 1.0\r\n" +
		"Content-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: 8bit\r\n\r\n"
	if _, err := writer.Write([]byte(header + message + "\r\n")); err != nil {
		return smtpFailure("body", err)
	}
	// Closing DATA flushes its terminating dot and waits for the server reply.
	if err := writer.Close(); err != nil {
		return smtpFailure("receipt", err)
	}
	return smtpOutcome{status: "sent", stage: "receipt"}
}

func readMailSettings(ctx context.Context, db database, lock bool) (smtpSettings, string, error) {
	var settings smtpSettings
	var ref string
	sql := "SELECT settings, secret_ref FROM account_mail_settings WHERE singleton"
	if lock {
		sql += " FOR UPDATE"
	}
	err := db.QueryRow(ctx, sql).Scan(&settings, &ref)
	if errors.Is(err, pgx.ErrNoRows) {
		err = nil
	}
	return settings, ref, err
}

func (s *selfService) getMailSettings(r *request) error {
	m, ref, err := readMailSettings(r.Context(), s.db, false)
	if err != nil {
		return err
	}
	return r.json(200, object{"settings": m, "hasPassword": ref != ""})
}

func (s *selfService) saveMailSettings(r *request) error {
	body, err := selfBody(r, "host", "port", "encryption", "username", "from", "password")
	if err != nil {
		return err
	}
	m := smtpSettings{
		Host: strings.ToLower(trim(textValue(body["host"]))), Port: int(integer(body["port"], 65535)),
		Encryption: textValue(body["encryption"]), Username: trim(textValue(body["username"])),
		From: normalizeEmail(textValue(body["from"])),
	}
	password := textValue(body["password"])
	if (!smtpHost.MatchString(m.Host) && net.ParseIP(m.Host) == nil) || m.Port == 0 ||
		!oneOf(m.Encryption, "tls", "starttls", "none") || m.From == "" ||
		len(m.Username) > 254 || strings.ContainsAny(m.Username, "\x00\r\n") ||
		len(password) > 4096 || strings.ContainsAny(password, "\x00\r\n") ||
		(m.Encryption == "none" && m.Username != "") || (m.Username == "" && password != "") {
		return mailInvalid
	}
	ctx := r.Context()
	hasPassword, err := asOwner(r, s.db, func(tx pgx.Tx) (bool, error) {
		previous, ref, err := readMailSettings(ctx, tx, true)
		if err != nil {
			return false, err
		}
		if password == "" && ref != "" && m.Username != "" &&
			previous.Host == m.Host && previous.Username == m.Username && previous.binding() != m.binding() {
			password, err = s.credentials.resolve(ctx, previous.binding(), ref)
			if err != nil {
				return false, err
			}
		}
		if previous.binding() != m.binding() || m.Username == "" {
			ref = ""
		}
		if password != "" {
			ref, err = s.credentials.write(ctx, m.binding(), password)
			if err != nil {
				return false, err
			}
		}
		if m.Username != "" && ref == "" {
			return false, invalid("请提供 SMTP 密码")
		}
		raw, err := json.Marshal(m)
		if err != nil {
			return false, err
		}
		_, err = tx.Exec(ctx, `INSERT INTO account_mail_settings (settings,secret_ref) VALUES ($1,$2)
			ON CONFLICT (singleton) DO UPDATE SET settings=excluded.settings, secret_ref=excluded.secret_ref`, raw, ref)
		if err != nil {
			return false, err
		}
		return ref != "", audit(ctx, tx, r.account.ID, r.id, "account.smtp.update", "smtp", "success",
			object{"hasPassword": ref != ""}, nil)
	})
	if err != nil {
		return err
	}
	return r.json(200, object{"settings": m, "hasPassword": hasPassword})
}

func (s *selfService) mailSender(ctx context.Context) (smtpSettings, string, error) {
	m, ref, err := readMailSettings(ctx, s.db, false)
	if err != nil || !m.configured(ref) {
		return m, "", mailUnavailable
	}
	if m.Username == "" {
		return m, "", nil
	}
	password, err := s.credentials.resolve(ctx, m.binding(), ref)
	if err != nil || password == "" {
		return m, "", mailUnavailable
	}
	return m, password, nil
}

func (s *selfService) testMail(r *request) error {
	body, err := selfBody(r, "email")
	if err != nil {
		return err
	}
	to := normalizeEmail(textValue(body["email"]))
	if to == "" {
		return invalid("请输入有效的测试收件邮箱")
	}
	ctx := r.Context()
	m, password, err := s.mailSender(ctx)
	if err != nil {
		return err
	}
	err = m.send(ctx, password, to, "Personal Agent 测试邮件", "发件邮箱配置测试成功。")
	result := "success"
	if err != nil {
		result = "failure"
	}
	if auditErr := audit(ctx, s.db, r.account.ID, r.id, "account.smtp.test", "smtp", result, nil, nil); auditErr != nil {
		return auditErr
	}
	if err != nil {
		return err
	}
	return r.json(200, object{"sent": true})
}
