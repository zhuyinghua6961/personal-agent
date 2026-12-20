package backend

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"sync/atomic"
	"testing"
	"time"

	"personal-agent/backend-go/internal/prompts"
)

func TestBuiltinRetryRespectsCancellationAndDeadline(t *testing.T) {
	short, stop := context.WithTimeout(context.Background(), 2*time.Second)
	defer stop()
	if waitBuiltinRetry(short, 5*time.Second) {
		t.Fatal("retried without enough time for a new attempt")
	}
	canceled, cancel := context.WithCancel(context.Background())
	cancel()
	if waitBuiltinRetry(canceled, 5*time.Second) {
		t.Fatal("retried after cancellation")
	}
}

func TestHarnessRetriesAfterReadingOtherPages(t *testing.T) {
	db := integrationDB(t)
	ctx := context.Background()
	version, err := prompts.DefaultVersion()
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(ctx, "INSERT INTO accounts (id) VALUES ($1)", evalAccount); err != nil {
		t.Fatal(err)
	}
	ids := seedEvalTurn(t, db, harnessEvalCase{ID: "web-retry"}, version)
	claimed, err := claimTurn(ctx, db, time.Minute)
	if err != nil || claimed.turn == nil || claimed.turn.TurnID != ids.TurnID {
		t.Fatalf("claim turn: %v", err)
	}

	const ieee = "https://example.com/ieee"
	const other = "https://example.org/other"
	calls := make(chan string, 10)
	var searches, ieeeReads atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var result builtinResult
		switch r.URL.Path {
		case builtinToolsPath + "search":
			calls <- "search"
			if searches.Add(1) == 1 {
				result.ErrorCode = "BUILTIN_UNAVAILABLE"
			} else {
				result.Sources = []builtinSource{{URL: ieee, Text: "IEEE summary"}, {URL: other, Text: "Other summary"}}
			}
		case builtinToolsPath + "fetch":
			var input builtinFetchInput
			if err := json.NewDecoder(r.Body).Decode(&input); err != nil {
				http.Error(w, "invalid request", http.StatusBadRequest)
				return
			}
			calls <- input.URL
			if input.URL == ieee && ieeeReads.Add(1) == 1 {
				result.ErrorCode = "BUILTIN_TIMEOUT"
			} else {
				result.Sources = []builtinSource{{URL: input.URL, Text: "Complete body for " + input.URL}}
			}
		default:
			http.NotFound(w, r)
			return
		}
		_ = json.NewEncoder(w).Encode(result)
	}))
	defer server.Close()
	client := &runtimeClient{base: server.URL, timeout: 15 * time.Second, client: *server.Client()}
	h := turnHarness{turnExecution: turnExecution{db: db, client: client, turn: claimed.turn}}
	if err := h.research(ctx, turnIntent{Web: "search_then_read_multiple", Topic: "world models"}, nil); err != nil {
		t.Fatal(err)
	}
	close(calls)
	var order []string
	for call := range calls {
		order = append(order, call)
	}
	if want := []string{"search", "search", ieee, other, ieee}; !reflect.DeepEqual(order, want) {
		t.Fatalf("got %v, want %v", order, want)
	}
	if len(h.reasons) != 0 {
		t.Fatalf("recovered failures reached the answer: %v", h.reasons)
	}
	preferred := preferredWebSources(h.sources, false)
	if len(h.sources) != 4 || len(preferred) != 2 || preferred[0].Kind != "page_body" || preferred[1].Kind != "page_body" {
		t.Fatalf("retry did not preserve summaries and prefer bodies: %v", h.sources)
	}
	snapshot := h.sources[3]
	replayed, err := h.saveWebStep(ctx, executionStep{key: snapshot.StepKey, kind: string(webFetch)}, h.calls[4], "", object{},
		[]builtinSource{{URL: ieee, Text: "Unexpected duplicate response"}})
	if err != nil || len(replayed) != 1 || replayed[0].SnapshotID != snapshot.SnapshotID || replayed[0].Text != snapshot.Text {
		t.Fatalf("tool replay changed the saved version: %v, %v", replayed, err)
	}
	if _, err := db.Exec(ctx, "UPDATE conversation_turns SET lease_expires_at=clock_timestamp() WHERE id=$1", ids.TurnID); err != nil {
		t.Fatal(err)
	}
	recovered, err := claimTurn(ctx, db, time.Minute)
	if err != nil || !recovered.recovered {
		t.Fatalf("worker did not recover the expired turn: %v", err)
	}
	var count int
	if err := db.QueryRow(ctx, "SELECT count(*) FROM conversation_web_snapshots WHERE turn_id=$1", ids.TurnID).Scan(&count); err != nil || count != 4 {
		t.Fatalf("worker recovery changed saved versions: count=%d error=%v", count, err)
	}
	var fetchRetryOf string
	err = db.QueryRow(ctx, "SELECT activity->>'retryOf' FROM conversation_turn_steps WHERE turn_id=$1 AND step_key=$2 AND status='completed'",
		ids.TurnID, h.calls[4].ID).Scan(&fetchRetryOf)
	if err != nil || fetchRetryOf != h.calls[2].ID || h.calls[1].RetryOf != h.calls[0].ID ||
		!reflect.DeepEqual(h.calls[2].DependsOn, []string{h.calls[1].ID}) {
		t.Fatalf("retry trace did not preserve dependencies: %v, %v", h.calls, err)
	}
}

func TestBuiltinASRRetriesOnlyExplicitUnavailability(t *testing.T) {
	for _, test := range []struct {
		name, firstError string
		wantAttempts     int32
	}{
		{"unavailable", "BUILTIN_UNAVAILABLE", 2},
		{"timeout", "BUILTIN_TIMEOUT", 1},
		{"rate_limited", "BUILTIN_RATE_LIMITED", 1},
	} {
		t.Run(test.name, func(t *testing.T) {
			var calls atomic.Int32
			audio := []byte("original audio")
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				body, err := io.ReadAll(r.Body)
				if err != nil || string(body) != string(audio) {
					http.Error(w, "unexpected audio", http.StatusBadRequest)
					return
				}
				result := asrResult{RequestID: "request", Text: "transcript"}
				if calls.Add(1) == 1 {
					result = asrResult{ErrorCode: test.firstError}
				}
				_ = json.NewEncoder(w).Encode(result)
			}))
			defer server.Close()
			client := &runtimeClient{base: server.URL, client: *server.Client()}
			result := client.builtinASR(context.Background(), "retry-test", audio)
			if got := calls.Load(); got != test.wantAttempts {
				t.Fatalf("got %d attempts, want %d", got, test.wantAttempts)
			}
			if test.wantAttempts == 2 && result.Text != "transcript" {
				t.Fatalf("retry did not return the transcript: %+v", result)
			}
			if test.wantAttempts == 1 && result.ErrorCode != test.firstError {
				t.Fatalf("first error was not preserved: %+v", result)
			}
		})
	}
}
