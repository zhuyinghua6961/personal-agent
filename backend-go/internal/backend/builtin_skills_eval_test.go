package backend

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"personal-agent/backend-go/internal/prompts"
)

type skillsEvalCase struct {
	ID, Group, Query, Explicit, Intent, Expected, Status, Topic, Scenario string
	Documents, Web                                                        []string
}

func TestBuiltinSkillsEval(t *testing.T) {
	realIntent := os.Getenv("SKILLS_REAL_INTENT") == "1"
	if !realIntent && os.Getenv("SKILLS_EVAL") != "1" {
		t.Skip("set SKILLS_EVAL=1 or SKILLS_REAL_INTENT=1 to run the built-in Skills evaluation")
	}
	file, err := os.Open("../../scripts/fixtures/skills-eval-v1.jsonl")
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	var cases []skillsEvalCase
	scanner := bufio.NewScanner(file)
	for scanner.Scan() {
		var test skillsEvalCase
		if err := json.Unmarshal(scanner.Bytes(), &test); err != nil {
			t.Fatal(err)
		}
		cases = append(cases, test)
	}
	if err := scanner.Err(); err != nil || len(cases) != 50 {
		t.Fatalf("want 50 cases, got %d: %v", len(cases), err)
	}
	db := integrationDB(t)
	ctx := context.Background()
	exec := func(t *testing.T, sql string, args ...any) {
		t.Helper()
		if _, err := db.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec(t, "INSERT INTO accounts (id) VALUES ($1)", evalAccount)
	version, err := prompts.DefaultVersion()
	if err != nil {
		t.Fatal(err)
	}
	var live *runtimeClient
	var liveIntent contextInput
	if realIntent {
		live, err = newRuntimeClient()
		liveIntent.ModelID = os.Getenv("HARNESS_INTENT_MODEL")
		liveIntent.PromptVersion = os.Getenv("HARNESS_INTENT_PROMPT_VERSION")
		if config := os.Getenv("HARNESS_INTENT_CONFIG_VERSION"); config != "" {
			liveIntent.Version = &config
		}
		if err != nil || live == nil || liveIntent.ModelID == "" || liveIntent.PromptVersion == "" {
			t.Fatal("set LLM_RUNTIME_URL, RUNTIME_SERVICE_TOKEN, HARNESS_INTENT_MODEL and HARNESS_INTENT_PROMPT_VERSION for the test Runtime")
		}
	}
	passed := 0
	for _, test := range cases {
		if realIntent && (test.Scenario == "retry" || test.Scenario == "cancel") {
			continue
		}
		ok := t.Run(test.ID+"_"+test.Group, func(t *testing.T) {
			switch test.Scenario {
			case "retry":
				TestBuiltinSkillStageReuseAndInvalidation(t)
				return
			case "cancel":
				TestBuiltinSkillCancellation(t)
				return
			}
			var fixture harnessEvalCase
			fixture.ID, fixture.Input.Query = test.ID, test.Query
			if test.Scenario == "continue" {
				fixture.Input.History = []message{{"user", "对比前述材料"}, {"assistant", "上一轮对比"}}
			}
			ids := seedEvalTurn(t, db, fixture, version)
			var conversation string
			if err := db.QueryRow(ctx, "SELECT conversation_id FROM conversation_turns WHERE id=$1", ids.TurnID).Scan(&conversation); err != nil {
				t.Fatal(err)
			}
			var attachments []string
			for i, fact := range test.Documents {
				id := uuid.NewString()
				attachments = append(attachments, id)
				exec(t, "INSERT INTO stored_objects (id,object_key,filename,content_type,size_bytes) VALUES ($1,$1::uuid::text,$2,'application/pdf',1)",
					id, fmt.Sprintf("fixture-%d.pdf", i+1))
				exec(t, "INSERT INTO conversation_files (object_id,conversation_id) VALUES ($1,$2)", id, conversation)
				exec(t, "INSERT INTO attachment_documents (attachment_id,status,page_count,segment_count) VALUES ($1,'ready',1,1)", id)
				exec(t, "INSERT INTO attachment_document_segments VALUES ($1,1,'p1-1',1,NULL,NULL,$2)", id, fact)
			}
			exec(t, "UPDATE conversation_turns SET requested_skill_id=$2,skill_catalog=$3 WHERE id=$1", ids.TurnID, test.Explicit, snapshotSkillCatalog())
			if test.Scenario == "continue" {
				exec(t, "UPDATE conversation_turns SET skill=$2,skill_attachment_ids=$3::text[]::uuid[] WHERE conversation_id=$1 AND status='completed'",
					conversation, object{"id": test.Expected, "status": "completed"}, attachments)
			} else if len(attachments) > 0 {
				exec(t, "UPDATE conversation_turns SET attachment_ids=$2::text[]::uuid[] WHERE id=$1", ids.TurnID, attachments)
			}
			runSkillsEvalTurn(t, test, live, liveIntent, func(client *runtimeClient) (string, string, string, string) {
				claimed, err := claimTurn(ctx, db, time.Minute)
				if err != nil || claimed.turn == nil || claimed.turn.TurnID != ids.TurnID {
					t.Fatalf("claim: %+v %v", claimed, err)
				}
				if err := generateTurn(ctx, db, client, nil, claimed.turn); err != nil {
					t.Fatal(err)
				}
				var id, status, turnStatus, answer string
				if err := db.QueryRow(ctx, "SELECT COALESCE(t.skill->>'id',''),COALESCE(t.skill->>'status',t.status),t.status,a.content FROM conversation_turns t JOIN conversation_messages a ON a.id=t.assistant_message_id WHERE t.id=$1",
					ids.TurnID).Scan(&id, &status, &turnStatus, &answer); err != nil {
					t.Fatal(err)
				}
				return id, status, turnStatus, answer
			})
		})
		if ok {
			passed++
		}
	}
	if realIntent {
		t.Logf("Skills evaluation with real Intent and fixture answers and tools: %d/%d", passed, len(cases)-2)
	} else {
		t.Logf("Skills fixture evaluation: %d/%d", passed, len(cases))
	}
}

type skillEvalEvidence struct {
	URL, Text, CitationURL string
}

func runSkillsEvalTurn(t *testing.T, test skillsEvalCase, live *runtimeClient, liveIntent contextInput, generate func(*runtimeClient) (string, string, string, string)) {
	t.Helper()
	type call struct{ path, value string }
	calls := make(chan call, 32)
	haveEvidence := make(chan []skillEvalEvidence, 1)
	sources := make([]builtinSource, 0, len(test.Web))
	for i, fact := range test.Web {
		sources = append(sources, builtinSource{
			URL: fmt.Sprintf("https://publisher-%d.example/report", i+1), Title: fmt.Sprintf("Source %d", i+1), Text: fact,
		})
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		path := r.URL.Path
		write := func(value any) {
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(value)
		}
		decode := func(value any) bool {
			if err := json.NewDecoder(r.Body).Decode(value); err != nil {
				t.Error(err)
				w.WriteHeader(400)
				return false
			}
			return true
		}
		switch path {
		case "/internal/v1/models":
			write(object{"models": []modelSummary{{ID: evalModel, Name: "Fixture", ProviderID: "eval", ProviderName: "Fixture", IntentPriority: 1}}})
		case "/internal/v1/llm/intent":
			if live != nil {
				var question intentQuestion
				if !decode(&question) {
					return
				}
				input := struct {
					contextInput
					intentQuestion
				}{liveIntent, question}
				var result json.RawMessage
				err := live.postJSON(r.Context(), path, "skills-eval-"+test.ID, input, &result)
				if err != nil {
					var failure *apiError
					if !errors.As(err, &failure) {
						failure = upstreamError
					}
					t.Errorf("live Intent: %s", failure.Code)
					w.WriteHeader(failure.Status)
					write(object{"error": failure})
					return
				}
				write(result)
				return
			}
			web, skill := "none", test.Intent
			if test.Topic != "" {
				web = "search_then_read"
			}
			if skill == "" {
				skill = test.Expected
			}
			result := object{"web": web, "topic": test.Topic, "attachment": len(test.Documents) > 0 && test.Scenario != "continue", "clarify": false, "links": []int{}}
			if skill != "" {
				result["skill"] = object{"id": skill, "parameters": object{"topic": test.Topic, "continue": test.Scenario == "continue"}}
			}
			reply, _ := json.Marshal(result)
			write(object{"text": string(reply)})
		case "/internal/v1/llm/context":
			write(modelBudget{ContextWindow: 24000, OutputReserve: 2048, Tokenizer: "utf8", UpstreamModel: evalModel, SystemPrompt: "System", SummaryPrompt: "Summary"})
		case "/internal/v1/llm/skill-analysis":
			var input skillAnalysisInput
			if !decode(&input) {
				return
			}
			var analysis object
			if input.Operation == "research_plan" {
				analysis = object{"queries": []string{input.Content}}
			} else {
				var batch struct{ Excerpts []documentExcerpt }
				if err := json.Unmarshal([]byte(input.Content), &batch); err != nil {
					t.Error(err)
				}
				facts := make([]sourcedSkillFact, 0, len(batch.Excerpts))
				for _, excerpt := range batch.Excerpts {
					facts = append(facts, sourcedSkillFact{excerpt.Text, excerpt.URL})
				}
				analysis = object{"facts": facts}
			}
			raw, _ := json.Marshal(analysis)
			write(object{"analysis": string(raw)})
		case "/internal/v1/builtin-tools/search":
			var input builtinSearchInput
			if decode(&input) {
				calls <- call{"search", input.Query}
				write(object{"sources": sources})
			}
		case "/internal/v1/builtin-tools/fetch":
			var input builtinFetchInput
			if !decode(&input) {
				return
			}
			calls <- call{"fetch", input.URL}
			if test.Scenario == "fetch_failure" {
				write(object{"code": "BUILTIN_EMPTY_PAGE", "sources": []builtinSource{}})
				return
			}
			for _, source := range sources {
				if source.URL == input.URL {
					write(object{"sources": []builtinSource{source}})
					return
				}
			}
			t.Errorf("unexpected fetch %q", input.URL)
			w.WriteHeader(404)
		case "/internal/v1/llm/stream":
			var input chatInput
			if !decode(&input) {
				return
			}
			if (input.SkillInstructions != "") != (test.Expected != "") {
				t.Error("unexpected skill instructions")
			}
			var evidence []skillEvalEvidence
			for _, m := range input.Messages {
				for _, prefix := range []string{attachmentContextPrefix, webContextPrefix} {
					if raw, ok := strings.CutPrefix(m.Content, prefix); ok {
						var batch []skillEvalEvidence
						if err := json.Unmarshal([]byte(raw), &batch); err != nil {
							t.Error(err)
						}
						evidence = append(evidence, batch...)
					}
				}
			}
			haveEvidence <- evidence
			var answer strings.Builder
			answer.WriteString("Fixture answer")
			for _, item := range evidence {
				link := item.CitationURL
				if link == "" {
					link = item.URL
				}
				fmt.Fprintf(&answer, "\n%s [Source](%s)", item.Text, link)
			}
			data, _ := json.Marshal(object{"text": answer.String()})
			w.Header().Set("Content-Type", "text/event-stream")
			fmt.Fprintf(w, "event: delta\ndata: %s\n\nevent: done\ndata: {}\n\n", data)
		default:
			t.Errorf("unexpected Runtime call %s", path)
			w.WriteHeader(404)
		}
	}))
	defer server.Close()
	client := &runtimeClient{base: server.URL, timeout: 10 * time.Second, client: *server.Client()}
	id, status, turn, answer := generate(client)
	if id != test.Expected || status != test.Status || turn != "completed" {
		t.Errorf("skill=%q status=%q turn=%q, want skill=%q and status=%q", id, status, turn, test.Expected, test.Status)
	}
	var delivered []skillEvalEvidence
	select {
	case delivered = <-haveEvidence:
	default:
		t.Fatal("final model did not receive the turn")
	}
	if test.Status != "needs_input" {
		for _, fact := range append(append([]string{}, test.Documents...), test.Web...) {
			if !strings.Contains(answer, fact) {
				t.Errorf("missing evidence fact %q", fact)
			}
		}
		for _, item := range delivered {
			url := item.CitationURL
			if url == "" {
				url = item.URL
			}
			if url == "" || !strings.Contains(answer, "]("+url+")") {
				t.Errorf("missing source citation %q", url)
			}
		}
	}
	searches, fetches := 0, 0
	close(calls)
	for call := range calls {
		switch call.path {
		case "search":
			searches++
			if !strings.Contains(call.value, test.Topic) || strings.Contains(call.value, "BLUE-GARDEN-127") {
				t.Errorf("unexpected search query %q", call.value)
			}
		case "fetch":
			fetches++
		}
	}
	if test.Topic == "" && searches+fetches != 0 || test.Topic != "" && searches == 0 || len(test.Web) > 0 && fetches == 0 ||
		searches > 6 || fetches > 12 {
		t.Errorf("unexpected tool budget: %d searches and %d fetches", searches, fetches)
	}
}
