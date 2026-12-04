package backend

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"personal-agent/backend-go/migrations"
)

func withTestID(req *http.Request, id string) *http.Request {
	route := chi.NewRouteContext()
	route.URLParams.Add("id", id)
	return req.WithContext(context.WithValue(req.Context(), chi.RouteCtxKey, route))
}

func TestWellFormedText(t *testing.T) {
	for _, example := range []struct {
		input string
		valid bool
	}{
		{`"text \\ud800"`, true},
		{`"text \ud83d\ude42"`, true},
		{`"text \ufffd"`, true},
		{`"text \ud800"`, false},
		{`"text \ud800\u0000"`, false},
		{`"text \udc00"`, false},
		{`null`, false},
	} {
		if got := wellFormedField([]byte(`{"text":`+example.input+`}`), "text"); got != example.valid {
			t.Errorf("field %s well-formed: %v", example.input, got)
		}
	}
}

func TestRuntimeSSE(t *testing.T) {
	var deltas []string
	input := "event: delta\r\ndata: {\r\ndata: \"text\": \"a\\u0000b\"}\r\n\r\nevent: done\rdata: {}\r\r"
	err := readDeltas(strings.NewReader(input), func(text string) error { deltas = append(deltas, text); return nil })
	if err != nil || len(deltas) != 1 || deltas[0] != "a\uFFFDb" {
		t.Fatalf("received %q, error %v", deltas, err)
	}
	err = readDeltas(strings.NewReader("event: error\ndata: {\"code\":\"UPSTREAM_TIMEOUT\"}\n\n"), nil)
	if err != upstreamTimeout {
		t.Fatalf("timeout mapping: %v", err)
	}
	if err := readDeltas(strings.NewReader("event: done\ndata: {}\n"), nil); err != upstreamError {
		t.Fatalf("truncated SSE: %v", err)
	}
}

func TestCredentialBinding(t *testing.T) {
	ctx := context.Background()
	store := credentialStore{dir: t.TempDir()}
	original := binding{"provider", "https://example.com"}
	ref, err := store.write(ctx, original, "example-key")
	if err != nil {
		t.Fatal(err)
	}
	for _, item := range []struct {
		binding binding
		exists  bool
	}{{original, true}, {binding{"different", original.Origin}, false}, {binding{original.ProviderID, "https://example.org"}, false}} {
		found, err := store.exists(ctx, item.binding, ref)
		if err != nil || found != item.exists {
			t.Fatalf("credential binding %+v: found %v, error %v", item, found, err)
		}
	}
}

func integrationDB(t *testing.T) *pgxpool.Pool {
	t.Helper()
	dsn := os.Getenv("TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("set TEST_DATABASE_URL to the Go local test database")
	}
	ctx := context.Background()
	admin, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(admin.Close)
	schema := pgx.Identifier{"go_test_" + strings.ReplaceAll(uuid.NewString(), "-", "")}.Sanitize()
	if _, err := admin.Exec(ctx, "CREATE SCHEMA "+schema); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if _, err := admin.Exec(ctx, "DROP SCHEMA "+schema+" CASCADE"); err != nil {
			t.Error(err)
		}
	})
	config, err := pgxpool.ParseConfig(dsn)
	if err != nil {
		t.Fatal(err)
	}
	config.ConnConfig.RuntimeParams["search_path"] = schema
	db, err := pgxpool.NewWithConfig(ctx, config)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(db.Close)
	applied, err := migrations.Apply(ctx, db)
	contextMigration := slices.Index(applied, "0090_prompt_context.sql")
	documentMigration := slices.Index(applied, "0100_attachment_documents.sql")
	if err != nil || contextMigration < 0 || documentMigration <= contextMigration {
		t.Fatalf("empty migration: %v %v", applied, err)
	}
	applied, err = migrations.Apply(ctx, db)
	if err != nil || len(applied) != 0 {
		t.Fatalf("repeated migration: %v %v", applied, err)
	}
	return db
}

func TestAccountAuditRollbackAndConcurrentOwners(t *testing.T) {
	db := integrationDB(t)
	ctx := context.Background()
	mustExec := func(query string) {
		t.Helper()
		if _, err := db.Exec(ctx, query); err != nil {
			t.Fatal(err)
		}
	}
	mustExec("INSERT INTO accounts (id,role) VALUES ('owner-a','owner'),('owner-b','owner'),('user-a','user')")
	mustExec("ALTER TABLE admin_audit_events ADD CONSTRAINT test_audit_failure CHECK (false)")
	service := Service{db: db}
	patch := func(actor, target string) error {
		req := httptest.NewRequest("PATCH", "/", strings.NewReader(`{"revision":1,"status":"suspended","reason":"test"}`))
		req = withTestID(req, target)
		return service.updateAccount(&request{Request: req, ResponseWriter: httptest.NewRecorder(), id: uuid.NewString(),
			account: account{ID: actor, Role: "owner"}})
	}
	err := patch("owner-a", "user-a")
	if err == nil {
		t.Fatal("audit insert should fail")
	}
	user, err := accountByID(ctx, db, "user-a", false)
	if err != nil || user.Status != "active" || user.Revision != 1 {
		t.Fatalf("business write was not rolled back: %+v %v", user, err)
	}
	mustExec("ALTER TABLE admin_audit_events DROP CONSTRAINT test_audit_failure")

	var wg sync.WaitGroup
	results := make(chan error, 2)
	for _, owner := range []string{"owner-a", "owner-b"} {
		wg.Add(1)
		go func() { defer wg.Done(); results <- patch(owner, owner) }()
	}
	wg.Wait()
	close(results)
	success, rejected := 0, 0
	for err := range results {
		if err == nil {
			success++
			continue
		}
		var issue *apiError
		if errors.As(err, &issue) && issue.Code == "LAST_ACTIVE_OWNER" {
			rejected++
			continue
		}
		t.Error(err)
	}
	var active, logs int
	err = db.QueryRow(ctx, `SELECT (SELECT count(*) FROM accounts WHERE role='owner' AND status='active'),
		(SELECT count(*) FROM admin_audit_events)`).Scan(&active, &logs)
	if err != nil || success != 1 || rejected != 1 || active != 1 || logs != 1 {
		t.Fatalf("success=%d rejected=%d active=%d audit=%d error=%v", success, rejected, active, logs, err)
	}
}

func TestTurnLeaseRecoveryAndPinnedGeneration(t *testing.T) {
	db := integrationDB(t)
	ctx := context.Background()
	old, updated := uuid.NewString(), uuid.NewString()
	for _, version := range []string{old, updated} {
		if _, err := db.Exec(ctx, `INSERT INTO model_config_versions (id,providers,published_by,reason) VALUES ($1,'[]','test','test')`, version); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := db.Exec(ctx, `INSERT INTO model_config_active (version_id) VALUES ($1)`, old); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(ctx, `INSERT INTO accounts (id) VALUES ('test-account')`); err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/internal/v1/models":
			if r.URL.Query().Get("configVersionId") != old {
				t.Error("preparation did not select the active version")
			}
			_, _ = fmt.Fprint(w, `{"models":[{"id":"mock/chat","name":"Mock","providerId":"mock","providerName":"Mock"}]}`)
		case "/internal/v1/llm/stream":
			var input chatInput
			if json.NewDecoder(r.Body).Decode(&input) != nil || input.Version == nil || *input.Version != old {
				t.Error("generation did not use the pinned model version")
				w.WriteHeader(400)
				return
			}
			w.Header().Set("Content-Type", "text/event-stream")
			_, _ = fmt.Fprint(w, "event: delta\ndata: {\"text\":\"pinned response\"}\n\nevent: done\ndata: {}\n\n")
		case "/internal/v1/llm/context":
			_, _ = fmt.Fprint(w, `{"contextWindow":8192,"outputReserve":512,"tokenizer":"utf8","upstreamModel":"chat","systemPrompt":"system","summaryPrompt":"summary"}`)
		default:
			w.WriteHeader(404)
		}
	}))
	defer server.Close()
	client := &runtimeClient{base: server.URL, token: "runtime", timeout: 5 * time.Second}
	service := Service{db: db, runtime: client, models: &modelConfig{db: db, ready: true}}
	makeConversation := func() string {
		t.Helper()
		id := uuid.NewString()
		if _, err := db.Exec(ctx, `INSERT INTO conversations (id,account_id,title) VALUES ($1,'test-account','test')`, id); err != nil {
			t.Fatal(err)
		}
		return id
	}
	enqueue := func(id string) {
		t.Helper()
		req := withTestID(httptest.NewRequest("POST", "/", strings.NewReader(`{"modelId":"mock/chat","content":"hello"}`)), id)
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Idempotency-Key", "once")
		err := service.enqueueTurn(&request{Request: req, ResponseWriter: httptest.NewRecorder(), id: uuid.NewString(), account: account{ID: "test-account"}})
		if err != nil {
			t.Fatal(err)
		}
	}
	first, second := makeConversation(), makeConversation()
	enqueue(first)
	enqueue(second)
	if _, err := db.Exec(ctx, `UPDATE model_config_active SET version_id=$1`, updated); err != nil {
		t.Fatal(err)
	}
	claimed, err := claimTurn(ctx, db, 35*time.Second)
	if err != nil || claimed.turn == nil || claimed.turn.conversationID != first {
		t.Fatalf("first FIFO claim: %+v %v", claimed, err)
	}
	if _, err := db.Exec(ctx, `UPDATE conversation_turns SET lease_expires_at=now()-interval '1 second' WHERE id=$1`, claimed.turn.TurnID); err != nil {
		t.Fatal(err)
	}
	claimed, err = claimTurn(ctx, db, 35*time.Second)
	if err != nil || !claimed.recovered || claimed.turn != nil {
		t.Fatalf("recover claim: %+v %v", claimed, err)
	}
	claimed, err = claimTurn(ctx, db, 35*time.Second)
	if err != nil || claimed.turn == nil || claimed.turn.conversationID != second {
		t.Fatalf("second FIFO claim: %+v %v", claimed, err)
	}
	if err := generateTurn(ctx, db, client, nil, claimed.turn); err != nil {
		t.Fatal(err)
	}
	var status, content string
	err = db.QueryRow(ctx, `SELECT t.status,m.content FROM conversation_turns t JOIN conversation_messages m ON m.id=t.assistant_message_id
		WHERE t.conversation_id=$1`, second).Scan(&status, &content)
	if err != nil || status != "completed" || content != "pinned response" {
		t.Fatalf("generation: %q %q %v", status, content, err)
	}
	events, err := service.eventPage(ctx, "test-account", 0)
	if err != nil || len(events) != 15 || events[4].name != "turn.failed" || !strings.Contains(string(events[4].data), "GENERATION_INTERRUPTED") ||
		events[7].name != "turn.step" || events[8].name != "turn.step" || events[9].name != "turn.step" ||
		events[10].name != "turn.context" || events[11].name != "turn.step" || events[12].name != "turn.step" ||
		events[13].name != "message.delta" || events[14].name != "turn.completed" {
		t.Fatalf("generation events: %v %v", events, err)
	}
}

func TestConcurrentFirstTurnAndGenerationFailure(t *testing.T) {
	db := integrationDB(t)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if _, err := db.Exec(ctx, "INSERT INTO accounts (id) VALUES ('first'), ('second')"); err != nil {
		t.Fatal(err)
	}
	arrivals := make(chan struct{}, 2)
	release := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/internal/v1/models" {
			w.WriteHeader(503)
			return
		}
		select {
		case arrivals <- struct{}{}:
		default:
		}
		select {
		case <-release:
		case <-r.Context().Done():
			return
		}
		_, _ = fmt.Fprint(w, `{"models":[{"id":"mock/chat","name":"Mock","providerId":"mock","providerName":"Mock"}]}`)
	}))
	defer server.Close()
	client := &runtimeClient{base: server.URL, token: "runtime", timeout: 5 * time.Second}
	service := Service{db: db, runtime: client}
	submit := func(accountID, model string) (firstTurnResult, error) {
		body := fmt.Sprintf(`{"modelId":%q,"content":"first message"}`, model)
		req := httptest.NewRequestWithContext(ctx, "POST", "/", strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Idempotency-Key", "same-key")
		out := httptest.NewRecorder()
		var result firstTurnResult
		err := service.createConversation(&request{Request: req, ResponseWriter: out, id: uuid.NewString(), account: account{ID: accountID}})
		if err == nil {
			err = json.Unmarshal(out.Body.Bytes(), &result)
		}
		return result, err
	}
	type reply struct {
		result firstTurnResult
		err    error
	}
	replies := make(chan reply, 2)
	for range 2 {
		go func() {
			result, err := submit("first", "mock/chat")
			replies <- reply{result, err}
		}()
	}
	for range 2 {
		select {
		case <-arrivals:
		case <-ctx.Done():
			close(release)
			t.Fatal("both submissions must reach model preparation")
		}
	}
	close(release)
	a, b := <-replies, <-replies
	if a.err != nil || b.err != nil || a.result.ID == "" || a.result != b.result {
		t.Fatalf("concurrent first submissions: %+v %+v", a, b)
	}
	if _, err := submit("second", "unknown/chat"); !errors.Is(err, modelMissing) {
		t.Fatalf("unknown model: %v", err)
	}
	var conversations, turns, messages, secondEvents int
	err := db.QueryRow(ctx, `SELECT (SELECT count(*) FROM conversations), (SELECT count(*) FROM conversation_turns),
		(SELECT count(*) FROM conversation_messages),
		(SELECT count(*) FROM conversation_account_events WHERE account_id='second')`).
		Scan(&conversations, &turns, &messages, &secondEvents)
	if err != nil || conversations != 1 || turns != 1 || messages != 2 || secondEvents != 0 {
		t.Fatalf("conversation counts: %d %d %d %d %v", conversations, turns, messages, secondEvents, err)
	}
	claimed, err := claimTurn(ctx, db, 35*time.Second)
	if err != nil || claimed.turn == nil || claimed.turn.TurnID != a.result.TurnID {
		t.Fatalf("claim: %+v %v", claimed, err)
	}
	if err := generateTurn(ctx, db, client, nil, claimed.turn); err != nil {
		t.Fatal(err)
	}
	var status, content string
	err = db.QueryRow(ctx, `SELECT t.status,m.content FROM conversation_turns t JOIN conversation_messages m ON m.id=t.user_message_id
		WHERE t.id=$1`, a.result.TurnID).Scan(&status, &content)
	if err != nil || status != "failed" || content != "first message" {
		t.Fatalf("failed generation: %q %q %v", status, content, err)
	}
	events, err := service.eventPage(ctx, "first", 0)
	if err != nil || len(events) != 5 || events[0].name != "conversation.created" || events[1].name != "turn.queued" || events[4].name != "turn.failed" {
		t.Fatalf("first turn events: %v %v", events, err)
	}
	other, err := submit("second", "mock/chat")
	if err != nil || other.ID == "" || other.ID == a.result.ID {
		t.Fatalf("account-scoped key: %+v %v", other, err)
	}
}
