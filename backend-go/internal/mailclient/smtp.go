package mailclient

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/smtp"
	"net/textproto"
	"strings"
)

var ErrDeliveryUncertain = errors.New("SMTP delivery could not be confirmed")

type loginAuth struct {
	username string
	password string
}

func (a *loginAuth) Start(_ *smtp.ServerInfo) (string, []byte, error) {
	return "LOGIN", []byte{}, nil
}

func (a *loginAuth) Next(fromServer []byte, more bool) ([]byte, error) {
	if !more {
		return nil, nil
	}
	prompt := strings.ToLower(strings.TrimSpace(string(fromServer)))
	switch {
	case strings.Contains(prompt, "user"):
		return []byte(a.username), nil
	case strings.Contains(prompt, "pass"):
		return []byte(a.password), nil
	default:
		return nil, errors.New("unexpected LOGIN challenge")
	}
}

func connectSMTP(ctx context.Context, cfg Config, opts DialOptions) (*smtp.Client, func(), error) {
	if !ValidEndpoint(cfg.SMTP) {
		return nil, nil, ErrHostBlocked
	}
	var conn net.Conn
	var err error
	if cfg.SMTP.Encryption == "tls" {
		conn, err = dialTLS(ctx, cfg.SMTP.Host, cfg.SMTP.Port, opts)
	} else {
		conn, err = dialTCP(ctx, cfg.SMTP.Host, cfg.SMTP.Port, opts)
	}
	if err != nil {
		return nil, nil, err
	}
	stop := context.AfterFunc(ctx, func() { _ = conn.Close() })
	client, err := smtp.NewClient(conn, cfg.SMTP.Host)
	if err != nil {
		stop()
		_ = conn.Close()
		if ctx.Err() != nil {
			return nil, nil, ErrTimeout
		}
		return nil, nil, fmt.Errorf("%w: %v", ErrConnectFailed, err)
	}
	cleanup := func() {
		stop()
		_ = client.Close()
	}
	if cfg.SMTP.Encryption == "starttls" {
		if err := client.StartTLS(tlsConfigForHost(cfg.SMTP.Host, opts)); err != nil {
			cleanup()
			if ctx.Err() != nil {
				return nil, nil, ErrTimeout
			}
			return nil, nil, fmt.Errorf("%w: %v", ErrTLSFailed, err)
		}
	}
	if err := authenticateSMTP(client, cfg.SMTP.Host, cfg.Username, cfg.Password); err != nil {
		cleanup()
		if ctx.Err() != nil {
			return nil, nil, ErrTimeout
		}
		return nil, nil, fmt.Errorf("%w: %v", ErrAuthFailed, err)
	}
	return client, cleanup, nil
}

func authenticateSMTP(client *smtp.Client, host, username, password string) error {
	if ok, mechanisms := client.Extension("AUTH"); ok {
		upper := strings.ToUpper(mechanisms)
		if strings.Contains(upper, "PLAIN") {
			if err := client.Auth(smtp.PlainAuth("", username, password, host)); err == nil {
				return nil
			}
			if strings.Contains(upper, "LOGIN") {
				return client.Auth(&loginAuth{username: username, password: password})
			}
			return errors.New("PLAIN authentication rejected")
		}
		if strings.Contains(upper, "LOGIN") {
			return client.Auth(&loginAuth{username: username, password: password})
		}
	}
	if err := client.Auth(smtp.PlainAuth("", username, password, host)); err != nil {
		if loginErr := client.Auth(&loginAuth{username: username, password: password}); loginErr == nil {
			return nil
		}
		return err
	}
	return nil
}

func TestSMTP(ctx context.Context, cfg Config, opts DialOptions) error {
	client, cleanup, err := connectSMTP(ctx, cfg, opts)
	if err != nil {
		return err
	}
	defer cleanup()
	_ = client.Quit()
	return nil
}

func SendMessage(ctx context.Context, cfg Config, opts DialOptions, msg OutgoingMessage) (string, error) {
	if msg.From == "" {
		msg.From = cfg.Email
	}
	raw, messageID, err := BuildOutgoingMIME(msg)
	if err != nil {
		return "", err
	}
	recipients := make([]string, 0, len(msg.To)+len(msg.Cc)+len(msg.Bcc))
	seen := map[string]bool{}
	for _, list := range [][]string{msg.To, msg.Cc, msg.Bcc} {
		for _, item := range list {
			addr := NormalizeEmail(item)
			if addr == "" {
				return "", fmt.Errorf("invalid recipient email: %s", item)
			}
			if !seen[addr] {
				seen[addr] = true
				recipients = append(recipients, addr)
			}
		}
	}
	if len(recipients) == 0 {
		return "", errors.New("at least one recipient is required")
	}

	client, cleanup, err := connectSMTP(ctx, cfg, opts)
	if err != nil {
		return "", err
	}
	defer cleanup()

	from := NormalizeEmail(msg.From)
	if err := client.Mail(from); err != nil {
		if ctx.Err() != nil {
			return "", ErrTimeout
		}
		return "", err
	}
	for _, rcpt := range recipients {
		if err := client.Rcpt(rcpt); err != nil {
			if ctx.Err() != nil {
				return "", ErrTimeout
			}
			return "", err
		}
	}
	writer, err := client.Data()
	if err != nil {
		if ctx.Err() != nil {
			return "", ErrTimeout
		}
		return "", err
	}
	if _, err := writer.Write(raw); err != nil {
		if ctx.Err() != nil {
			return "", ErrTimeout
		}
		return "", err
	}
	if err := writer.Close(); err != nil {
		var rejection *textproto.Error
		if errors.As(err, &rejection) && rejection.Code >= 400 && rejection.Code < 600 {
			return "", err
		}
		return "", ErrDeliveryUncertain
	}
	_ = client.Quit()
	return messageID, nil
}
