package backend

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
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapserver"
	"github.com/emersion/go-imap/v2/imapserver/imapmemserver"
	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"personal-agent/backend-go/internal/mailclient"
	"personal-agent/backend-go/internal/skills"
)

func testMailTLS(t *testing.T) (*tls.Config, *tls.Config) {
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
	return &tls.Config{
			Certificates: []tls.Certificate{{Certificate: [][]byte{der}, PrivateKey: key}},
			MinVersion:   tls.VersionTLS12,
		}, &tls.Config{
			RootCAs:    pool,
			ServerName: "127.0.0.1",
			MinVersion: tls.VersionTLS12,
		}
}

type testSMTPRecorder struct {
	mu    sync.Mutex
	sends []struct {
		from  string
		rcpts []string
		data  string
	}
}

func startBackendTestMailServers(t *testing.T, username, password string, messages [][]byte) (imapPort, smtpPort int, rec *testSMTPRecorder, dialOpts mailclient.DialOptions, cleanup func()) {
	t.Helper()
	serverTLS, clientTLS := testMailTLS(t)

	mem := imapmemserver.New()
	user := imapmemserver.NewUser(username, password)
	for _, folder := range []string{"INBOX", "Archive", "Trash"} {
		if err := user.Create(folder, nil); err != nil {
			t.Fatal(err)
		}
	}
	for _, raw := range messages {
		if _, err := user.Append("INBOX", bytes.NewReader(raw), &imap.AppendOptions{Time: time.Now().UTC()}); err != nil {
			t.Fatal(err)
		}
	}
	mem.AddUser(user)
	imapSrv := imapserver.New(&imapserver.Options{
		NewSession: func(*imapserver.Conn) (imapserver.Session, *imapserver.GreetingData, error) {
			return mem.NewSession(), nil, nil
		},
		InsecureAuth: true,
		Caps:         imap.CapSet{imap.CapIMAP4rev1: {}, imap.CapMove: {}, imap.CapUIDPlus: {}},
	})
	imapLn, err := tls.Listen("tcp", "127.0.0.1:0", serverTLS)
	if err != nil {
		t.Fatal(err)
	}
	go func() { _ = imapSrv.Serve(imapLn) }()
	_, imapPortStr, _ := net.SplitHostPort(imapLn.Addr().String())
	imapPort, _ = strconv.Atoi(imapPortStr)

	rec = &testSMTPRecorder{}
	smtpLn, err := tls.Listen("tcp", "127.0.0.1:0", serverTLS)
	if err != nil {
		t.Fatal(err)
	}
	go func() {
		for {
			conn, err := smtpLn.Accept()
			if err != nil {
				return
			}
			go func(c net.Conn) {
				defer c.Close()
				r := bufio.NewReader(c)
				w := bufio.NewWriter(c)
				say := func(s string) {
					_, _ = w.WriteString(s + "\r\n")
					_ = w.Flush()
				}
				say("220 test.smtp ESMTP")
				var curFrom string
				var curRcpts []string
				for {
					line, err := r.ReadString('\n')
					if err != nil {
						return
					}
					line = strings.TrimRight(line, "\r\n")
					upper := strings.ToUpper(line)
					switch {
					case strings.HasPrefix(upper, "EHLO") || strings.HasPrefix(upper, "HELO"):
						say("250-test.smtp")
						say("250 AUTH PLAIN")
					case strings.HasPrefix(upper, "AUTH PLAIN "):
						raw, _ := base64.StdEncoding.DecodeString(strings.TrimSpace(line[len("AUTH PLAIN "):]))
						parts := bytes.Split(raw, []byte{0})
						if len(parts) == 3 && string(parts[1]) == username && string(parts[2]) == password {
							say("235 OK")
						} else {
							say("535 Invalid")
						}
					case strings.HasPrefix(upper, "MAIL FROM:"):
						curFrom = strings.Trim(strings.TrimSpace(line[len("MAIL FROM:"):]), "<>")
						curRcpts = nil
						say("250 OK")
					case strings.HasPrefix(upper, "RCPT TO:"):
						curRcpts = append(curRcpts, strings.Trim(strings.TrimSpace(line[len("RCPT TO:"):]), "<>"))
						say("250 OK")
					case upper == "DATA":
						say("354 Data")
						var b strings.Builder
						for {
							dl, err := r.ReadString('\n')
							if err != nil {
								return
							}
							if dl == ".\r\n" || dl == ".\n" {
								break
							}
							b.WriteString(dl)
						}
						rec.mu.Lock()
						rec.sends = append(rec.sends, struct {
							from  string
							rcpts []string
							data  string
						}{from: curFrom, rcpts: append([]string(nil), curRcpts...), data: b.String()})
						rec.mu.Unlock()
						say("250 OK")
					case upper == "QUIT":
						say("221 Bye")
						return
					default:
						say("250 OK")
					}
				}
			}(conn)
		}
	}()
	_, smtpPortStr, _ := net.SplitHostPort(smtpLn.Addr().String())
	smtpPort, _ = strconv.Atoi(smtpPortStr)

	dialOpts = mailclient.DialOptions{AllowPrivateHosts: true, TLSConfig: clientTLS}
	cleanup = func() {
		_ = imapSrv.Close()
		_ = imapLn.Close()
		_ = smtpLn.Close()
	}
	return imapPort, smtpPort, rec, dialOpts, cleanup
}

func withChiParams(req *http.Request, params map[string]string) *http.Request {
	route := chi.NewRouteContext()
	for k, v := range params {
		route.URLParams.Add(k, v)
	}
	return req.WithContext(context.WithValue(req.Context(), chi.RouteCtxKey, route))
}

func TestEmailSkillSettingsAndLockedMarketplaceSkill(t *testing.T) {
	db := integrationDB(t)
	ctx := t.Context()
	const owner = "email-admin-owner"
	if _, err := db.Exec(ctx, "INSERT INTO accounts(id,role) VALUES ($1,'owner')", owner); err != nil {
		t.Fatal(err)
	}
	service := Service{db: db}

	callSettings := func(method, role, body string, handler endpoint) (emailSkillSettings, error) {
		out := httptest.NewRecorder()
		req := httptest.NewRequestWithContext(ctx, method, "/v1/admin/email-skill-settings", strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		err := ownerOnly(handler)(&request{Request: req, ResponseWriter: out, id: uuid.NewString(), account: account{ID: owner, Role: role}})
		var s emailSkillSettings
		if err == nil && (out.Code != http.StatusOK || json.Unmarshal(out.Body.Bytes(), &s) != nil) {
			t.Fatalf("unexpected settings response: %d %s", out.Code, out.Body)
		}
		return s, err
	}

	initial, err := callSettings(http.MethodGet, "owner", "", service.getEmailSkillSettings)
	if err != nil || initial.ListLimit != 50 || initial.BatchReadLimit != 10 || initial.MaxTotalReadLimit != 50 || initial.MaxAttachmentMB != 20 {
		t.Fatalf("unexpected default email settings: %+v err=%v", initial, err)
	}
	if _, err := callSettings(http.MethodPut, "operator", `{"listLimit":60,"batchReadLimit":10,"maxTotalReadLimit":60,"maxAttachmentMB":20,"revision":1}`, service.updateEmailSkillSettings); !errors.Is(err, forbidden) {
		t.Fatalf("expected forbidden for operator, got %v", err)
	}
	if _, err := callSettings(http.MethodPut, "owner", `{"listLimit":60,"batchReadLimit":20,"maxTotalReadLimit":10,"maxAttachmentMB":20,"revision":1}`, service.updateEmailSkillSettings); err == nil {
		t.Fatalf("expected error when maxTotalReadLimit < batchReadLimit")
	}

	updated, err := callSettings(http.MethodPut, "owner", `{"listLimit":80,"batchReadLimit":5,"maxTotalReadLimit":25,"maxAttachmentMB":15,"revision":1}`, service.updateEmailSkillSettings)
	if err != nil || updated.ListLimit != 80 || updated.BatchReadLimit != 5 || updated.MaxTotalReadLimit != 25 || updated.MaxAttachmentMB != 15 || updated.Revision != 2 {
		t.Fatalf("unexpected updated settings: %+v err=%v", updated, err)
	}
	if _, err := callSettings(http.MethodPut, "owner", `{"listLimit":40,"batchReadLimit":5,"maxTotalReadLimit":25,"maxAttachmentMB":15,"revision":1}`, service.updateEmailSkillSettings); err == nil {
		t.Fatalf("expected revision conflict for stale revision")
	}

	// Verify email-management skill is always enabled and locked against disable/delete.
	catalog, err := accountSkillCatalog(ctx, db, owner, true)
	if err != nil {
		t.Fatal(err)
	}
	foundLocked := false
	for _, item := range catalog {
		if item.ID == skills.EmailManagementID {
			foundLocked = item.Locked && item.State == skillEnabled
		}
	}
	if !foundLocked {
		t.Fatalf("expected %s to be locked and enabled in catalog", skills.EmailManagementID)
	}
	for _, attempt := range []struct {
		method string
		body   string
	}{
		{http.MethodPatch, `{"action":"disable"}`},
		{http.MethodDelete, ``},
	} {
		out := httptest.NewRecorder()
		req := withChiParams(httptest.NewRequestWithContext(ctx, attempt.method, "/v1/skills/"+skills.EmailManagementID, strings.NewReader(attempt.body)), map[string]string{"skillID": skills.EmailManagementID})
		req.Header.Set("Content-Type", "application/json")
		err := service.changeSkill(&request{Request: req, ResponseWriter: out, id: uuid.NewString(), account: account{ID: owner, Role: "owner"}})
		if !errors.Is(err, skillLockedError) {
			t.Fatalf("expected skillLockedError for %s %s, got %v", attempt.method, attempt.body, err)
		}
	}
}

func TestMailboxCRUDAndBatchedSummaryAndConfirmWorkflow(t *testing.T) {
	db := integrationDB(t)
	ctx := t.Context()
	const userID = "email-flow-user"
	if _, err := db.Exec(ctx, "INSERT INTO accounts(id,role) VALUES ($1,'user')", userID); err != nil {
		t.Fatal(err)
	}
	// Seed 12 emails so with batch_read_limit=5 we exercise 3 staged batches (5 + 5 + 2).
	var seedMessages [][]byte
	for i := 1; i <= 12; i++ {
		raw, _, err := mailclient.BuildOutgoingMIME(mailclient.OutgoingMessage{
			From:    fmt.Sprintf("sender%d@example.com", i),
			To:      []string{"me@example.com"},
			Subject: fmt.Sprintf("项目进展周报 #%02d", i),
			Body:    fmt.Sprintf("第 %d 封邮件正文：核心里程碑 M%d 已完成。", i, i),
		})
		if err != nil {
			t.Fatal(err)
		}
		seedMessages = append(seedMessages, raw)
	}

	imapPort, smtpPort, smtpRec, dialOpts, stopMail := startBackendTestMailServers(t, "me@example.com", "app-pass-123", seedMessages)
	defer stopMail()

	creds := credentialStore{dir: t.TempDir()}
	service := Service{db: db, mailCreds: &creds, mailDialOpts: dialOpts}

	// 1. Create authorized mailbox
	createBody := fmt.Sprintf(`{
		"label":"工作邮箱","email":"me@example.com","provider":"custom",
		"imapHost":"127.0.0.1","imapPort":%d,"imapEncryption":"tls",
		"smtpHost":"127.0.0.1","smtpPort":%d,"smtpEncryption":"tls",
		"username":"me@example.com","password":"app-pass-123"
	}`, imapPort, smtpPort)
	out := httptest.NewRecorder()
	req := httptest.NewRequestWithContext(ctx, http.MethodPost, "/v1/profile/mailboxes", strings.NewReader(createBody))
	req.Header.Set("Content-Type", "application/json")
	if err := service.createMailbox(&request{Request: req, ResponseWriter: out, id: uuid.NewString(), account: account{ID: userID}}); err != nil {
		t.Fatalf("createMailbox failed: %v", err)
	}
	var createRes struct {
		Mailbox accountMailbox      `json:"mailbox"`
		Verify  mailboxVerifyResult `json:"verify"`
	}
	if out.Code != http.StatusCreated || json.Unmarshal(out.Body.Bytes(), &createRes) != nil || !createRes.Verify.OK || !createRes.Mailbox.IsDefault {
		t.Fatalf("unexpected createMailbox result: code=%d body=%s", out.Code, out.Body.String())
	}

	// Verify SSRF block when AllowPrivateHosts is false
	strictSvc := Service{db: db, mailCreds: &creds}
	strictOut := httptest.NewRecorder()
	strictReq := httptest.NewRequestWithContext(ctx, http.MethodPost, "/v1/profile/mailboxes/test", strings.NewReader(createBody))
	strictReq.Header.Set("Content-Type", "application/json")
	if err := strictSvc.testMailboxDraft(&request{Request: strictReq, ResponseWriter: strictOut, id: uuid.NewString(), account: account{ID: userID}}); err != nil {
		t.Fatalf("testMailboxDraft returned error: %v", err)
	}
	var blockedRes mailboxVerifyResult
	if json.Unmarshal(strictOut.Body.Bytes(), &blockedRes) != nil || blockedRes.OK || blockedRes.ErrorCode != "MAILBOX_HOST_BLOCKED" {
		t.Fatalf("expected SSRF block without AllowPrivateHosts, got: %s", strictOut.Body.String())
	}

	// 2. Lower batch_read_limit to 5 via DB so 12 emails trigger 3 staged batches.
	if _, err := db.Exec(ctx, "UPDATE email_skill_settings SET batch_read_limit=5, max_total_read_limit=20 WHERE singleton"); err != nil {
		t.Fatal(err)
	}

	// Fake runtime for skill-analysis (email_plan + email_batch_summary).
	batchSummaryCalls := 0
	var plannedAction string
	runtimeSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/internal/v1/llm/skill-analysis" {
			http.NotFound(w, r)
			return
		}
		var reqBody struct {
			Operation string `json:"operation"`
			Content   string `json:"content"`
		}
		if err := json.NewDecoder(r.Body).Decode(&reqBody); err != nil {
			http.Error(w, err.Error(), 400)
			return
		}
		switch reqBody.Operation {
		case "email_plan":
			var analysis string
			switch plannedAction {
			case "summarize":
				analysis = fmt.Sprintf(`{"clarify":false,"mailboxId":%q,"action":"summarize_emails","folder":"INBOX","filter":{"limit":12}}`, createRes.Mailbox.ID)
			case "compose":
				analysis = fmt.Sprintf(`{"clarify":false,"mailboxId":%q,"action":"compose","compose":{"to":["boss@example.com"],"subject":"初始周报主题","body":"初始正文内容"}}`, createRes.Mailbox.ID)
			case "archive":
				analysis = fmt.Sprintf(`{"clarify":false,"mailboxId":%q,"action":"archive","folder":"INBOX","filter":{"limit":3}}`, createRes.Mailbox.ID)
			}
			_ = json.NewEncoder(w).Encode(object{"analysis": analysis})
		case "email_batch_summary":
			batchSummaryCalls++
			var input struct {
				BatchIndex int `json:"batchIndex"`
				Emails     []struct {
					UID     uint32 `json:"uid"`
					Subject string `json:"subject"`
					From    string `json:"from"`
					Date    string `json:"date"`
				} `json:"emails"`
			}
			_ = json.Unmarshal([]byte(reqBody.Content), &input)
			items := make([]emailBatchSummaryItem, 0, len(input.Emails))
			for _, em := range input.Emails {
				items = append(items, emailBatchSummaryItem{
					UID:       em.UID,
					Subject:   em.Subject,
					From:      em.From,
					Date:      em.Date,
					KeyPoints: []string{"总结要点 " + em.Subject},
				})
			}
			rawSum, _ := json.Marshal(emailBatchSummary{
				BatchOverview: fmt.Sprintf("第 %d 批共 %d 封邮件整理完成", input.BatchIndex, len(items)),
				Items:         items,
			})
			_ = json.NewEncoder(w).Encode(object{"analysis": string(rawSum)})
		}
	}))
	defer runtimeSrv.Close()

	client := &runtimeClient{base: runtimeSrv.URL, token: "fixture", timeout: 5 * time.Second}

	// Create conversation & helper to create generating turns.
	convID := uuid.NewString()
	if _, err := db.Exec(ctx, "INSERT INTO conversations(id,account_id,title) VALUES ($1,$2,'邮箱测试')", convID, userID); err != nil {
		t.Fatal(err)
	}
	def, _ := skills.Find(skills.EmailManagementID)
	pinned := pinnedSkill{Definition: def, Instructions: def.Prompt}

	newGeneratingTurn := func(promptText string) *turn {
		t.Helper()
		if _, err := db.Exec(ctx, "UPDATE conversation_turns SET status='completed', lease_expires_at=NULL WHERE conversation_id=$1 AND status='generating'", convID); err != nil {
			t.Fatal(err)
		}
		turnID := uuid.NewString()
		userMsgID := uuid.NewString()
		asstMsgID := uuid.NewString()
		if _, err := db.Exec(ctx, `INSERT INTO conversation_turns(id,conversation_id,idempotency_key,user_message_id,assistant_message_id,model_id,request_id,status,lease_expires_at)
			VALUES ($1,$2,$3,$4,$5,'test/model',$6,'generating',clock_timestamp()+interval '5 minutes')`,
			turnID, convID, "k:"+turnID, userMsgID, asstMsgID, uuid.NewString()); err != nil {
			t.Fatal(err)
		}
		if _, err := db.Exec(ctx, "INSERT INTO conversation_messages(id,conversation_id,turn_id,role,content) VALUES ($1,$2,$3,'user',$4),($5,$2,$3,'assistant','')",
			userMsgID, convID, turnID, promptText, asstMsgID); err != nil {
			t.Fatal(err)
		}
		return &turn{
			turnIDs:        turnIDs{TurnID: turnID, UserID: userMsgID, AssistantID: asstMsgID},
			conversationID: convID,
			accountID:      userID,
			modelID:        "test/model",
			requestID:      uuid.NewString(),
			timeZone:       "Asia/Shanghai",
			dispatchKind:   "interactive",
		}
	}

	// 3. Test batched summary (12 emails with batch_read_limit=5 -> 3 batches)
	plannedAction = "summarize"
	sumTurn := newGeneratingTurn("帮我总结收件箱里最近 12 封邮件")
	sumHarness := turnHarness{turnExecution: turnExecution{db: db, client: client, turn: sumTurn, mailCreds: &creds, mailDialOpts: dialOpts}}
	chatIn := chatInput{
		contextInput: contextInput{ModelID: "test/model"},
		Messages:     []message{{Role: "user", Content: "帮我总结收件箱里最近 12 封邮件"}},
	}
	skillCtx := context.WithValue(ctx, skillRevisionKey{}, int64(0))
	if err := sumHarness.runEmailManagementSkill(skillCtx, nil, modelBudget{OutputReserve: 2048}, &chatIn, message{Role: "user", Content: "帮我总结收件箱里最近 12 封邮件"}, pinned, "explicit"); err != nil {
		t.Fatalf("runEmailManagementSkill summarize failed: %v", err)
	}
	if batchSummaryCalls != 3 {
		t.Fatalf("expected 3 staged batch summaries for 12 emails (batchSize=5), got %d", batchSummaryCalls)
	}
	if len(chatIn.Messages) < 2 || !strings.Contains(chatIn.Messages[0].Content, `"batchesCompleted":3`) {
		t.Fatalf("expected batched summary evidence injected into chatInput, got %+v", chatIn.Messages)
	}

	// 4. Test editable compose draft -> confirm with edits -> idempotency replay -> stale check
	plannedAction = "compose"
	compTurn := newGeneratingTurn("帮我给老板发一封周报邮件")
	compHarness := turnHarness{turnExecution: turnExecution{db: db, client: client, turn: compTurn, mailCreds: &creds, mailDialOpts: dialOpts}}
	compIn := chatInput{contextInput: contextInput{ModelID: "test/model"}, Messages: []message{{Role: "user", Content: "帮我给老板发一封周报邮件"}}}
	if err := compHarness.runEmailManagementSkill(skillCtx, nil, modelBudget{OutputReserve: 2048}, &compIn, message{Role: "user", Content: "帮我给老板发一封周报邮件"}, pinned, "explicit"); err != nil {
		t.Fatalf("runEmailManagementSkill compose failed: %v", err)
	}
	if compTurn.stagedEmailDraft == nil || compTurn.stagedEmailDraft.kind != emailDraftKindCompose || compTurn.directReply == "" {
		t.Fatalf("expected staged compose draft and directReply, got draft=%+v reply=%q", compTurn.stagedEmailDraft, compTurn.directReply)
	}
	tx, err := db.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if err := finishEmailDraft(ctx, tx, compTurn, nil, object{}); err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}

	draftID := compTurn.stagedEmailDraft.id
	confirmPayload := fmt.Sprintf(`{
		"mailboxId":%q,
		"to":["edited-boss@example.com"],
		"cc":["pm@example.com"],
		"subject":"用户手动修改后的周报主题",
		"body":"用户修改后的正文内容。",
		"attachmentIds":[]
	}`, createRes.Mailbox.ID)

	sendConfirm := func(idemKey string) (*httptest.ResponseRecorder, error) {
		recOut := httptest.NewRecorder()
		r := withChiParams(httptest.NewRequestWithContext(ctx, http.MethodPost, "/v1/conversations/"+convID+"/email-drafts/"+draftID+"/confirm", strings.NewReader(confirmPayload)),
			map[string]string{"id": convID, "draftID": draftID})
		r.Header.Set("Content-Type", "application/json")
		if idemKey != "" {
			r.Header.Set("Idempotency-Key", idemKey)
		}
		return recOut, service.confirmEmailDraft(&request{Request: r, ResponseWriter: recOut, id: uuid.NewString(), account: account{ID: userID}})
	}

	resp1, err := sendConfirm("idem-1")
	if err != nil || resp1.Code != http.StatusOK {
		t.Fatalf("confirmEmailDraft failed: err=%v code=%d body=%s", err, resp1.Code, resp1.Body.String())
	}
	// Replay with same Idempotency-Key must not re-send.
	resp2, err := sendConfirm("idem-1")
	if err != nil || resp2.Code != http.StatusOK {
		t.Fatalf("idempotent replay failed: err=%v code=%d", err, resp2.Code)
	}
	// Different key after execution must be rejected as stale.
	if _, err := sendConfirm("idem-2"); !errors.Is(err, emailDraftStale) {
		t.Fatalf("expected emailDraftStale on second send with new key, got %v", err)
	}

	smtpRec.mu.Lock()
	if len(smtpRec.sends) != 1 || smtpRec.sends[0].from != "me@example.com" || len(smtpRec.sends[0].rcpts) != 2 {
		t.Fatalf("expected exactly 1 SMTP send to edited recipients, got %+v", smtpRec.sends)
	}
	smtpRec.mu.Unlock()

	// 5. Test organize draft (archive) with partial UID selection & confirm
	plannedAction = "archive"
	orgTurn := newGeneratingTurn("帮我归档最近 3 封邮件")
	orgHarness := turnHarness{turnExecution: turnExecution{db: db, client: client, turn: orgTurn, mailCreds: &creds, mailDialOpts: dialOpts}}
	orgIn := chatInput{contextInput: contextInput{ModelID: "test/model"}, Messages: []message{{Role: "user", Content: "帮我归档最近 3 封邮件"}}}
	if err := orgHarness.runEmailManagementSkill(skillCtx, nil, modelBudget{OutputReserve: 2048}, &orgIn, message{Role: "user", Content: "帮我归档最近 3 封邮件"}, pinned, "explicit"); err != nil {
		t.Fatalf("runEmailManagementSkill archive failed: %v", err)
	}
	if orgTurn.stagedEmailDraft == nil || orgTurn.stagedEmailDraft.kind != emailDraftKindOrganize {
		t.Fatalf("expected organize draft, got %+v", orgTurn.stagedEmailDraft)
	}
	tx2, err := db.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if err := finishEmailDraft(ctx, tx2, orgTurn, nil, object{}); err != nil {
		t.Fatal(err)
	}
	if err := tx2.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	orgPayload := orgTurn.stagedEmailDraft.payload.(emailOrganizePayload)
	if len(orgPayload.Items) != 3 {
		t.Fatalf("expected 3 organize candidates, got %d", len(orgPayload.Items))
	}
	orgDraftID := orgTurn.stagedEmailDraft.id
	orgConfirmOut := httptest.NewRecorder()
	orgReq := withChiParams(httptest.NewRequestWithContext(ctx, http.MethodPost, "/v1/conversations/"+convID+"/email-drafts/"+orgDraftID+"/confirm",
		strings.NewReader(fmt.Sprintf(`{"selectedUids":[%d]}`, orgPayload.Items[0].UID))),
		map[string]string{"id": convID, "draftID": orgDraftID})
	orgReq.Header.Set("Content-Type", "application/json")
	if err := service.confirmEmailDraft(&request{Request: orgReq, ResponseWriter: orgConfirmOut, id: uuid.NewString(), account: account{ID: userID}}); err != nil {
		t.Fatalf("confirm organize failed: %v", err)
	}
	if !strings.Contains(orgConfirmOut.Body.String(), `"succeeded":1`) || !strings.Contains(orgConfirmOut.Body.String(), `"status":"executed"`) {
		t.Fatalf("unexpected organize confirm output: %s", orgConfirmOut.Body.String())
	}

	// 6. Test file library filter accepts source=email_attachment and returns sourceKind/sourceMeta
	fileID := uuid.NewString()
	if _, err := db.Exec(ctx, "INSERT INTO stored_objects(id,object_key,filename,content_type,size_bytes) VALUES ($1,$2,'invoice.pdf','application/pdf',1024)",
		fileID, "files/"+fileID); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(ctx, `INSERT INTO conversation_files(object_id,conversation_id,generated,source_kind,source_meta)
		VALUES ($1,$2,false,'email_attachment','{"emailSubject":"发票通知","mailboxEmail":"me@example.com"}')`, fileID, convID); err != nil {
		t.Fatal(err)
	}
	// Email attachments must not consume manual upload quota.
	quota, err := readAttachmentQuota(ctx, db, userID, convID, "")
	if err != nil || quota.Remaining != quota.Limit {
		t.Fatalf("expected email_attachment not to consume upload quota: %+v err=%v", quota, err)
	}
	libOut := httptest.NewRecorder()
	libReq := httptest.NewRequestWithContext(ctx, http.MethodGet, "/v1/files?source=email_attachment", nil)
	if err := service.listAccountFiles(&request{Request: libReq, ResponseWriter: libOut, id: uuid.NewString(), account: account{ID: userID}}); err != nil {
		t.Fatalf("listAccountFiles failed: %v", err)
	}
	if !strings.Contains(libOut.Body.String(), `"sourceKind":"email_attachment"`) || !strings.Contains(libOut.Body.String(), `发票通知`) {
		t.Fatalf("expected email_attachment with sourceMeta in file library, got: %s", libOut.Body.String())
	}
}
