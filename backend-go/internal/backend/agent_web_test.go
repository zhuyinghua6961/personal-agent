package backend

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
)

func TestAgentWebReadsCommittedChildSearchResult(t *testing.T) {
	db := integrationDB(t)
	parent := startAgentTestTurn(t, db, insertAgentTestConversation(t, db))
	ctx, cancel := context.WithDeadline(t.Context(), *parent.agentDeadline)
	defer cancel()
	parent.agentWeb = &agentWebScope{links: []intentLink{{ID: 1, Label: "https://example.org/previous", URL: "https://example.org/previous"}}}
	if _, err := db.Exec(ctx, "UPDATE builtin_tool_settings SET credential_ref='test-reference'"); err != nil {
		t.Fatal(err)
	}
	const expectedURL = "https://example.org/inventory/"
	const expectedFact = "Inventory records are published on Wednesdays."
	var searches, fetches, childSteps atomic.Int32
	runtime := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/internal/v1/llm/context":
			_, _ = fmt.Fprint(w, `{"contextWindow":24000,"outputReserve":1024,"tokenizer":"utf8","upstreamModel":"mock","systemPrompt":"system","summaryPrompt":"summary"}`)
		case builtinToolsPath + "search":
			searches.Add(1)
			var input builtinSearchInput
			if err := json.NewDecoder(r.Body).Decode(&input); err != nil || input.Query != "public inventory reporting" {
				t.Errorf("invalid authorized search: %+v %v", input, err)
			}
			_ = json.NewEncoder(w).Encode(builtinResult{Sources: []builtinSource{
				{URL: expectedURL + "?utm_source=fixture", Title: "Inventory bulletin"},
			}})
		case builtinToolsPath + "fetch":
			fetches.Add(1)
			var input builtinFetchInput
			if err := json.NewDecoder(r.Body).Decode(&input); err != nil || input.URL != expectedURL {
				t.Errorf("fetch did not use the exact committed result: %+v %v", input, err)
			}
			_ = json.NewEncoder(w).Encode(builtinResult{Sources: []builtinSource{
				{URL: expectedURL, Title: "Inventory bulletin", Text: expectedFact},
			}})
		case "/internal/v1/llm/stream":
			var input chatInput
			if err := json.NewDecoder(r.Body).Decode(&input); err != nil || input.AgentStep == nil {
				t.Errorf("unexpected agent request: %v", err)
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			var action string
			if input.AgentStep.Kind == "report" {
				if !slices.ContainsFunc(input.Messages, func(m message) bool { return strings.Contains(m.Content, expectedFact) }) {
					t.Error("report did not receive the committed fetch result")
				}
				var callID string
				err := db.QueryRow(r.Context(), `SELECT model_call_id FROM agent_decisions
					WHERE turn_id=$1 AND action#>>'{tool,name}'='web_fetch' AND action_result ? 'web'`, parent.TurnID).Scan(&callID)
				if err != nil {
					t.Error(err)
				}
				action = fmt.Sprintf(`{"reportVersion":1,"report":%q,"sourceCallIds":[%q],"unresolved":[]}`, expectedFact, callID)
			} else {
				step := childSteps.Add(1)
				if step == 1 && slices.ContainsFunc(input.Messages, func(m message) bool { return strings.Contains(m.Content, "/previous") }) {
					t.Error("the main Agent's unselected link leaked into the child context")
				}
				switch step {
				case 1:
					action = fmt.Sprintf(`{"kind":"tool","tool":{"name":"web_fetch","args":{"linkId":%q}}}`,
						agentWebLinkID(parent.TurnID, parent.agentWeb.links[0].URL))
				case 2:
					action = `{"kind":"tool","tool":{"name":"web_search","args":{"query":"fixture@example.org"}}}`
				case 3:
					action = `{"kind":"tool","tool":{"name":"web_search","args":{"query":"public inventory reporting"}}}`
				case 4:
					var searchID string
					err := db.QueryRow(r.Context(), `SELECT model_call_id FROM agent_decisions
						WHERE turn_id=$1 AND action#>>'{tool,name}'='web_search' AND action_result ? 'web'`, parent.TurnID).Scan(&searchID)
					if err != nil {
						t.Error(err)
					}
					if !slices.ContainsFunc(input.Messages, func(m message) bool { return strings.Contains(m.Content, expectedURL) }) {
						t.Error("next decision did not receive the committed search result")
					}
					action = fmt.Sprintf(`{"kind":"tool","tool":{"name":"web_fetch","args":{"searchCallId":%q,"result":1}}}`, searchID)
				case 5:
					if _, err := (agentTaskStore{db}).submitInstruction(r.Context(), parent.accountID, parent.conversationID,
						parent.TurnID, uuid.NewString(), "不要联网"); err != nil {
						t.Error(err)
					}
					action = `{"kind":"tool","tool":{"name":"web_search","args":{"query":"another public search"}}}`
				case 6:
					for _, code := range []string{"BUILTIN_WEB_SOURCE_UNAVAILABLE", "TOOL_INVALID_ARGUMENTS", "BUILTIN_WEB_NOT_ALLOWED"} {
						if !slices.ContainsFunc(input.Messages, func(m message) bool { return strings.Contains(m.Content, code) }) {
							t.Errorf("missing blocked result %s", code)
						}
					}
					action = `{"kind":"report"}`
				default:
					t.Error("unexpected duplicate decision")
					w.WriteHeader(http.StatusConflict)
					return
				}
			}
			writeAgentSkillFixtureReply(w, action)
		default:
			http.NotFound(w, r)
		}
	}))
	defer runtime.Close()
	store := agentTaskStore{db}
	cmd := newAgentTestCommand("create")
	cmd.Spec.Goal = "Find the inventory bulletin"
	cmd.Spec.RequireSources = true
	task, err := store.command(ctx, parent, cmd)
	if err != nil {
		t.Fatal(err)
	}
	attempt, err := store.claim(ctx, parent)
	if err != nil || attempt == nil {
		t.Fatalf("claim: %+v %v", attempt, err)
	}
	e := turnExecution{db: db, turn: parent, client: &runtimeClient{base: runtime.URL, token: "fixture", timeout: 4 * time.Second}}
	if err := e.runChildAgent(ctx, attempt, nil, nil); err != nil {
		t.Fatal(err)
	}
	state, err := store.observe(ctx, parent, []agentTaskRef{{task.ID, task.Version}}, 0)
	if err != nil || len(state.Tasks) != 1 || state.Tasks[0].Status != "completed" {
		t.Fatalf("report not accepted: %+v %v", state, err)
	}
	if searches.Load() != 1 || fetches.Load() != 1 {
		t.Fatalf("unexpected provider calls: search=%d fetch=%d", searches.Load(), fetches.Load())
	}
	sources := state.Tasks[0].ReportDetails.Sources
	if len(sources) != 1 || sources[0].Title != "Inventory bulletin" {
		t.Fatalf("invalid accepted sources: %+v", sources)
	}
	input := chatInput{Messages: []message{{"user", "Check the inventory reporting date."}}}
	if err := (agentDecisionRun{turnExecution: e}).includeAgentWebEvidence(ctx, &input,
		modelBudget{ContextWindow: 8000, OutputReserve: 512}, []string{sources[0].CallID}); err != nil ||
		len(input.webSubmissions) != 1 || !strings.Contains(input.Messages[0].Content, expectedFact) {
		t.Fatalf("main answer missing accepted source: %+v %v", input, err)
	}
	var publicSteps []struct {
		Kind     string `json:"kind"`
		Status   string `json:"status"`
		Activity struct {
			Agent *struct {
				SessionID string `json:"sessionId"`
				TaskID    string `json:"taskId"`
				Name      string `json:"name"`
				Goal      string `json:"goal"`
				Status    string `json:"status"`
				Version   int    `json:"version"`
			} `json:"agent"`
		} `json:"activity"`
	}
	var rawPublic json.RawMessage
	if err := db.QueryRow(ctx, "SELECT "+publicTurnStepsJSON+" FROM conversation_turns t WHERE t.id=$1", parent.TurnID).Scan(&rawPublic); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(rawPublic, &publicSteps); err != nil {
		t.Fatal(err)
	}
	for _, s := range publicSteps {
		if s.Kind == "web_search" || s.Kind == "web_fetch" {
			t.Fatalf("child web step leaked into publicTurnStepsJSON: %s", string(rawPublic))
		}
	}
	var foundAgentStep bool
	for _, s := range publicSteps {
		if s.Kind == "agent" && s.Activity.Agent != nil && s.Activity.Agent.TaskID == task.ID {
			foundAgentStep = true
			if s.Status != "completed" || s.Activity.Agent.Status != "completed" || s.Activity.Agent.SessionID != task.SessionID || s.Activity.Agent.Goal != "Find the inventory bulletin" {
				t.Fatalf("unexpected agent summary step: %+v", s)
			}
		}
	}
	if !foundAgentStep {
		t.Fatalf("missing main-trajectory agent summary step: %s", string(rawPublic))
	}
	var leakedSSE int
	if err := db.QueryRow(ctx, `SELECT count(*) FROM conversation_account_events
		WHERE account_id=$1 AND event_type='turn.step' AND payload->>'turnId'=$2
		AND payload->'step'->>'kind' IN ('web_search','web_fetch')`, parent.accountID, parent.TurnID).Scan(&leakedSSE); err != nil || leakedSSE != 0 {
		t.Fatalf("child web step emitted turn.step SSE: count=%d err=%v", leakedSSE, err)
	}
}

func TestAgentWebMainTurnPublishesUsedSnapshot(t *testing.T) {
	db := integrationDB(t)
	parent := startAgentTestTurn(t, db, insertAgentTestConversation(t, db))
	ctx, cancel := context.WithDeadline(t.Context(), *parent.agentDeadline)
	defer cancel()
	const sourceURL = "https://example.org/bulletin/"
	const fact = "The page says Wednesday."
	if _, err := db.Exec(ctx, "UPDATE conversation_messages SET content=$2 WHERE id=$1",
		parent.UserID, "Read the public bulletin at "+sourceURL); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(ctx, "UPDATE builtin_tool_settings SET credential_ref='test-reference'"); err != nil {
		t.Fatal(err)
	}
	var decisions, fetched atomic.Int32
	runtime := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/internal/v1/models":
			_, _ = fmt.Fprint(w, `{"models":[{"id":"mock/chat","name":"Chat","providerId":"mock","providerName":"Mock","intentPriority":1}]}`)
		case "/internal/v1/llm/context":
			_, _ = fmt.Fprint(w, `{"contextWindow":24000,"outputReserve":1024,"tokenizer":"utf8","upstreamModel":"mock","systemPrompt":"system","summaryPrompt":"summary"}`)
		case "/internal/v1/llm/intent":
			_ = json.NewEncoder(w).Encode(object{"text": `{"web":"none","attachment":false,"clarify":false,"links":[],"topic":"","delegate":true}`})
		case builtinToolsPath + "fetch":
			fetched.Add(1)
			var args builtinFetchInput
			if err := json.NewDecoder(r.Body).Decode(&args); err != nil || args.URL != sourceURL {
				t.Errorf("invalid fetch input: %+v %v", args, err)
			}
			_ = json.NewEncoder(w).Encode(builtinResult{Sources: []builtinSource{{URL: sourceURL, Title: "Bulletin", Text: fact}}})
		case "/internal/v1/llm/stream":
			var input chatInput
			if err := json.NewDecoder(r.Body).Decode(&input); err != nil {
				t.Error(err)
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			var output string
			switch {
			case input.AgentStep == nil:
				if !slices.ContainsFunc(input.Messages, func(m message) bool {
					return strings.HasPrefix(m.Content, webContextPrefix) && strings.Contains(m.Content, fact) && strings.Contains(m.Content, "#snapshot-")
				}) {
					t.Error("final answer missing verified page content and citation")
				}
				output = fact
			case decisions.Add(1) == 1:
				id := agentWebLinkID(parent.TurnID, sourceURL)
				if !slices.ContainsFunc(input.Messages, func(m message) bool { return strings.Contains(m.Content, id) }) {
					t.Error("authorized link missing from the main Agent's context")
				}
				output = fmt.Sprintf(`{"kind":"tool","tool":{"name":"web_fetch","args":{"linkId":%q}}}`, id)
			default:
				output = `{"kind":"finalize"}`
			}
			writeAgentSkillFixtureReply(w, output)
		default:
			http.NotFound(w, r)
		}
	}))
	defer runtime.Close()
	client := &runtimeClient{base: runtime.URL, token: "fixture", timeout: 4 * time.Second}
	if err := generateTurn(ctx, db, client, nil, parent, make(chan struct{}, 1)); err != nil {
		t.Fatal(err)
	}
	var status, content, failure string
	var submitted int
	err := db.QueryRow(ctx, `SELECT t.status,m.content,COALESCE(t.failure_code,''),(
		SELECT count(*) FROM conversation_web_submissions w WHERE w.turn_id=t.id
		AND m.web->'sources'->0->>'snapshotId'=w.snapshot_id::text)
		FROM conversation_turns t JOIN conversation_messages m ON m.id=t.assistant_message_id
		WHERE t.id=$1`, parent.TurnID).Scan(&status, &content, &failure, &submitted)
	if err != nil || status != "completed" || content != fact || submitted != 1 || fetched.Load() != 1 || decisions.Load() != 2 {
		t.Fatalf("main web turn: status=%s failure=%s content=%q submitted=%d fetches=%d decisions=%d %v",
			status, failure, content, submitted, fetched.Load(), decisions.Load(), err)
	}
	var mainWebPublic int
	if err := db.QueryRow(ctx, `SELECT count(*) FROM jsonb_array_elements((SELECT `+publicTurnStepsJSON+` FROM conversation_turns t WHERE t.id=$1)) s
		WHERE s->>'kind'='web_fetch'`, parent.TurnID).Scan(&mainWebPublic); err != nil || mainWebPublic != 1 {
		t.Fatalf("main agent web_fetch step missing from publicTurnStepsJSON: count=%d err=%v", mainWebPublic, err)
	}
}
