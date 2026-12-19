package backend

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/google/uuid"
)

func TestFollowUpValidation(t *testing.T) {
	candidates := []string{
		"  Which　 region? ",
		"which region?",
		"Next\nquestion",
		"Assistant: send this",
		"/skill hidden",
		"读取 https://example.com",
		"token: mock-secret",
		strings.Repeat("界", 81),
		"哪几类订单下降？",
		"能按月对比吗？",
		"汇总成表格。",
		"More?",
	}
	want := []string{"Which region?", "哪几类订单下降？", "能按月对比吗？", "汇总成表格。"}
	if got := validatedFollowUps(candidates); !slices.Equal(got, want) {
		t.Fatalf("validated questions = %q, want %q", got, want)
	}
	if got := validatedFollowUps(candidates[:8]); got != nil {
		t.Fatalf("expected no questions, got %q", got)
	}
}

func TestFollowUpClaimAndExpiry(t *testing.T) {
	t.Setenv("CHAT_FOLLOW_UP_QUESTIONS_ENABLED", "true")
	db := integrationDB(t)
	ctx := t.Context()
	id := uuid.NewString()
	assistant := uuid.NewString()
	user := uuid.NewString()
	turnID := uuid.NewString()
	exec := func(query string, args ...any) {
		t.Helper()
		if _, err := db.Exec(ctx, query, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec("INSERT INTO accounts (id) VALUES ('follow-up-test')")
	exec("INSERT INTO conversations (id,account_id,title) VALUES ($1,'follow-up-test','test')", id)
	exec(`INSERT INTO conversation_turns
		(id,conversation_id,idempotency_key,user_message_id,assistant_message_id,model_id,request_id,prompt_version,status,
		 follow_up_state,follow_up_deadline_at)
		VALUES ($1,$2,'first',$3,$4,'mock/chat','test-request',$5,'completed','pending',clock_timestamp()+interval '1 minute')`,
		turnID, id, user, assistant, strings.Repeat("a", 64))
	exec(`INSERT INTO conversation_messages (id,conversation_id,turn_id,role,content)
		VALUES ($1,$2,$3,'user','Question'),($4,$2,$3,'assistant','Answer')`, user, id, turnID, assistant)
	var calls atomic.Int32
	claimed, release := make(chan struct{}), make(chan struct{})
	runtime := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if calls.Add(1) == 1 {
			close(claimed)
		}
		var input struct{ Question, Answer string }
		if err := json.NewDecoder(r.Body).Decode(&input); err != nil || input.Question != "Question" || input.Answer != "Answer" ||
			r.Header.Get("X-Turn-Id") != turnID {
			t.Errorf("unexpected model input %+v, %v", input, err)
		}
		select {
		case <-release:
			_, _ = fmt.Fprint(w, `{"questions":["One?","Two?","Three?"]}`)
		case <-r.Context().Done():
		}
	}))
	defer runtime.Close()
	unblock := true
	defer func() {
		if unblock {
			close(release)
		}
	}()
	client := &runtimeClient{base: runtime.URL, token: "runtime", client: *runtime.Client()}
	done := make(chan error, 1)
	go func() {
		_, err := nextFollowUp(ctx, db, client, true)
		done <- err
	}()
	select {
	case <-claimed:
	case err := <-done:
		t.Fatalf("recommendation was not claimed: %v", err)
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	if worked, err := nextFollowUp(ctx, db, client, true); worked || err != nil {
		t.Fatalf("duplicate claim returned %v, %v", worked, err)
	}
	exec("UPDATE conversation_turns SET follow_up_deadline_at=clock_timestamp() WHERE id=$1", turnID)
	if _, err := nextFollowUp(ctx, db, client, false); err != nil {
		t.Fatal(err)
	}
	close(release)
	unblock = false
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	var status, state string
	if err := db.QueryRow(ctx, "SELECT status,follow_up_state FROM conversation_turns WHERE id=$1", turnID).Scan(&status, &state); err != nil {
		t.Fatal(err)
	}
	if status != "completed" || state != "skipped" || calls.Load() != 1 {
		t.Fatalf("after expiration status = %q, state = %q, calls = %d", status, state, calls.Load())
	}
	var events int
	if err := db.QueryRow(ctx, "SELECT count(*) FROM conversation_account_events").Scan(&events); err != nil || events != 0 {
		t.Fatalf("follow-up events = %d, %v", events, err)
	}
}
