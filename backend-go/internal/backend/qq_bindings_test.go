package backend

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"personal-agent/backend-go/internal/im"
)

type qqTestConnection struct {
	inbound  chan im.Event
	outbound chan im.Reply
}

func (q *qqTestConnection) Verify(context.Context) error { return nil }

func (q *qqTestConnection) Run(ctx context.Context, ingest func(context.Context, im.Event) error, status func(bool)) {
	status(true)
	for {
		select {
		case <-ctx.Done():
			return
		case event := <-q.inbound:
			if ingest(ctx, event) != nil {
				return
			}
		}
	}
}

func (q *qqTestConnection) Send(ctx context.Context, reply im.Reply) error {
	select {
	case q.outbound <- reply:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func TestQQAccountBindings(t *testing.T) {
	db := integrationDB(t)
	ctx, cancel := context.WithTimeout(t.Context(), 25*time.Second)
	defer cancel()
	if _, err := db.Exec(ctx, "INSERT INTO accounts(id) VALUES ('alice'),('bob')"); err != nil {
		t.Fatal(err)
	}
	modelCalls := make(chan string, 4)
	runtime := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/internal/v1/models":
			fmt.Fprint(w, `{"models":[{"id":"mock/chat","name":"测试模型","providerId":"mock","providerName":"Mock"}]}`)
		case "/internal/v1/llm/context":
			fmt.Fprint(w, `{"contextWindow":8192,"outputReserve":1024,"tokenizer":"utf8","upstreamModel":"test","systemPrompt":"system","summaryPrompt":"summary"}`)
		case "/internal/v1/llm/stream":
			var input chatInput
			if err := json.NewDecoder(r.Body).Decode(&input); err != nil {
				t.Error(err)
				return
			}
			data, _ := json.Marshal(input.Messages)
			modelCalls <- string(data)
			fmt.Fprint(w, "event: delta\ndata: {\"text\":\"收到\"}\n\nevent: done\ndata: {}\n\n")
		default:
			http.NotFound(w, r)
		}
	}))
	defer runtime.Close()
	t.Setenv("IM_CREDENTIAL_KEY", base64.StdEncoding.EncodeToString(make([]byte, 32)))
	t.Setenv("LLM_RUNTIME_URL", runtime.URL)
	t.Setenv("RUNTIME_SERVICE_TOKEN", "qq-test-runtime")
	t.Setenv("CONVERSATION_DISPATCH_MODE", "postgres")
	client, err := newRuntimeClient()
	if err != nil {
		t.Fatal(err)
	}
	config, err := newQQBindings()
	if err != nil {
		t.Fatal(err)
	}
	a := &qqTestConnection{make(chan im.Event, 8), make(chan im.Reply, 8)}
	b := &qqTestConnection{make(chan im.Event, 8), make(chan im.Reply, 8)}
	config.connect = func(appID, secret string) (qqConnection, error) {
		switch {
		case appID == "111" && (secret == "alice-secret" || secret == "alice-new-secret"):
			return a, nil
		case appID == "222" && secret == "bob-secret":
			return b, nil
		default:
			return nil, im.ErrSendRejected
		}
	}
	service := &Service{db: db, runtime: client, qq: config}
	var routes = make(map[string]endpoint)
	service.qqRoutes(func(method, path string, ep endpoint) { routes[method+" "+path] = ep })
	call := func(owner, method string, body object, status int) *qqBinding {
		t.Helper()
		payload, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		req := httptest.NewRequest(method, qqBindingPath, strings.NewReader(string(payload))).WithContext(ctx)
		req.Header.Set("Content-Type", "application/json")
		recorder := httptest.NewRecorder()
		r := &request{Request: req, ResponseWriter: recorder, id: "test", account: account{ID: owner}}
		if err := routes[method+" "+qqBindingPath](r); err != nil {
			r.fail(err)
		}
		result := recorder.Result()
		defer result.Body.Close()
		if result.StatusCode != status || strings.Contains(recorder.Body.String(), "-secret") {
			t.Fatalf("unexpected status or leaked credential: %d %s", result.StatusCode, recorder.Body)
		}
		var envelope struct{ Binding *qqBinding }
		if err := json.NewDecoder(result.Body).Decode(&envelope); err != nil {
			t.Fatal(err)
		}
		return envelope.Binding
	}
	save := func(owner, id, secret string, status int) *qqBinding {
		t.Helper()
		return call(owner, "PUT", object{"appId": id, "appSecret": secret, "modelId": "mock/chat", "enabled": true}, status)
	}
	first := save("alice", "111", "alice-secret", 200)
	if call("bob", "GET", nil, 200) != nil {
		t.Fatal("another account can see the binding")
	}
	save("bob", "111", "alice-secret", 409)
	second := save("bob", "222", "bob-secret", 200)
	call("bob", "DELETE", object{"id": first.ID, "revision": first.Revision}, 409)
	var ciphertext []byte
	if err := db.QueryRow(ctx, "SELECT credentials FROM qq_bindings WHERE account_id='alice'").Scan(&ciphertext); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(ciphertext), "alice-secret") {
		t.Fatal("plaintext secret in database")
	}
	if _, err := config.open("bob", first.ID, ciphertext); err == nil {
		t.Fatal("ciphertext can be moved across accounts")
	}

	stopped := make(chan struct{})
	go func() {
		defer close(stopped)
		service.MaintainQQ(ctx)
	}()
	defer func() { cancel(); <-stopped }()
	waitStatus := func(owner, status string) {
		t.Helper()
		for {
			binding := call(owner, "GET", nil, 200)
			if binding != nil && binding.Status == status {
				return
			}
			if !pause(ctx, 50*time.Millisecond) {
				t.Fatal("QQ did not reach status " + status)
			}
		}
	}
	waitStatus("alice", "connected")
	waitStatus("bob", "connected")
	event := func(connection *qqTestConnection, id, content string) string {
		t.Helper()
		connection.inbound <- im.Event{Kind: "direct", Peer: "same-peer", Sender: "same-peer", ID: id, Text: content, At: time.Now()}
		select {
		case reply := <-connection.outbound:
			if reply.EventID != id || reply.Peer != "same-peer" {
				t.Fatal("unexpected recipient")
			}
			return reply.Text
		case <-ctx.Done():
			t.Fatal("missing QQ reply")
			return ""
		}
	}
	event(a, "save", "/记住 周报 | 只属于 Alice 的条目")
	event(a, "question", "周报怎么写")
	event(b, "question", "周报怎么写")
	if !strings.Contains(<-modelCalls, "只属于 Alice") || strings.Contains(<-modelCalls, "只属于 Alice") {
		t.Fatal("memory crossed robot bindings")
	}

	var directChat string
	if err := db.QueryRow(ctx, "SELECT id FROM im_chats WHERE instance_id=$1 AND kind='direct'", first.ID).Scan(&directChat); err != nil {
		t.Fatal(err)
	}
	readHistory := func(owner, id string) (im.WebHistory, error) {
		return transaction(ctx, db, pgx.TxOptions{}, func(tx pgx.Tx) (im.WebHistory, error) {
			return service.readOwnedQQHistory(ctx, tx, owner, id, nil)
		})
	}
	if history, err := readHistory("alice", directChat); err != nil || history.Allowed || len(history.Messages) != 0 {
		t.Fatalf("direct chat must not expose history without web permission: %+v %v", history, err)
	}
	event(a, "browser-consent", "/网页同意 v1")
	history, err := readHistory("alice", directChat)
	if err != nil || !history.Allowed || len(history.Messages) != 2 || history.Messages[0].Text != "收到" {
		t.Fatalf("expected question and confirmed reply: %+v %v", history, err)
	}
	if _, err := readHistory("bob", directChat); err != pgx.ErrNoRows {
		t.Fatalf("cross-account history should be hidden: %v", err)
	}
	event(a, "browser-revoke", "/网页撤销")
	if history, err := readHistory("alice", directChat); err != nil || history.Allowed || len(history.Messages) != 0 {
		t.Fatalf("revoked web permission leaked history: %+v %v", history, err)
	}
	groupEvent := func(sender, id, content string) string {
		t.Helper()
		a.inbound <- im.Event{Kind: "group", Peer: "group", Sender: sender, ID: id, Text: content, At: time.Now()}
		select {
		case reply := <-a.outbound:
			if reply.EventID != id {
				t.Fatal("unexpected group reply")
			}
			return reply.Text
		case <-ctx.Done():
			t.Fatal("missing QQ group reply")
			return ""
		}
	}
	for _, member := range []string{"g1", "g2"} {
		if reply := groupEvent(member, member+"-first", "你好"); reply != "收到" {
			t.Fatalf("first group message received %q", reply)
		}
		<-modelCalls
	}
	groupEvent("g1", "g1-web", "/网页同意 v1")
	var groupChat string
	if err := db.QueryRow(ctx, "SELECT id FROM im_chats WHERE instance_id=$1 AND kind='group'", first.ID).Scan(&groupChat); err != nil {
		t.Fatal(err)
	}
	if history, err := readHistory("alice", groupChat); err != nil || history.Allowed {
		t.Fatalf("partial group authorization unexpectedly opened history: %+v %v", history, err)
	}
	groupEvent("g2", "g2-web", "/网页同意 v1")
	if history, err := readHistory("alice", groupChat); err != nil || !history.Allowed {
		t.Fatalf("group authorization did not open history: %+v %v", history, err)
	}

	if reply := groupEvent("g3", "g3-first", "新成员的第一条消息"); reply != "收到" {
		t.Fatalf("new group member received %q", reply)
	}
	<-modelCalls
	if history, err := readHistory("alice", groupChat); err != nil || history.Allowed || len(history.Messages) != 0 {
		t.Fatalf("new group member must opt in before web history is visible: %+v %v", history, err)
	}

	update := func(binding *qqBinding, enabled bool, secret string) object {
		return object{"id": binding.ID, "revision": binding.Revision, "appId": binding.AppID,
			"modelId": binding.ModelID, "enabled": enabled, "appSecret": secret}
	}
	first = call("alice", "PUT", update(first, false, ""), 200)
	waitStatus("alice", "paused")
	first = call("alice", "PUT", update(first, true, "alice-new-secret"), 200)
	waitStatus("alice", "connected")
	event(a, "after-rotation", "周报怎么写")
	if !strings.Contains(<-modelCalls, "只属于 Alice") {
		t.Fatal("rotation lost existing memory")
	}
	call("alice", "DELETE", object{"id": first.ID, "revision": first.Revision}, 200)
	if call("alice", "GET", nil, 200) != nil || call("bob", "GET", nil, 200).ID != second.ID {
		t.Fatal("deletion did not respect ownership")
	}
	var blocks int
	if err := db.QueryRow(ctx, "SELECT count(*) FROM im_instances WHERE id=$1", first.ID).Scan(&blocks); err != nil || blocks != 0 {
		t.Fatalf("removed binding still has memory: %d (%v)", blocks, err)
	}
}
