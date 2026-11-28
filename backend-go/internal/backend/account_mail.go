package backend

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"mime"
	"net"
	"net/mail"
	"net/smtp"
	"regexp"
	"strconv"
	"strings"
	"time"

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

func (m smtpSettings) send(ctx context.Context, password, to, title, message string) error {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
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
		return mailUnavailable
	}
	defer conn.Close()
	deadline, _ := ctx.Deadline()
	if conn.SetDeadline(deadline) != nil {
		return mailUnavailable
	}
	client, err := smtp.NewClient(conn, m.Host)
	if err != nil {
		return mailUnavailable
	}
	defer client.Close()
	if m.Encryption == "starttls" && client.StartTLS(tlsConfig) != nil {
		return mailUnavailable
	}
	if m.Username != "" && client.Auth(smtp.PlainAuth("", m.Username, password, m.Host)) != nil {
		return mailUnavailable
	}
	if client.Mail(m.From) != nil || client.Rcpt(to) != nil {
		return mailUnavailable
	}
	writer, err := client.Data()
	if err != nil {
		return mailUnavailable
	}
	header := "From: " + m.From + "\r\nTo: " + to + "\r\nSubject: " +
		mime.QEncoding.Encode("UTF-8", title) + "\r\nMIME-Version: 1.0\r\n" +
		"Content-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: 8bit\r\n\r\n"
	if _, err := writer.Write([]byte(header + message + "\r\n")); err != nil || writer.Close() != nil {
		return mailUnavailable
	}
	return nil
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
	if err != nil || m.Host == "" {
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
