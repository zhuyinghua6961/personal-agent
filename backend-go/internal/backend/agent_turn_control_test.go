package backend

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
)

func TestAgentWaitReceivesInstructionAndReport(t *testing.T) {
	db := integrationDB(t)
	ctx := t.Context()
	store := agentTaskStore{db}
	conversation := insertAgentTestConversation(t, db)
	parent := startAgentTestTurn(t, db, conversation)
	task, err := store.command(ctx, parent, newAgentTestCommand("create"))
	if err != nil {
		t.Fatal(err)
	}
	refs := []agentTaskRef{{task.ID, task.Version}}
	type result struct {
		agentObservation
		err error
	}
	waiting := make(chan result, 1)
	go func() {
		state, err := store.wait(ctx, parent, refs, true, 0, time.Now().Add(5*time.Second))
		waiting <- result{state, err}
	}()

	service := Service{db: db}
	post := func(owner, operationID, content string) (int64, error) {
		t.Helper()
		body, err := json.Marshal(object{"operationId": operationID, "content": content})
		if err != nil {
			t.Fatal(err)
		}
		req := withTestID(httptest.NewRequestWithContext(ctx, "POST", "/", bytes.NewReader(body)), conversation)
		req.Header.Set("Content-Type", "application/json")
		chi.RouteContext(req.Context()).URLParams.Add("turnID", parent.TurnID)
		out := httptest.NewRecorder()
		err = service.submitAgentInstruction(&request{Request: req, ResponseWriter: out, account: account{ID: owner}})
		if err != nil {
			return 0, err
		}
		var reply struct {
			ID int64 `json:"instructionId,string"`
		}
		if out.Code != http.StatusAccepted || json.Unmarshal(out.Body.Bytes(), &reply) != nil || reply.ID < 1 {
			t.Fatalf("unexpected HTTP response: %d %s", out.Code, out.Body.String())
		}
		return reply.ID, nil
	}
	read := func() (agentInputTurnID, instruction string) {
		t.Helper()
		req := withTestID(httptest.NewRequestWithContext(ctx, "GET", "/?limit=10", nil), conversation)
		out := httptest.NewRecorder()
		if err := service.conversationDetail(&request{Request: req, ResponseWriter: out, account: account{ID: agentTestAccount}}); err != nil {
			t.Fatal(err)
		}
		var response struct {
			AgentInputTurnID string
			Messages         []struct{ AgentInstructions []struct{ Content string } }
		}
		if err := json.Unmarshal(out.Body.Bytes(), &response); err != nil {
			t.Fatal(err)
		}
		for _, message := range response.Messages {
			for _, note := range message.AgentInstructions {
				instruction += note.Content
			}
		}
		return response.AgentInputTurnID, instruction
	}
	if turnID, text := read(); turnID != parent.TurnID || text != "" {
		t.Fatalf("live input snapshot: %q %q", turnID, text)
	}
	op := uuid.NewString()
	if _, err := post("other-account", op, "Compare the payment dates"); !errors.Is(err, conversationMissing) {
		t.Fatalf("cross-account instruction: %v", err)
	}
	id, err := post(agentTestAccount, op, "Compare the payment dates")
	if err != nil {
		t.Fatal(err)
	}
	observed := <-waiting
	if observed.err != nil || observed.Reason != "instruction" || len(observed.Instructions) != 1 ||
		observed.Instructions[0].ID != id || observed.Tasks[0].Status != "queued" {
		t.Fatalf("instruction should wake the waiting main agent: %+v", observed)
	}
	if _, err := post(agentTestAccount, op, "A different instruction"); !errors.Is(err, agentCommandConflict) {
		t.Fatalf("expected replay conflict: %v", err)
	}
	if err := store.freezeInstructions(ctx, parent, 0); !errors.Is(err, agentInputPending) {
		t.Fatalf("freeze discarded unread instruction: %v", err)
	}

	attempt, err := store.claim(ctx, parent)
	if err != nil || attempt == nil {
		t.Fatalf("claim: %+v %v", attempt, err)
	}
	if err := store.dispatch(ctx, parent, attempt.ID); err != nil {
		t.Fatal(err)
	}
	if err := store.finishAttempt(ctx, parent, attempt.ID, json.RawMessage(`"Both payments are due in April."`), ""); err != nil {
		t.Fatal(err)
	}
	completed, err := store.wait(ctx, parent, refs, true, id, time.Now().Add(time.Second))
	if err != nil || completed.Reason != "ready" || len(completed.Instructions) != 0 ||
		string(completed.Tasks[0].Report) != `"Both payments are due in April."` || completed.Tasks[0].AttemptID != attempt.ID {
		t.Fatalf("wait result: %+v %v", completed, err)
	}
	if err := store.freezeInstructions(ctx, parent, id); err != nil {
		t.Fatal(err)
	}
	if _, err := post(agentTestAccount, uuid.NewString(), "One more request"); !errors.Is(err, agentInputClosed) {
		t.Fatalf("new request after freeze: %v", err)
	}
	if err := cancelConversationTurn(ctx, db, agentTestAccount, conversation, parent.TurnID); err != nil {
		t.Fatal(err)
	}
	if replay, err := post(agentTestAccount, op, "Compare the payment dates"); err != nil || replay != id {
		t.Fatalf("replay lost the accepted response after turn finished: %d %v", replay, err)
	}
	if _, err := db.Exec(ctx, "UPDATE conversations SET archived=true WHERE id=$1", conversation); err != nil {
		t.Fatal(err)
	}
	if turnID, text := read(); turnID != "" || text != "Compare the payment dates" {
		t.Fatalf("archived snapshot: %q %q", turnID, text)
	}
	var sent int
	if err := db.QueryRow(ctx, `SELECT count(*) FROM conversation_account_events WHERE account_id=$1
		AND event_type='turn.agent.instruction' AND payload->>'turnId'=$2`, agentTestAccount, parent.TurnID).Scan(&sent); err != nil || sent != 1 {
		t.Fatalf("accepted instruction events: %d %v", sent, err)
	}
	if _, err := store.observe(ctx, parent, refs, id); !errors.Is(err, generationInterrupted) {
		t.Fatalf("finished parent should stop observing: %v", err)
	}
}

func TestAgentWaitAnyAllAndVersionChanges(t *testing.T) {
	db := integrationDB(t)
	ctx := t.Context()
	store := agentTaskStore{db}
	parent := startAgentTestTurn(t, db, insertAgentTestConversation(t, db))
	finished, err := store.command(ctx, parent, newAgentTestCommand("create"))
	if err != nil {
		t.Fatal(err)
	}
	active, err := store.command(ctx, parent, newAgentTestCommand("create"))
	if err != nil {
		t.Fatal(err)
	}
	_, err = store.command(ctx, parent, agentCommand{
		ID: uuid.NewString(), Kind: "interrupt", TaskID: finished.ID, Version: finished.Version,
	})
	if err != nil {
		t.Fatal(err)
	}
	refs := []agentTaskRef{{finished.ID, finished.Version}, {active.ID, active.Version}}
	any, err := store.wait(ctx, parent, refs, false, 0, time.Now().Add(time.Second))
	if err != nil || any.Reason != "ready" || any.Tasks[0].Status != "interrupted" || any.Tasks[1].Status != "queued" {
		t.Fatalf("wait(any): %+v %v", any, err)
	}
	all, err := store.wait(ctx, parent, refs, true, 0, time.Now().Add(100*time.Millisecond))
	if err != nil || all.Reason != "elapsed" {
		t.Fatalf("wait(all): %+v %v", all, err)
	}
	update := newAgentTestCommand("update")
	update.TaskID, update.Version = active.ID, active.Version
	if _, err := store.command(ctx, parent, update); err != nil {
		t.Fatal(err)
	}
	all, err = store.wait(ctx, parent, refs, true, 0, time.Now().Add(time.Second))
	if err != nil || all.Reason != "updated" || all.Tasks[1].Status != "superseded" {
		t.Fatalf("wait after replacement: %+v %v", all, err)
	}
	if _, err := store.observe(ctx, parent, []agentTaskRef{{uuid.NewString(), 1}}, 0); !errors.Is(err, agentMissing) {
		t.Fatalf("unknown task: %v", err)
	}
	cancelled, cancel := context.WithCancelCause(ctx)
	cancel(turnCancelled)
	if _, err := store.wait(cancelled, parent, refs, true, 0, time.Now().Add(time.Second)); !errors.Is(err, turnCancelled) {
		t.Fatalf("user cancellation: %v", err)
	}
}
