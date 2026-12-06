package backend

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"personal-agent/backend-go/internal/prompts"
	"personal-agent/backend-go/internal/skills"
)

func TestBuiltinSkillTurns(t *testing.T) {
	db := integrationDB(t)
	ctx := context.Background()
	if _, err := db.Exec(ctx, "INSERT INTO accounts (id) VALUES ($1)", evalAccount); err != nil {
		t.Fatal(err)
	}
	version, err := prompts.DefaultVersion()
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name, id, query       string
		automatic, attachment bool
		wantStatus            string
		wantWeb               bool
	}{
		{"summary", "document-summary", "总结这份报告", true, true, "completed", false},
		{"needs input", "material-comparison", "比较这份报告", false, true, "needs_input", false},
		{"offline", "research-brief", "只根据这份附件做调研简报", false, true, "completed", false},
		{"online", "research-brief", "调研公共交通近况", false, false, "completed", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var fixture harnessEvalCase
			fixture.ID, fixture.Input.Query = tc.name, tc.query
			if tc.attachment {
				fixture.Input.Attachment = &struct {
					Type, Text string
					OCRPages   []string
				}{"document", "The project opened in 2024.", nil}
			}
			ids := seedEvalTurn(t, db, fixture, version)
			explicit := tc.id
			if tc.automatic {
				explicit = ""
			}
			if _, err := db.Exec(ctx, "UPDATE conversation_turns SET requested_skill_id=$2,skill_catalog=$3 WHERE id=$1", ids.TurnID, explicit, snapshotSkillCatalog()); err != nil {
				t.Fatal(err)
			}
			web := make(chan string, 32)
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				write := func(value any) { _ = json.NewEncoder(w).Encode(value) }
				switch r.URL.Path {
				case "/internal/v1/models":
					write(object{"models": []modelSummary{{ID: evalModel, Name: "Fixture", ProviderID: "eval", ProviderName: "Fixture", IntentPriority: 1}}})
				case "/internal/v1/llm/intent":
					data, _ := json.Marshal(object{"web": "none", "attachment": tc.attachment, "clarify": false, "links": []int{}, "topic": "", "skill": object{"id": tc.id, "parameters": object{}}})
					write(object{"text": string(data)})
				case "/internal/v1/llm/context":
					write(modelBudget{ContextWindow: 24000, OutputReserve: 2048, Tokenizer: "utf8", UpstreamModel: evalModel, SystemPrompt: "System", SummaryPrompt: "Summary"})
				case "/internal/v1/llm/skill-analysis":
					write(object{"analysis": `{"queries":["公共交通 官方公告"]}`})
				case "/internal/v1/builtin-tools/search":
					web <- "search"
					write(object{"sources": []builtinSource{{URL: "https://example.com/public-report", Title: "Report", Text: "Report published in 2024."}}})
				case "/internal/v1/builtin-tools/fetch":
					web <- "fetch"
					write(object{"sources": []builtinSource{{URL: "https://example.com/public-report", Title: "Report", Text: "The transit project opened in 2024."}}})
				case "/internal/v1/llm/stream":
					var input chatInput
					if err := json.NewDecoder(r.Body).Decode(&input); err != nil || input.SkillInstructions == "" {
						http.Error(w, "missing skill instructions", 400)
						return
					}
					answer := "Fixture answer"
					for _, m := range input.Messages {
						if raw, ok := strings.CutPrefix(m.Content, attachmentContextPrefix); ok {
							var sources []skillExcerpt
							if json.Unmarshal([]byte(raw), &sources) == nil && len(sources) > 0 {
								answer += " [Document](" + sources[0].URL + ")"
							}
						}
						if raw, ok := strings.CutPrefix(m.Content, webContextPrefix); ok {
							var sources []webEvidence
							if json.Unmarshal([]byte(raw), &sources) == nil && len(sources) > 0 {
								answer += " [Report](" + sources[0].CitationURL + ")"
							}
						}
					}
					w.Header().Set("Content-Type", "text/event-stream")
					data, _ := json.Marshal(object{"text": answer})
					fmt.Fprintf(w, "event: delta\ndata: %s\n\nevent: done\ndata: {}\n\n", data)
				default:
					t.Errorf("Unexpected Runtime call %s", r.URL.Path)
					w.WriteHeader(404)
				}
			}))
			defer server.Close()
			client := &runtimeClient{base: server.URL, timeout: 10 * time.Second, client: *server.Client()}
			claimed, err := claimTurn(ctx, db, time.Minute)
			if err != nil || claimed.turn == nil || claimed.turn.TurnID != ids.TurnID {
				t.Fatalf("claim: %+v %v", claimed, err)
			}
			if err := generateTurn(ctx, db, client, nil, claimed.turn); err != nil {
				t.Fatal(err)
			}
			var skillID, skillStatus, turnStatus string
			if err := db.QueryRow(ctx, `SELECT COALESCE(skill->>'id',''),COALESCE(skill->>'status',''),status FROM conversation_turns WHERE id=$1`, ids.TurnID).Scan(&skillID, &skillStatus, &turnStatus); err != nil {
				t.Fatal(err)
			}
			if skillID != tc.id || skillStatus != tc.wantStatus || turnStatus != "completed" {
				t.Fatalf("skill=%s status=%s turn=%s", skillID, skillStatus, turnStatus)
			}
			if (len(web) > 0) != tc.wantWeb {
				t.Fatalf("got %d web calls", len(web))
			}
		})
	}
}

func TestBuiltinSkillCancellation(t *testing.T) {
	db := integrationDB(t)
	ctx := context.Background()
	if _, err := db.Exec(ctx, "INSERT INTO accounts (id) VALUES ($1)", evalAccount); err != nil {
		t.Fatal(err)
	}
	version, err := prompts.DefaultVersion()
	if err != nil {
		t.Fatal(err)
	}
	var fixture harnessEvalCase
	fixture.ID, fixture.Input.Query = "skill-cancel", "调研公共交通近况"
	ids := seedEvalTurn(t, db, fixture, version)
	claimed, err := claimTurn(ctx, db, time.Minute)
	if err != nil || claimed.turn == nil {
		t.Fatalf("claim: %+v %v", claimed, err)
	}
	current := claimed.turn
	metadata := object{"id": "research-brief", "version": "fixture", "status": "running"}
	if err := (&turnHarness{turnExecution: turnExecution{db: db, turn: current}}).saveSkill(ctx, metadata, nil, 0); err != nil {
		t.Fatal(err)
	}
	started, interrupted := make(chan struct{}), make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = r.Body.Read(make([]byte, 8192))
		close(started)
		select {
		case <-r.Context().Done():
			close(interrupted)
		case <-time.After(5 * time.Second):
		}
	}))
	defer server.Close()
	client := &runtimeClient{base: server.URL, timeout: 10 * time.Second, client: *server.Client()}
	done := make(chan error, 1)
	go func() { done <- generateTurn(ctx, db, client, nil, current) }()
	select {
	case <-started:
	case <-time.After(3 * time.Second):
		t.Fatal("runtime request did not start")
	}
	if err := cancelConversationTurn(ctx, db, "different-account", current.conversationID, ids.TurnID); err != conversationMissing {
		t.Fatalf("cross-account stop: %v", err)
	}
	for range 2 {
		if err := cancelConversationTurn(ctx, db, evalAccount, current.conversationID, ids.TurnID); err != nil {
			t.Fatal(err)
		}
	}
	select {
	case <-interrupted:
	case <-time.After(3 * time.Second):
		t.Fatal("runtime request was not interrupted")
	}
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	var status, failure, skill string
	var failures int
	if err := db.QueryRow(ctx, `SELECT status,failure_code,skill->>'status',
		(SELECT count(*) FROM conversation_account_events WHERE event_type='turn.failed' AND payload->>'turnId'=t.id::text)
		FROM conversation_turns t WHERE id=$1`, ids.TurnID).Scan(&status, &failure, &skill, &failures); err != nil {
		t.Fatal(err)
	}
	if status != "failed" || failure != turnCancelled.Code || skill != "cancelled" || failures != 1 {
		t.Fatalf("status=%s code=%s skill=%s failure events=%d", status, failure, skill, failures)
	}
}

func TestBuiltinSkillStageReuseAndInvalidation(t *testing.T) {
	db := integrationDB(t)
	ctx := context.Background()
	if _, err := db.Exec(ctx, "INSERT INTO accounts (id) VALUES ($1)", evalAccount); err != nil {
		t.Fatal(err)
	}
	version, err := prompts.DefaultVersion()
	if err != nil {
		t.Fatal(err)
	}
	var fixture harnessEvalCase
	fixture.ID, fixture.Input.Query = "skill-retry", "总结这份合同"
	fixture.Input.Attachment = &struct {
		Type, Text string
		OCRPages   []string
	}{"document", "The contract term is 12 months.", nil}
	ids := seedEvalTurn(t, db, fixture, version)
	var fileID string
	if err := db.QueryRow(ctx, "SELECT attachment_ids[1] FROM conversation_turns WHERE id=$1", ids.TurnID).Scan(&fileID); err != nil {
		t.Fatal(err)
	}
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		_ = json.NewEncoder(w).Encode(object{"analysis": `{"fact":"12 months"}`})
	}))
	defer server.Close()
	client := &runtimeClient{base: server.URL, timeout: 10 * time.Second, client: *server.Client()}
	runStage := func(want turnIDs) *turn {
		t.Helper()
		claimed, err := claimTurn(ctx, db, time.Minute)
		if err != nil || claimed.turn == nil || claimed.turn.TurnID != want.TurnID {
			t.Fatalf("claim: %+v %v", claimed, err)
		}
		current := claimed.turn
		h := &turnHarness{turnExecution: turnExecution{db: db, client: client, turn: current}}
		metadata := object{"id": "document-summary", "version": "fixture", "status": "running"}
		if err := h.saveSkill(ctx, metadata, []string{fileID}, 0); err != nil {
			t.Fatal(err)
		}
		var output struct{ Fact string }
		input := skillAnalysisInput{summaryInput{contextInput{evalModel, nil, version}, "The contract term is 12 months.", 512}, "document_facts"}
		valid, err := h.analyzeSkillStage(ctx, input, &output, 1024, func() bool { return output.Fact == "12 months" })
		if err != nil || !valid {
			t.Fatalf("stage valid=%v err=%v", valid, err)
		}
		return current
	}
	original := runStage(ids)
	if err := cancelConversationTurn(ctx, db, evalAccount, original.conversationID, original.TurnID); err != nil {
		t.Fatal(err)
	}
	retried, err := transaction(ctx, db, pgx.TxOptions{}, func(tx pgx.Tx) (turnIDs, error) {
		submission := turnSubmission{key: uuid.NewString(), model: evalModel, content: fixture.Input.Query, retryOf: ids.TurnID, thinkingMode: "default"}
		return queueTurn(ctx, tx, evalAccount, original.conversationID, "retry", submission, turnConfig{promptVersion: version})
	})
	if err != nil {
		t.Fatal(err)
	}
	retry := runStage(retried)
	if got := calls.Load(); got != 1 {
		t.Fatalf("expected one upstream analysis, got %d", got)
	}
	_, err = transaction(ctx, db, pgx.TxOptions{}, func(tx pgx.Tx) (struct{}, error) {
		if err := lockContextEvidence(ctx, tx, original.conversationID); err != nil {
			return struct{}{}, err
		}
		return struct{}{}, invalidateAttachmentContext(ctx, tx, original.conversationID, fileID)
	})
	if err != nil {
		t.Fatal(err)
	}
	var count int
	if err := db.QueryRow(ctx, "SELECT count(*) FROM conversation_skill_stage_results").Scan(&count); err != nil || count != 0 {
		t.Fatalf("cached stages after invalidation: %d, %v", count, err)
	}
	if err := authorizeSkillDispatch(ctx, db, retry); err != skillEvidenceChanged {
		t.Fatalf("retry with invalid evidence: %v", err)
	}
}

func TestVerifySkillCitations(t *testing.T) {
	approved := "https://example.com/report#snapshot-real"
	answer, partial := verifySkillCitations("[Report]("+approved+") [Invented](https://example.com/report#snapshot-fake)", []string{approved})
	if !partial || !strings.Contains(answer, approved) || strings.Contains(answer, "snapshot-fake") {
		t.Fatalf("partial=%v answer=%q", partial, answer)
	}
}

func TestSkillOutboundTopicUsesOnlyCurrentQuestion(t *testing.T) {
	if got := publicSkillTopic("调研公共交通", "Unpublished customer"); strings.Contains(got, "Unpublished") {
		t.Fatal("private derived topic reached search")
	}
	if got := publicSkillTopic("password: private", ""); got != "" {
		t.Fatal("secret-like input reached search")
	}
}

func snapshotSkillCatalog() []pinnedSkill {
	var result []pinnedSkill
	for _, definition := range skills.List() {
		result = append(result, pinnedSkill{definition, definition.Prompt})
	}
	return result
}
