package backend

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
	"testing"

	"personal-agent/backend-go/internal/im"
	"personal-agent/backend-go/internal/messaging"
	"personal-agent/backend-go/migrations"
)

func TestQQGeneratorUsesTextOnlyRuntime(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer qq-test-token" ||
			r.Header.Get("X-Turn-Id") != "" {
			t.Error("expected isolated Runtime service request")
		}
		switch r.URL.Path {
		case "/internal/v1/llm/context":
			fmt.Fprint(w, `{"contextWindow":8192,"outputReserve":1024,"tokenizer":"utf8","upstreamModel":"test","systemPrompt":"system","summaryPrompt":"summary"}`)
		case "/internal/v1/llm/stream":
			var input struct {
				ModelID        string    `json:"modelId"`
				Messages       []message `json:"messages"`
				ConversationID string    `json:"conversationId"`
				Web            bool      `json:"webEnabled"`
			}
			if err := json.NewDecoder(r.Body).Decode(&input); err != nil || input.ConversationID != "" ||
				input.Web || input.ModelID != "mock/chat" || len(input.Messages) != 3 ||
				!strings.Contains(input.Messages[0].Content, "主题") || !strings.Contains(input.Messages[2].Content, "提问") {
				t.Errorf("unexpected stream input: %#v (%v)", input, err)
			}
			fmt.Fprint(w, "event: reasoning\ndata: {}\n\nevent: delta\ndata: {\"text\":\"收到\"}\n\nevent: done\ndata: {}\n\n")
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()
	t.Setenv("LLM_RUNTIME_URL", server.URL)
	t.Setenv("RUNTIME_SERVICE_TOKEN", "qq-test-token")
	t.Setenv("MODEL_CONFIG_YAML_PATH", "")
	t.Setenv("MODEL_CONFIG_READ_TOKEN", "")
	runtime, err := newRuntimeClient()
	if err != nil {
		t.Fatal(err)
	}
	generate, err := (&Service{runtime: runtime}).qqGenerator("mock/chat")
	if err != nil {
		t.Fatal(err)
	}
	reply, err := generate(t.Context(), im.Input{
		Question: "提问", History: []string{"较新记录", "较早记录"}, Memory: []string{"# 主题"},
	})
	if err != nil || reply != "收到" {
		t.Fatalf("unexpected QQ reply %q (%v)", reply, err)
	}
}

func TestQQRabbitDispatch(t *testing.T) {
	broker := os.Getenv("TEST_RABBITMQ_URL")
	dsn := os.Getenv("TEST_DATABASE_URL")
	if broker == "" || dsn == "" {
		t.Skip("set TEST_RABBITMQ_URL and TEST_DATABASE_URL")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	db, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := migrations.Apply(ctx, db); err != nil {
		t.Fatal(err)
	}
	id := uuid.New()
	store, err := im.NewStore(db, im.Settings{
		Instance: id, Key: make([]byte, 32), AppID: "qq-test", RabbitURL: broker,
		Notice: "试点告知。", NoticeVersion: "v1",
	})
	if err != nil {
		t.Fatal(err)
	}
	release, err := store.Activate(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer release()
	topic := messaging.QQTopic(id)
	defer func() {
		_, _ = db.Exec(context.Background(), "DELETE FROM message_outbox WHERE topic=$1", topic)
		_, _ = db.Exec(context.Background(), "DELETE FROM im_instances WHERE id=$1", id)
	}()
	at := time.Now().Add(-time.Minute)
	consent := im.Event{Kind: "direct", Peer: "peer", Sender: "peer", ID: "consent", Text: "/同意 v1", At: at}
	question := im.Event{Kind: "direct", Peer: "peer", Sender: "peer", ID: "question", Text: "你好", At: at.Add(time.Second)}
	for _, event := range []im.Event{consent, question, question} {
		if err := store.Ingest(ctx, event); err != nil {
			t.Fatal(err)
		}
	}
	var outboxCount int
	if err := db.QueryRow(ctx, "SELECT count(*) FROM message_outbox WHERE topic=$1", topic).Scan(&outboxCount); err != nil || outboxCount != 2 {
		t.Fatalf("expected two distinct outbox messages, got %d (%v)", outboxCount, err)
	}
	// Simulate a missing publication record on startup. The worker must
	// reconstruct the wakeups while retaining database trigger order.
	if _, err := db.Exec(ctx, "DELETE FROM message_outbox WHERE topic=$1", topic); err != nil {
		t.Fatal(err)
	}
	running, stop := context.WithCancel(ctx)
	var workers sync.WaitGroup
	defer func() {
		stop()
		workers.Wait()
	}()
	replies := make(chan im.Reply, 4)
	workers.Add(2)
	go func() {
		defer workers.Done()
		runPublisher(running, db, broker)
	}()
	go func() {
		defer workers.Done()
		store.Run(running, func(_ context.Context, input im.Input) (string, error) {
			if !strings.Contains(input.Question, "你好") {
				t.Error("unexpected model request")
			}
			return "你好，收到。", nil
		}, func(_ context.Context, r im.Reply) error {
			replies <- r
			return nil
		})
	}()
	for _, want := range []string{"consent", "question"} {
		select {
		case got := <-replies:
			if got.EventID != want {
				t.Fatalf("reply trigger %s, want %s", got.EventID, want)
			}
		case <-ctx.Done():
			t.Fatal("QQ work was not dispatched")
		}
	}
	for {
		var sent int
		err := db.QueryRow(ctx, `SELECT count(*) FROM im_jobs j
			JOIN im_chats c ON c.id=j.chat_id WHERE c.instance_id=$1 AND j.state='sent'`, id).Scan(&sent)
		if err != nil {
			t.Fatal(err)
		}
		if sent == 2 {
			break
		}
		if !pause(ctx, 20*time.Millisecond) {
			t.Fatal("QQ replies did not commit")
		}
	}

}
