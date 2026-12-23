package mailclient

import (
	"bufio"
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net"
	"net/netip"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapserver"
	"github.com/emersion/go-imap/v2/imapserver/imapmemserver"
)

func testTLSConfigs(t *testing.T) (serverTLS, clientTLS *tls.Config) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(1),
		Subject:      pkix.Name{CommonName: "127.0.0.1"},
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().Add(24 * time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature | x509.KeyUsageKeyEncipherment,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		IPAddresses:  []net.IP{net.ParseIP("127.0.0.1")},
		DNSNames:     []string{"localhost"},
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	cert, err := x509.ParseCertificate(der)
	if err != nil {
		t.Fatal(err)
	}
	pool := x509.NewCertPool()
	pool.AddCert(cert)
	serverTLS = &tls.Config{
		Certificates: []tls.Certificate{{Certificate: [][]byte{der}, PrivateKey: key}},
		MinVersion:   tls.VersionTLS12,
	}
	clientTLS = &tls.Config{
		RootCAs:    pool,
		ServerName: "127.0.0.1",
		MinVersion: tls.VersionTLS12,
	}
	return serverTLS, clientTLS
}

func startTestIMAPServer(t *testing.T, serverTLS *tls.Config, username, password string, messages [][]byte, caps imap.CapSet) (port int, cleanup func()) {
	t.Helper()
	mem := imapmemserver.New()
	user := imapmemserver.NewUser(username, password)
	if err := user.Create("INBOX", nil); err != nil {
		t.Fatal(err)
	}
	if err := user.Create("Archive", nil); err != nil {
		t.Fatal(err)
	}
	if err := user.Create("Trash", nil); err != nil {
		t.Fatal(err)
	}
	for _, raw := range messages {
		if _, err := user.Append("INBOX", bytes.NewReader(raw), &imap.AppendOptions{
			Time: time.Now().UTC(),
		}); err != nil {
			t.Fatal(err)
		}
	}
	mem.AddUser(user)

	srv := imapserver.New(&imapserver.Options{
		NewSession: func(conn *imapserver.Conn) (imapserver.Session, *imapserver.GreetingData, error) {
			return mem.NewSession(), nil, nil
		},
		InsecureAuth: true,
		Caps:         caps,
	})
	ln, err := tls.Listen("tcp", "127.0.0.1:0", serverTLS)
	if err != nil {
		t.Fatal(err)
	}
	go func() { _ = srv.Serve(ln) }()
	_, portStr, _ := net.SplitHostPort(ln.Addr().String())
	port, _ = strconv.Atoi(portStr)
	return port, func() {
		_ = srv.Close()
		_ = ln.Close()
	}
}

type capturedSMTP struct {
	mu       sync.Mutex
	from     string
	rcpts    []string
	data     string
	authMode string
}

func startTestSMTPServer(t *testing.T, serverTLS *tls.Config, expectedUser, expectedPass string, allowLoginOnly, dropDataReply bool) (port int, captured *capturedSMTP, cleanup func()) {
	t.Helper()
	captured = &capturedSMTP{}
	ln, err := tls.Listen("tcp", "127.0.0.1:0", serverTLS)
	if err != nil {
		t.Fatal(err)
	}
	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			go handleFakeSMTP(conn, expectedUser, expectedPass, allowLoginOnly, dropDataReply, captured)
		}
	}()
	_, portStr, _ := net.SplitHostPort(ln.Addr().String())
	port, _ = strconv.Atoi(portStr)
	return port, captured, func() { _ = ln.Close() }
}

func handleFakeSMTP(conn net.Conn, expectedUser, expectedPass string, allowLoginOnly, dropDataReply bool, cap *capturedSMTP) {
	defer conn.Close()
	w := bufio.NewWriter(conn)
	r := bufio.NewReader(conn)
	writeLine := func(line string) {
		_, _ = w.WriteString(line + "\r\n")
		_ = w.Flush()
	}
	writeLine("220 test.smtp ESMTP")
	authed := false
	for {
		line, err := r.ReadString('\n')
		if err != nil {
			return
		}
		line = strings.TrimRight(line, "\r\n")
		upper := strings.ToUpper(line)
		switch {
		case strings.HasPrefix(upper, "EHLO") || strings.HasPrefix(upper, "HELO"):
			writeLine("250-test.smtp")
			if allowLoginOnly {
				writeLine("250 AUTH LOGIN")
			} else {
				writeLine("250 AUTH PLAIN LOGIN")
			}
		case strings.HasPrefix(upper, "AUTH PLAIN "):
			if allowLoginOnly {
				writeLine("504 Unrecognized authentication type")
				continue
			}
			raw, _ := base64.StdEncoding.DecodeString(strings.TrimSpace(line[len("AUTH PLAIN "):]))
			parts := bytes.Split(raw, []byte{0})
			if len(parts) == 3 && string(parts[1]) == expectedUser && string(parts[2]) == expectedPass {
				authed = true
				cap.mu.Lock()
				cap.authMode = "PLAIN"
				cap.mu.Unlock()
				writeLine("235 Authentication successful")
			} else {
				writeLine("535 Authentication failed")
			}
		case upper == "AUTH LOGIN":
			writeLine("334 " + base64.StdEncoding.EncodeToString([]byte("Username:")))
			uLine, err := r.ReadString('\n')
			if err != nil {
				return
			}
			uRaw, _ := base64.StdEncoding.DecodeString(strings.TrimSpace(uLine))
			writeLine("334 " + base64.StdEncoding.EncodeToString([]byte("Password:")))
			pLine, err := r.ReadString('\n')
			if err != nil {
				return
			}
			pRaw, _ := base64.StdEncoding.DecodeString(strings.TrimSpace(pLine))
			if string(uRaw) == expectedUser && string(pRaw) == expectedPass {
				authed = true
				cap.mu.Lock()
				cap.authMode = "LOGIN"
				cap.mu.Unlock()
				writeLine("235 Authentication successful")
			} else {
				writeLine("535 Authentication failed")
			}
		case strings.HasPrefix(upper, "MAIL FROM:"):
			if !authed {
				writeLine("530 Authentication required")
				continue
			}
			cap.mu.Lock()
			cap.from = strings.Trim(strings.TrimSpace(line[len("MAIL FROM:"):]), "<>")
			cap.mu.Unlock()
			writeLine("250 OK")
		case strings.HasPrefix(upper, "RCPT TO:"):
			cap.mu.Lock()
			cap.rcpts = append(cap.rcpts, strings.Trim(strings.TrimSpace(line[len("RCPT TO:"):]), "<>"))
			cap.mu.Unlock()
			writeLine("250 OK")
		case upper == "DATA":
			writeLine("354 End data with <CR><LF>.<CR><LF>")
			var body strings.Builder
			for {
				dl, err := r.ReadString('\n')
				if err != nil {
					return
				}
				if dl == ".\r\n" || dl == ".\n" {
					break
				}
				body.WriteString(dl)
			}
			cap.mu.Lock()
			cap.data = body.String()
			cap.mu.Unlock()
			if dropDataReply {
				return
			}
			writeLine("250 OK")
		case upper == "QUIT":
			writeLine("221 Bye")
			return
		default:
			writeLine("250 OK")
		}
	}
}

func TestPresetsAndSSRFBlocking(t *testing.T) {
	all := Presets()
	if len(all) < 7 {
		t.Fatalf("expected presets for major providers, got %d", len(all))
	}
	for _, id := range []string{"qq", "163", "126", "gmail", "outlook", "almail", "exmail", "custom"} {
		if _, ok := FindPreset(id); !ok {
			t.Fatalf("missing preset %s", id)
		}
	}
	for _, raw := range []string{"127.0.0.1", "10.0.0.1", "192.168.1.5", "169.254.169.254", "::1", "100.64.0.1"} {
		ip := netip.MustParseAddr(raw)
		if IsPublicAddress(ip) {
			t.Fatalf("expected private/blocked ip %s to be rejected", raw)
		}
	}
	if !IsPublicAddress(netip.MustParseAddr("1.1.1.1")) {
		t.Fatalf("expected public ip to be allowed")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	_, err := dialTCP(ctx, "127.0.0.1", 993, DialOptions{})
	if !errors.Is(err, ErrHostBlocked) {
		t.Fatalf("expected ErrHostBlocked for loopback without AllowPrivateHosts, got %v", err)
	}
}

func TestBuildAndParseMIMEWithAttachmentsAndHTML(t *testing.T) {
	raw, msgID, err := BuildOutgoingMIME(OutgoingMessage{
		From:       "alice@example.com",
		FromName:   "Alice",
		To:         []string{"bob@example.com"},
		Cc:         []string{"carol@example.com"},
		Subject:    "季度汇报与附件",
		Body:       "你好，附件是 Q4 报告。",
		InReplyTo:  "<orig-1@example.com>",
		References: []string{"<orig-0@example.com>", "<orig-1@example.com>"},
		Attachments: []OutgoingAttachment{
			{Filename: "预算表.csv", ContentType: "text/csv", Data: []byte("item,amount\na,100\n")},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if msgID == "" {
		t.Fatalf("expected generated Message-ID")
	}
	parsed, err := ParseMIME(raw, true, 10<<20)
	if err != nil {
		t.Fatal(err)
	}
	if parsed.Subject != "季度汇报与附件" {
		t.Fatalf("unexpected subject: %q", parsed.Subject)
	}
	if parsed.InReplyTo != "<orig-1@example.com>" || len(parsed.References) != 2 {
		t.Fatalf("unexpected reply headers: inReplyTo=%q refs=%v", parsed.InReplyTo, parsed.References)
	}
	if !strings.Contains(parsed.TextBody, "Q4 报告") {
		t.Fatalf("unexpected body: %q", parsed.TextBody)
	}
	if len(parsed.Attachments) != 1 || parsed.Attachments[0].Filename != "预算表.csv" || string(parsed.Attachments[0].Data) != "item,amount\na,100\n" {
		t.Fatalf("unexpected attachments: %+v", parsed.Attachments)
	}

	htmlRaw := "From: sender@example.com\r\nTo: me@example.com\r\nSubject: HTML Test\r\nMIME-Version: 1.0\r\nContent-Type: text/html; charset=UTF-8\r\n\r\n<html><head><style>body{color:red}</style><script>alert(1)</script></head><body><h1>项目进度</h1><p>第一阶段完成</p></body></html>"
	htmlParsed, err := ParseMIME([]byte(htmlRaw), false, 1<<20)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(htmlParsed.TextBody, "alert(1)") || strings.Contains(htmlParsed.TextBody, "color:red") || !strings.Contains(htmlParsed.TextBody, "项目进度") {
		t.Fatalf("unexpected cleaned HTML text: %q", htmlParsed.TextBody)
	}
}

func TestIMAPAndSMTPEndToEnd(t *testing.T) {
	serverTLS, clientTLS := testTLSConfigs(t)
	sample1, _, err := BuildOutgoingMIME(OutgoingMessage{
		From:    "boss@example.com",
		To:      []string{"me@example.com"},
		Subject: "周报提醒",
		Body:    "请在周五前提交本周工作总结。",
		Attachments: []OutgoingAttachment{
			{Filename: "template.txt", ContentType: "text/plain", Data: []byte("weekly template content")},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	sample2, _, err := BuildOutgoingMIME(OutgoingMessage{
		From:    "hr@example.com",
		To:      []string{"me@example.com"},
		Subject: "假期通知",
		Body:    "元旦放假安排见正文。",
	})
	if err != nil {
		t.Fatal(err)
	}

	imapPort, stopIMAP := startTestIMAPServer(t, serverTLS, "me@example.com", "secret-code", [][]byte{sample1, sample2}, imap.CapSet{imap.CapIMAP4rev1: {}, imap.CapUIDPlus: {}})
	defer stopIMAP()
	smtpPort, captured, stopSMTP := startTestSMTPServer(t, serverTLS, "me@example.com", "secret-code", true, false)
	defer stopSMTP()

	cfg := Config{
		Email:    "me@example.com",
		Username: "me@example.com",
		Password: "secret-code",
		Provider: "custom",
		IMAP:     ServerEndpoint{Host: "127.0.0.1", Port: imapPort, Encryption: "tls"},
		SMTP:     ServerEndpoint{Host: "127.0.0.1", Port: smtpPort, Encryption: "tls"},
	}
	opts := DialOptions{AllowPrivateHosts: true, TLSConfig: clientTLS}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	if err := TestIMAP(ctx, cfg, opts); err != nil {
		t.Fatalf("TestIMAP failed: %v", err)
	}
	if err := TestSMTP(ctx, cfg, opts); err != nil {
		t.Fatalf("TestSMTP (LOGIN auth) failed: %v", err)
	}

	folders, err := ListFolders(ctx, cfg, opts)
	if err != nil || len(folders) < 3 {
		t.Fatalf("ListFolders failed: %v folders=%v", err, folders)
	}

	listRes, err := ListMessages(ctx, cfg, opts, ListQuery{Folder: "INBOX", UnreadOnly: true, Limit: 10})
	if err != nil || listRes.TotalMatch != 2 || len(listRes.Messages) != 2 {
		t.Fatalf("ListMessages failed: err=%v res=%+v", err, listRes)
	}

	details, err := FetchMessages(ctx, cfg, opts, "INBOX", []uint32{listRes.Messages[0].UID, listRes.Messages[1].UID}, true, 10<<20)
	if err != nil || len(details) != 2 {
		t.Fatalf("FetchMessages failed: err=%v len=%d", err, len(details))
	}
	foundAttach := false
	for _, d := range details {
		if len(d.Attachments) == 1 && d.Attachments[0].Filename == "template.txt" && string(d.Attachments[0].Data) == "weekly template content" {
			foundAttach = true
		}
	}
	if !foundAttach {
		t.Fatalf("expected attachment template.txt in fetched details: %+v", details)
	}

	// Mark read & archive & delete
	request := OrganizeRequest{Folder: "INBOX", UIDValidity: listRes.Messages[0].UIDValidity, UIDs: []uint32{listRes.Messages[0].UID}, Action: ActionMarkRead}
	stale := request
	stale.UIDValidity++
	if _, err := OrganizeMessages(ctx, cfg, opts, stale); !errors.Is(err, ErrMailboxChanged) {
		t.Fatalf("expected stale folder rejection, got %v", err)
	}
	markRes, err := OrganizeMessages(ctx, cfg, opts, request)
	if err != nil || markRes.Succeeded != 1 {
		t.Fatalf("mark_read failed: err=%v res=%+v", err, markRes)
	}
	request.Action, request.TargetFolder = ActionArchive, "Archive"
	archiveRes, err := OrganizeMessages(ctx, cfg, opts, request)
	if err != nil || archiveRes.Succeeded != 1 || archiveRes.TargetFolder != "Archive" {
		t.Fatalf("archive failed: err=%v res=%+v", err, archiveRes)
	}
	request.Action, request.TargetFolder = ActionDelete, "Trash"
	request.UIDs = []uint32{listRes.Messages[1].UID}
	delRes, err := OrganizeMessages(ctx, cfg, opts, request)
	if err != nil || delRes.Succeeded != 1 || delRes.TargetFolder != "Trash" || delRes.Permanent {
		t.Fatalf("delete (to trash) failed: err=%v res=%+v", err, delRes)
	}

	// Send with attachment over LOGIN-only SMTP server
	sentID, err := SendMessage(ctx, cfg, opts, OutgoingMessage{
		From:    "me@example.com",
		To:      []string{"boss@example.com"},
		Cc:      []string{"pm@example.com"},
		Subject: "Re: 周报提醒",
		Body:    "已提交本周总结，请查收附件。",
		Attachments: []OutgoingAttachment{
			{Filename: "report.md", ContentType: "text/markdown", Data: []byte("# Weekly Report")},
		},
	})
	if err != nil || sentID == "" {
		t.Fatalf("SendMessage failed: err=%v id=%q", err, sentID)
	}
	captured.mu.Lock()
	defer captured.mu.Unlock()
	if captured.authMode != "LOGIN" || captured.from != "me@example.com" || len(captured.rcpts) != 2 {
		t.Fatalf("unexpected captured SMTP: auth=%q from=%q rcpts=%v", captured.authMode, captured.from, captured.rcpts)
	}
	if !strings.Contains(captured.data, "report.md") {
		t.Fatalf("expected attachment filename in raw SMTP data")
	}
	_ = fmt.Sprint(io.EOF)
}

func TestOrganizeRequiresSelectiveRemovalCapability(t *testing.T) {
	serverTLS, clientTLS := testTLSConfigs(t)
	msg := []byte("Subject: selected message\r\n\r\nBody\r\n")
	port, stop := startTestIMAPServer(t, serverTLS, "me@example.com", "test-password", [][]byte{msg}, nil)
	defer stop()
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	cfg := Config{
		Username: "me@example.com", Password: "test-password",
		IMAP: ServerEndpoint{Host: "127.0.0.1", Port: port, Encryption: "tls"},
	}
	opts := DialOptions{AllowPrivateHosts: true, TLSConfig: clientTLS}
	inbox, err := ListMessages(ctx, cfg, opts, ListQuery{Folder: "INBOX"})
	if err != nil || len(inbox.Messages) != 1 {
		t.Fatalf("expected one test message: %+v %v", inbox, err)
	}
	item := inbox.Messages[0]
	req := OrganizeRequest{
		Folder: inbox.Folder, UIDValidity: item.UIDValidity, UIDs: []uint32{item.UID},
		Action: ActionArchive, TargetFolder: "Archive",
	}
	if _, err := OrganizeMessages(ctx, cfg, opts, req); !errors.Is(err, ErrSelectiveExpunge) {
		t.Fatalf("expected refusal before copying: %v", err)
	}
	archive, err := ListMessages(ctx, cfg, opts, ListQuery{Folder: "Archive"})
	if err != nil || len(archive.Messages) != 0 {
		t.Fatalf("expected archive to remain empty: %+v %v", archive, err)
	}
}

func TestSMTPDataReplyLost(t *testing.T) {
	serverTLS, clientTLS := testTLSConfigs(t)
	port, captured, stop := startTestSMTPServer(t, serverTLS, "me@example.com", "test-password", false, true)
	defer stop()
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	cfg := Config{
		Email: "me@example.com", Username: "me@example.com", Password: "test-password",
		SMTP: ServerEndpoint{Host: "127.0.0.1", Port: port, Encryption: "tls"},
	}
	_, err := SendMessage(ctx, cfg, DialOptions{AllowPrivateHosts: true, TLSConfig: clientTLS}, OutgoingMessage{
		To: []string{"recipient@example.com"}, Subject: "Delivery confirmation", Body: "Message completed before the connection closed.",
	})
	if !errors.Is(err, ErrDeliveryUncertain) {
		t.Fatalf("expected an uncertain outcome, got %v", err)
	}
	captured.mu.Lock()
	defer captured.mu.Unlock()
	if !strings.Contains(captured.data, "Subject: Delivery confirmation") {
		t.Fatal("SMTP test server did not receive the message")
	}
}
