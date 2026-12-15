package backend

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
)

func TestConversationWorkerConcurrencyConfig(t *testing.T) {
	t.Setenv(conversationWorkerConcurrencyKey, "")
	if err := os.Unsetenv(conversationWorkerConcurrencyKey); err != nil {
		t.Fatal(err)
	}
	if concurrency, err := conversationWorkerConcurrency(); err != nil || concurrency != 10 {
		t.Fatalf("default concurrency = %d (%v), want 10", concurrency, err)
	}

	for _, value := range []string{"", "0", "-1", "2.5", "invalid"} {
		t.Setenv(conversationWorkerConcurrencyKey, value)
		if err := RunConversationWorker(t.Context(), nil); err == nil || !strings.Contains(err.Error(), conversationWorkerConcurrencyKey) {
			t.Errorf("worker startup with concurrency %q returned %v", value, err)
		}
	}
}

func TestConversationWorkerConcurrency(t *testing.T) {
	for _, mode := range []string{"postgres", "rabbitmq"} {
		t.Run(mode, func(t *testing.T) {
			broker := os.Getenv("TEST_RABBITMQ_URL")
			if mode == "rabbitmq" && broker == "" {
				t.Skip("set TEST_RABBITMQ_URL to an isolated virtual host")
			}
			db := integrationDB(t)
			ctx, stop := context.WithTimeout(t.Context(), 20*time.Second)
			defer stop()

			const limit = 3
			t.Setenv(conversationWorkerConcurrencyKey, strconv.Itoa(limit))
			streams := make(chan struct{}, limit+1)
			release := make(chan struct{})
			runtime := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/internal/v1/models":
					_, _ = fmt.Fprint(w, `{"models":[{"id":"mock/chat","name":"Mock","providerId":"mock","providerName":"Mock"}]}`)
				case "/internal/v1/llm/context":
					_, _ = fmt.Fprint(w, `{"contextWindow":8192,"outputReserve":512,"tokenizer":"utf8","upstreamModel":"chat","systemPrompt":"system","summaryPrompt":"summary"}`)
				case "/internal/v1/llm/stream":
					w.Header().Set("Content-Type", "text/event-stream")
					select {
					case streams <- struct{}{}:
					case <-r.Context().Done():
						return
					}
					select {
					case <-release:
						_, _ = fmt.Fprint(w, "event: delta\ndata: {\"text\":\"reply\"}\n\nevent: done\ndata: {}\n\n")
					case <-r.Context().Done():
					}
				default:
					w.WriteHeader(http.StatusNotFound)
				}
			}))
			defer runtime.Close()
			t.Setenv("LLM_RUNTIME_URL", runtime.URL)
			t.Setenv("RUNTIME_SERVICE_TOKEN", "runtime")
			t.Setenv("CONVERSATION_DISPATCH_MODE", mode)
			t.Setenv("RABBITMQ_URL", broker)
			t.Setenv("SCHEDULED_TASKS_ENABLED", "false")
			t.Setenv("NODE_ENV", "test")
			t.Setenv("OBJECT_STORAGE_URL", "")

			client, err := newRuntimeClient()
			if err != nil {
				t.Fatal(err)
			}
			service := Service{db: db, runtime: client}
			if _, err := db.Exec(ctx, "INSERT INTO accounts (id) VALUES ('test-account')"); err != nil {
				t.Fatal(err)
			}
			enqueue := func(id, key string) error {
				req := withTestID(httptest.NewRequestWithContext(ctx, "POST", "/", strings.NewReader(`{"modelId":"mock/chat","content":"hello"}`)), id)
				req.Header.Set("Content-Type", "application/json")
				req.Header.Set("Idempotency-Key", key)
				return service.enqueueTurn(&request{Request: req, ResponseWriter: httptest.NewRecorder(),
					id: uuid.NewString(), account: account{ID: "test-account"}})
			}
			first := ""
			for range limit + 1 {
				id := uuid.NewString()
				if first == "" {
					first = id
				}
				if _, err := db.Exec(ctx, "INSERT INTO conversations (id,account_id,title) VALUES ($1,'test-account','test')", id); err != nil {
					t.Fatal(err)
				}
				if err := enqueue(id, "first-message"); err != nil {
					t.Fatal(err)
				}
			}
			var conflict *apiError
			if err := enqueue(first, "second-message"); !errors.As(err, &conflict) || conflict.Code != "TURN_IN_PROGRESS" {
				t.Fatalf("expected one active turn per conversation, got %v", err)
			}

			running, stopWorkers := context.WithCancel(ctx)
			var workers sync.WaitGroup
			defer func() {
				stopWorkers()
				workers.Wait()
			}()
			workers.Add(1)
			go func() {
				defer workers.Done()
				if err := RunConversationWorker(running, db); err != nil {
					t.Error(err)
				}
			}()
			if mode == "rabbitmq" {
				workers.Add(1)
				go func() {
					defer workers.Done()
					runPublisher(running, db, broker)
				}()
			}

			awaitStream := func(expected int) {
				t.Helper()
				select {
				case <-streams:
				case <-ctx.Done():
					t.Fatalf("model stream %d did not start", expected)
				}
			}
			for i := range limit {
				awaitStream(i + 1)
			}
			select {
			case <-streams:
				t.Fatalf("model stream %d started without a free slot", limit+1)
			case <-time.After(500 * time.Millisecond):
			}
			var generating, queued int
			err = db.QueryRow(ctx, `SELECT count(*) FILTER (WHERE status='generating'),
				count(*) FILTER (WHERE status='queued') FROM conversation_turns`).Scan(&generating, &queued)
			if err != nil || generating != limit || queued != 1 {
				t.Fatalf("expected %d generating and 1 queued, got %d and %d (%v)", limit, generating, queued, err)
			}

			select {
			case release <- struct{}{}:
			case <-ctx.Done():
				t.Fatal("no model stream could finish")
			}
			awaitStream(limit + 1)
			close(release)
			for ctx.Err() == nil {
				var completed int
				if err := db.QueryRow(ctx, "SELECT count(*) FROM conversation_turns WHERE status='completed'").Scan(&completed); err != nil {
					t.Fatal(err)
				}
				if completed == limit+1 {
					return
				}
				pause(ctx, 20*time.Millisecond)
			}
			t.Fatalf("expected all %d turns to complete", limit+1)
		})
	}
}
