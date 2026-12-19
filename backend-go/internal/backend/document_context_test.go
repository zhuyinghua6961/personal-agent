package backend

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"personal-agent/backend-go/internal/timeouts"
)

func TestDocumentEvidenceCoverageAcrossTurns(t *testing.T) {
	db := integrationDB(t)
	ctx := t.Context()
	exec := func(query string, args ...any) {
		t.Helper()
		if _, err := db.Exec(ctx, query, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec("INSERT INTO accounts (id) VALUES ($1)", evalAccount)
	var fixture harnessEvalCase
	fixture.ID = "H37"
	fixture.Input.Query = "这是什么"
	fixture.Input.Attachment = &struct {
		Type, Text string
		OCRPages   []string
	}{Type: "document", Text: "示例求职简历"}
	fixture.Expect.Intent.Web, fixture.Expect.Intent.Attachment = "none", true
	prompt := strings.Repeat("a", 64)
	first := seedEvalTurn(t, db, fixture, prompt)
	var conversationID, fileID string
	if err := db.QueryRow(ctx, "SELECT conversation_id,attachment_ids[1] FROM conversation_turns WHERE id=$1", first.TurnID).Scan(&conversationID, &fileID); err != nil {
		t.Fatal(err)
	}
	exec("UPDATE attachment_documents SET page_count=2,segment_count=62 WHERE attachment_id=$1", fileID)
	exec(`INSERT INTO attachment_document_segments (attachment_id, ordinal, source_id, page, content)
		SELECT $1, n, CASE WHEN n<=37 THEN 'p1-'||n ELSE 'p2-'||(n-37) END,
			CASE WHEN n<=37 THEN 1 ELSE 2 END,
			CASE WHEN n=62 THEN '项目经历：为虚构的鲸湾档案馆构建查询服务' ELSE '虚构简历字段 '||n END
		FROM generate_series(2,62) AS n`, fileID)

	adapter := harnessEvalAdapter{test: fixture, model: modelSummary{ID: evalIntentModel, Name: "Fixture", ProviderID: "eval", ProviderName: "Fixture provider", IntentPriority: 1}}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/internal/v1/llm/context" {
			_ = json.NewEncoder(w).Encode(modelBudget{ContextWindow: 500_000, OutputReserve: 100_000,
				Tokenizer: "utf8", UpstreamModel: evalModel, SystemPrompt: "Test system", SummaryPrompt: "Test summary"})
			return
		}
		adapter.serve(w, r)
	}))
	defer server.Close()
	client := &runtimeClient{base: server.URL, timeout: timeouts.Current().LLM, client: *server.Client()}

	run := func(id string) ([]documentExcerpt, []documentExcerpt) {
		t.Helper()
		claimed, err := claimTurn(ctx, db, turnLease())
		if err != nil || claimed.turn == nil || claimed.turn.TurnID != id {
			t.Fatalf("claim %s: %v", id, err)
		}
		if err := generateTurn(ctx, db, client, nil, claimed.turn); err != nil {
			t.Fatal(err)
		}
		var submitted []message
		var status string
		if err := db.QueryRow(ctx, "SELECT submitted_messages,status FROM conversation_turns WHERE id=$1", id).Scan(&submitted, &status); err != nil {
			t.Fatal(err)
		}
		if status != "completed" {
			t.Fatalf("turn status=%s", status)
		}
		var modelEvidence []documentExcerpt
		for _, item := range adapter.messages {
			modelEvidence = append(modelEvidence, evidenceFrom[documentExcerpt]([]message{item}, "Attachment excerpts")...)
		}
		return modelEvidence, evidenceFrom[documentExcerpt](submitted, "Attachment excerpts")
	}
	next := func(question string) string {
		t.Helper()
		id, userID, assistantID := uuid.NewString(), uuid.NewString(), uuid.NewString()
		exec(`INSERT INTO conversation_turns (id,conversation_id,idempotency_key,user_message_id,assistant_message_id,model_id,request_id,status,prompt_version)
			VALUES ($1,$2,$1::uuid::text,$3,$4,$5,'attachment-coverage','queued',$6)`, id, conversationID, userID, assistantID, evalModel, prompt)
		exec(`INSERT INTO conversation_messages (id,conversation_id,turn_id,role,content)
			VALUES ($1,$2,$3,'user',$4),($5,$2,$3,'assistant','')`, userID, conversationID, id, question, assistantID)
		return id
	}

	overviewInput, overview := run(first.TurnID)
	t.Run("short overview covers both pages", func(t *testing.T) {
		if !slices.ContainsFunc(adapter.messages, func(item message) bool {
			return strings.HasPrefix(item.Content, attachmentCoveragePrefix) && strings.Contains(item.Content, `"submittedPages":[1,2]`)
		}) {
			t.Fatal("model did not receive the coverage of both pages")
		}
		if len(overviewInput) != 62 || len(overview) != 62 || overview[61].Source != "p2-25" {
			t.Fatalf("overview omitted evidence: model=%d persisted=%d", len(overviewInput), len(overview))
		}
		var coverage []documentCoverage
		if err := db.QueryRow(ctx, `SELECT summary::jsonb->'files' FROM conversation_turn_steps
			WHERE turn_id=$1 AND step_key='attachment-context'`, first.TurnID).Scan(&coverage); err != nil {
			t.Fatal(err)
		}
		if len(coverage) != 1 || coverage[0].ParsedPages != 2 || coverage[0].SubmittedSegments != 62 ||
			len(coverage[0].SubmittedPages) != 2 || len(coverage[0].Limits) != 0 {
			t.Fatalf("unexpected coverage trace: %+v", coverage)
		}
	})

	t.Run("selection under a smaller budget", func(t *testing.T) {
		execution := &turn{conversationID: conversationID}
		budget := modelBudget{ContextWindow: 6400, OutputReserve: 400, SystemPrompt: "Test system"}
		selectEvidence := func(question string) []documentExcerpt {
			t.Helper()
			request := documentRequestFor(question)
			excerpts, _, err := attachedDocumentExcerpts(ctx, db, execution, []turnAttachment{{id: fileID}}, question, request)
			if err != nil {
				t.Fatal(err)
			}
			_, selected, err := documentQuestion(budget, chatInput{Messages: []message{{"user", question}}}, excerpts, request.identify)
			if err != nil {
				t.Fatal(err)
			}
			return selected
		}
		overview := selectEvidence("请概括这份简历的主要内容")
		if len(overview) == 0 || len(overview) >= 62 || overview[0].Page == nil || *overview[0].Page != 1 ||
			overview[len(overview)-1].Page == nil || *overview[len(overview)-1].Page != 2 {
			t.Fatalf("limited overview did not cover both pages: %+v", overview)
		}
		fact := selectEvidence("鲸湾档案馆相关的项目经历是什么？")
		for _, excerpt := range fact {
			if excerpt.Source == "p2-25" {
				return
			}
		}
		t.Fatal("targeted lookup omitted a matching fragment near the end")
	})

	// Make the prior turn resemble a clipped legacy response. The new turn must
	// obtain page 2 from the attachment rather than from the replayed input.
	firstPage := make([]documentExcerpt, 1)
	firstPage[0] = documentExcerpt{AttachmentID: fileID, Source: "p1-1", Text: "示例求职简历"}
	saved, err := marshalJSON(firstPage)
	if err != nil {
		t.Fatal(err)
	}
	exec("UPDATE conversation_turns SET submitted_messages=$2 WHERE id=$1", first.TurnID,
		[]message{{"user", attachmentContextPrefix + string(saved)}, {"user", fixture.Input.Query}})
	adapter.test.Expect.Intent.Attachment = false
	followUp := next("第二页有哪些项目？")
	followUpInput, followUpEvidence := run(followUp)
	t.Run("follow-up reads the missing page", func(t *testing.T) {
		if len(followUpEvidence) != 25 || len(followUpInput) != 26 {
			t.Fatalf("expected fresh page 2 and replayed page 1: model=%d persisted=%d", len(followUpInput), len(followUpEvidence))
		}
		for _, excerpt := range followUpEvidence {
			if excerpt.AttachmentID != fileID || excerpt.Page == nil || *excerpt.Page != 2 {
				t.Fatalf("unexpected follow-up source: %+v", excerpt)
			}
		}
	})

	_, unrelated := run(next("用 Go 写个冒泡排序"))
	if len(unrelated) > 0 {
		t.Fatalf("unrelated turn re-read %d fragments", len(unrelated))
	}
	t.Run("deleting a reopened attachment invalidates its replay", func(t *testing.T) {
		_, err := transaction(ctx, db, pgx.TxOptions{}, func(tx pgx.Tx) (struct{}, error) {
			if err := lockContextEvidence(ctx, tx, conversationID); err != nil {
				return struct{}{}, err
			}
			if _, err := tx.Exec(ctx, "DELETE FROM conversation_files WHERE conversation_id=$1 AND object_id=$2", conversationID, fileID); err != nil {
				return struct{}{}, err
			}
			return struct{}{}, invalidateAttachmentContext(ctx, tx, conversationID, fileID)
		})
		if err != nil {
			t.Fatal(err)
		}
		var invalidated bool
		if err := db.QueryRow(ctx, "SELECT submitted_messages IS NULL AND skill_evidence_invalid FROM conversation_turns WHERE id=$1", followUp).Scan(&invalidated); err != nil || !invalidated {
			t.Fatalf("reopened attachment replay was not invalidated: %v", err)
		}
	})
}
