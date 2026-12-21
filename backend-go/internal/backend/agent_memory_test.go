package backend

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
)

func TestAgentReportFeedbackAndRelevantWakeMemory(t *testing.T) {
	db := integrationDB(t)
	ctx := t.Context()
	conversation := insertAgentTestConversation(t, db)
	store := agentTaskStore{db}
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := db.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	attachmentID := uuid.NewString()
	exec("INSERT INTO stored_objects(id,object_key,filename,content_type,size_bytes) VALUES($1,$1::uuid::text,'invoice.csv','text/csv',24)", attachmentID)
	exec("INSERT INTO conversation_files(object_id,conversation_id) VALUES($1,$2)", attachmentID, conversation)
	first := startAgentTestTurn(t, db, conversation)
	command := newAgentTestCommand("create")
	command.Spec.Goal = "Cobalt invoice 473"
	command.Spec.ReportKind = "json"
	command.Spec.ReportFields = []string{"total", "page"}
	command.Spec.ReportFieldTypes = map[string]string{"total": "number", "page": "number"}
	command.Spec.RequireSources = true
	command.Spec.AttachmentIDs = []string{attachmentID}
	task, err := store.command(ctx, first, command)
	if err != nil {
		t.Fatal(err)
	}
	claim := func(parent *turn) *agentAttempt {
		t.Helper()
		attempt, err := store.claim(ctx, parent)
		if err != nil || attempt == nil {
			t.Fatalf("claim: %+v %v", attempt, err)
		}
		if err := store.dispatch(ctx, parent, attempt.ID); err != nil {
			t.Fatal(err)
		}
		return attempt
	}
	bad := claim(first)
	report, issues := parseAgentReport(bad.Spec, `{"reportVersion":1,"report":{"total":"42"},"sourceCallIds":[],"unresolved":[]}`)
	if report != nil || len(issues.Issues) != 3 {
		t.Fatalf("expected field, type and source feedback: %s %+v", report, issues)
	}
	if err := store.finishReportedAttempt(ctx, first, bad.ID, nil, agentReportInvalid.Code, issues); err != nil {
		t.Fatal(err)
	}
	refs := []agentTaskRef{{task.ID, task.Version}}
	observed, err := store.observe(ctx, first, refs, 0)
	if err != nil || len(observed.Tasks) != 1 || observed.Tasks[0].ReportDetails == nil ||
		!strings.Contains(strings.Join(observed.Tasks[0].ReportDetails.Issues, " "), "缺少字段 page") {
		t.Fatalf("main Agent did not receive actionable feedback: %+v %v", observed, err)
	}
	retry := func() *agentAttempt {
		t.Helper()
		_, err := store.command(ctx, first, agentCommand{ID: uuid.NewString(), Kind: "retry", TaskID: task.ID, Version: task.Version})
		if err != nil {
			t.Fatal(err)
		}
		return claim(first)
	}
	badSource := retry()
	report, details := parseAgentReport(badSource.Spec, fmt.Sprintf(`{"reportVersion":1,"report":{"total":42,"page":2},"sourceCallIds":[%q]}`, uuid.NewString()))
	if err := store.finishReportedAttempt(ctx, first, badSource.ID, report, "", details); err != nil {
		t.Fatal(err)
	}
	observed, err = store.observe(ctx, first, refs, 0)
	if err != nil || observed.Tasks[0].Status != "failed" || observed.Tasks[0].ReportDetails == nil ||
		len(observed.Tasks[0].ReportDetails.Issues) != 1 {
		t.Fatalf("unverified source was accepted: %+v %v", observed, err)
	}
	good := retry()
	callID := uuid.NewString()
	exec(`INSERT INTO agent_decisions(turn_id,attempt_id,position,model_call_id,instruction_cursor,action,action_started_at,action_result)
		VALUES($1,$2,1,$3,0,'{"kind":"tool","tool":{"name":"table_group","args":{}}}',
			clock_timestamp(),'{"tool":{"name":"table_group","status":"completed"}}')`, first.TurnID, good.ID, callID)
	report, details = parseAgentReport(good.Spec, fmt.Sprintf(`{"reportVersion":1,"report":{"total":42,"page":2},
		"sourceCallIds":[%q],"unresolved":["Cobalt invoice discount unverified"]}`, callID))
	if err := store.finishReportedAttempt(ctx, first, good.ID, report, "", details); err != nil {
		t.Fatal(err)
	}
	observeCallID := uuid.NewString()
	exec(`INSERT INTO agent_decisions(turn_id,position,model_call_id,instruction_cursor,action)
		VALUES($1,1,$2,0,$3)`, first.TurnID, observeCallID, agentAction{Kind: "status", Tasks: refs})
	main := agentDecisionRun{turnExecution: turnExecution{db: db, turn: first}}
	runDecision := func(position int) agentDecisionResult {
		t.Helper()
		result, err := main.executeAgentDecision(ctx, position, nil, time.Now(), chatInput{}, modelBudget{})
		if err != nil {
			t.Fatal(err)
		}
		return result
	}
	if result := runDecision(1); result.State == nil || len(result.State.Tasks[0].Report) == 0 {
		t.Fatalf("valid report missing from committed observation: %+v", result)
	}
	exec("DELETE FROM conversation_files WHERE object_id=$1", attachmentID)
	live, err := store.observe(ctx, first, refs, 0)
	if err != nil {
		t.Fatal(err)
	}
	replayed := runDecision(1)
	for _, state := range []*agentObservation{&live, replayed.State} {
		if state == nil || len(state.Tasks) != 1 {
			t.Fatalf("missing task snapshot: %+v", state)
		}
		item := state.Tasks[0]
		if len(item.Report) != 0 || item.Status != "completed" || item.ErrorCode != skillEvidenceChanged.Code ||
			item.ReportDetails == nil || len(item.ReportDetails.Issues) != 1 {
			t.Fatalf("revoked report should be historical with actionable feedback: %+v", item)
		}
	}
	exec(`INSERT INTO agent_decisions(turn_id,position,model_call_id,instruction_cursor,action)
		VALUES($1,2,$2,0,$3)`, first.TurnID, uuid.NewString(), agentAction{Kind: "finalize", Tasks: refs})
	if result := runDecision(2); result.Final || result.Error != skillEvidenceChanged.Code {
		t.Fatalf("finalize accepted a report with a revoked source: %+v", result)
	}
	exec("INSERT INTO conversation_files(object_id,conversation_id) VALUES($1,$2)", attachmentID, conversation)

	if err := finishGeneratedTurn(ctx, ctx, db, first, nil); err != nil {
		t.Fatal(err)
	}
	parent := startAgentTestTurn(t, db, conversation)
	wake := newAgentTestCommand("wake")
	wake.SessionID = task.SessionID
	wake.Spec.Goal = "Cobalt invoice discount"
	reawakened, err := store.command(ctx, parent, wake)
	if err != nil || reawakened.SessionID != task.SessionID {
		t.Fatalf("wake: %+v %v", reawakened, err)
	}
	current := claim(parent)
	execution := turnExecution{db: db, turn: parent}
	memory, err := execution.agentMemory(ctx, current)
	if err != nil || len(memory) != 1 || memory[0].Details == nil || len(memory[0].Details.Sources) != 1 ||
		memory[0].Details.Sources[0].CallID != callID || len(memory[0].Details.Unresolved) != 1 {
		t.Fatalf("wake omitted relevant conclusion/source/open issue: %+v %v", memory, err)
	}
	unrelated := *current
	unrelated.Spec.Goal = "Tomorrow weather forecast"
	memory, err = execution.agentMemory(ctx, &unrelated)
	if err != nil || len(memory) != 0 {
		t.Fatalf("unrelated memory returned: %+v %v", memory, err)
	}
	exec("DELETE FROM conversation_files WHERE object_id=$1", attachmentID)
	memory, err = execution.agentMemory(ctx, current)
	if err != nil || len(memory) != 0 {
		t.Fatalf("revoked evidence returned in current model input: %+v %v", memory, err)
	}
	var preserved json.RawMessage
	if err := db.QueryRow(ctx, "SELECT report FROM agent_task_attempts WHERE id=$1", good.ID).Scan(&preserved); err != nil || len(preserved) == 0 {
		t.Fatalf("revocation unexpectedly removed the recorded report: %s %v", preserved, err)
	}
}
