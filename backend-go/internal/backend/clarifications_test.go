package backend

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
)

func TestClarificationContinuation(t *testing.T) {
	ctx := t.Context()
	db := integrationDB(t)
	conversationID, otherID, fileID := uuid.NewString(), uuid.NewString(), uuid.NewString()
	root := "Compare the two sets of quarterly sales figures."
	const attachmentText = "Quarterly sales figures: 12345"
	if _, err := db.Exec(ctx, "INSERT INTO accounts(id) VALUES ('clarification-test')"); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(ctx, "INSERT INTO conversations(id, account_id, title) VALUES ($1,'clarification-test','test'),($2,'clarification-test','test')", conversationID, otherID); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(ctx, `INSERT INTO stored_objects(id, object_key, filename, content_type, size_bytes, cleanup_after)
		VALUES($1,$1::uuid::text,'sales.txt','text/plain',1,now()+interval '1 hour')`, fileID); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(ctx, "INSERT INTO draft_attachments(object_id,account_id,upload_id,checksum) VALUES($1,'clarification-test',$1,'test')", fileID); err != nil {
		t.Fatal(err)
	}
	version := uuid.NewString()
	if _, err := db.Exec(ctx, "INSERT INTO model_config_versions(id,providers,published_by,reason) VALUES ($1,'[]','test','test')", version); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(ctx, "INSERT INTO model_config_active(version_id) VALUES ($1)", version); err != nil {
		t.Fatal(err)
	}
	city := clarificationQuestion{ID: "region", Prompt: "Which region?", Required: true}
	period := clarificationQuestion{ID: "period", Prompt: "Which period?", Required: true,
		Options:     []clarificationOption{{ID: "quarter", Label: "This quarter"}, {ID: "year", Label: "This year"}},
		Recommended: "quarter", RecommendationReason: "The request compares quarterly figures."}
	currency := clarificationQuestion{ID: "currency", Prompt: "Which currency?", Required: true}
	view := clarificationQuestion{ID: "view", Prompt: "Table or list?"}
	var chats atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/internal/v1/models":
			fmt.Fprint(w, `{"models":[{"id":"mock/chat","name":"Mock","providerId":"mock","providerName":"Mock","intentPriority":1}]}`)
		case "/internal/v1/llm/context":
			fmt.Fprint(w, `{"contextWindow":16384,"outputReserve":512,"tokenizer":"utf8","upstreamModel":"chat","systemPrompt":"system","summaryPrompt":"summary"}`)
		case "/internal/v1/llm/intent":
			var input intentQuestion
			if err := json.NewDecoder(r.Body).Decode(&input); err != nil {
				t.Error(err)
			}
			if input.Question != root || len(input.Attachments) != 1 || input.Attachments[0].Name != "sales.txt" {
				t.Errorf("original question or attachment lost: %q %+v", input.Question, input.Attachments)
			}
			result := turnIntent{Web: "none", Links: []int{}, Attachment: true}
			switch current := input.Clarification; {
			case current == nil:
				result.Questions = []clarificationQuestion{city, period}
			case len(current.Notes) != 0:
				if current.Notes[0] != "USD" || len(current.Pending) != 1 || current.Pending[0].ID != currency.ID {
					t.Errorf("unexpected natural-language continuation: %+v", current)
				}
			case len(current.Resolved) == 1:
				r := current.Resolved[0]
				if r.Selection != "This quarter" || r.Text != "exclude refunds" {
					t.Errorf("selection or supplement lost: %+v", r)
				}
			case len(current.Resolved) == 2:
				if !slices.ContainsFunc(current.Resolved, func(a clarificationResolution) bool { return a.Text == "West Coast" }) {
					t.Errorf("custom answer lost: %+v", current)
				}
				result.Questions = []clarificationQuestion{currency, view}
			case len(current.Resolved) == 4:
				result.Questions = []clarificationQuestion{currency, view}
			}
			result.Clarify = len(result.Questions) > 0
			body, _ := json.Marshal(result)
			json.NewEncoder(w).Encode(object{"text": string(body)})
		case "/internal/v1/llm/stream":
			chats.Add(1)
			var input chatInput
			if err := json.NewDecoder(r.Body).Decode(&input); err != nil {
				t.Error(err)
			}
			messages, _ := json.Marshal(input.Messages)
			for _, want := range []string{root, "This quarter", "exclude refunds", "West Coast", "USD", attachmentText} {
				if !strings.Contains(string(messages), want) {
					t.Errorf("answer model missing %q", want)
				}
			}
			w.Header().Set("Content-Type", "text/event-stream")
			fmt.Fprint(w, "event: delta\ndata: {\"text\":\"Comparison ready\"}\n\nevent: done\ndata: {}\n\n")
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()
	client := &runtimeClient{base: server.URL, token: "runtime", timeout: 5 * time.Second}
	service := Service{db: db, runtime: client, models: &modelConfig{db: db, ready: true}}

	submit := func(id, key, text string, reply *clarificationReply) (turnIDs, error) {
		t.Helper()
		body, _ := json.Marshal(object{"modelId": "mock/chat", "content": text, "clarificationReply": reply})
		if reply == nil {
			body, _ = json.Marshal(object{"modelId": "mock/chat", "content": text, "attachmentIds": []string{fileID}})
		}
		req := withTestID(httptest.NewRequest("POST", "/", strings.NewReader(string(body))), id)
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Idempotency-Key", key)
		res := httptest.NewRecorder()
		err := service.enqueueTurn(&request{Request: req, ResponseWriter: res, id: uuid.NewString(), account: account{ID: "clarification-test"}})
		var ids turnIDs
		if err == nil && (res.Code != 202 || json.Unmarshal(res.Body.Bytes(), &ids) != nil || ids.TurnID == "") {
			t.Fatalf("turn submission: %d %s", res.Code, res.Body)
		}
		return ids, err
	}
	run := func(ids turnIDs, err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
		claimed, err := claimTurn(ctx, db, 35*time.Second)
		if err != nil || claimed.turn == nil || claimed.turn.TurnID != ids.TurnID {
			t.Fatalf("turn claim: %v %v", claimed.turn, err)
		}
		if err := generateTurn(ctx, db, client, nil, claimed.turn); err != nil {
			t.Fatal(err)
		}
		var status string
		var code *string
		if err := db.QueryRow(ctx, "SELECT status, failure_code FROM conversation_turns WHERE id=$1", ids.TurnID).Scan(&status, &code); err != nil || status != "completed" {
			t.Fatalf("turn status: %q %v %v", status, code, err)
		}
	}
	check := func(id string, round int, deferred bool, questions ...string) {
		t.Helper()
		c, err := readClarification(ctx, db, conversationID, id)
		if err != nil {
			t.Fatal(err)
		}
		var ids []string
		for _, q := range c.Questions {
			ids = append(ids, q.ID)
		}
		if c.Round != round || c.Deferred != deferred || !slices.Equal(ids, questions) {
			t.Fatalf("round %d: %+v", round, c)
		}
	}

	first, err := submit(conversationID, "original", root, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(ctx, "INSERT INTO attachment_documents(attachment_id,status,page_count,segment_count) VALUES ($1,'ready',1,1) ON CONFLICT (attachment_id) DO UPDATE SET status='ready',page_count=1,segment_count=1", fileID); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(ctx, "INSERT INTO attachment_document_segments VALUES ($1,1,'p1-1',1,NULL,NULL,$2)", fileID, attachmentText); err != nil {
		t.Fatal(err)
	}
	run(first, err)
	check(first.TurnID, 1, false, "region", "period")
	answer := &clarificationReply{TurnID: first.TurnID, Answers: []clarificationAnswer{{QuestionID: "period", OptionID: "quarter", Text: "exclude refunds"}}}
	if _, err := submit(otherID, "foreign", "", answer); !errors.Is(err, staleClarification) {
		t.Fatalf("cross-conversation reply: %v", err)
	}
	second, err := submit(conversationID, "partial", "", answer)
	run(second, err)
	check(second.TurnID, 2, false, "region")
	if duplicate, err := submit(conversationID, "partial", "", answer); err != nil || duplicate != second {
		t.Fatalf("idempotent reply: %+v %v", duplicate, err)
	}
	if _, err := submit(conversationID, "stale", "", answer); !errors.Is(err, staleClarification) {
		t.Fatalf("already submitted reply: %v", err)
	}
	third, err := submit(conversationID, "custom", "", &clarificationReply{TurnID: second.TurnID,
		Answers: []clarificationAnswer{{QuestionID: "region", Text: "West Coast"}}})
	run(third, err)
	check(third.TurnID, 3, false, "currency", "view")
	fourth, err := submit(conversationID, "skip", "", &clarificationReply{TurnID: third.TurnID,
		Answers: []clarificationAnswer{{QuestionID: "currency", Skipped: true}, {QuestionID: "view", Skipped: true}}})
	run(fourth, err)
	check(fourth.TurnID, 4, true, "currency")
	if chats.Load() != 0 {
		t.Fatal("main model ran while required information was missing")
	}
	final, err := submit(conversationID, "natural", "USD", &clarificationReply{TurnID: fourth.TurnID})
	run(final, err)
	if chats.Load() != 1 {
		t.Fatalf("main model calls: %d", chats.Load())
	}
	req := withTestID(httptest.NewRequest("GET", "/", nil), conversationID)
	res := httptest.NewRecorder()
	if err := service.conversationDetail(&request{Request: req, ResponseWriter: res, account: account{ID: "clarification-test"}}); err != nil {
		t.Fatal(err)
	}
	if body := res.Body.String(); !strings.Contains(body, `"recommendationReason"`) || !strings.Contains(body, `"clarificationReplyTo"`) ||
		!strings.Contains(body, "Comparison ready") || strings.Contains(body, `"resolved":`) {
		t.Fatalf("conversation detail projection: %s", body)
	}
	events, err := service.eventPage(ctx, "clarification-test", 0)
	if err != nil || !slices.ContainsFunc(events, func(event accountEvent) bool {
		var data struct {
			Clarification *turnClarification
		}
		return event.name == "turn.completed" && json.Unmarshal(event.data, &data) == nil &&
			data.Clarification != nil && data.Clarification.Deferred
	}) {
		t.Fatalf("missing deferred completion event: %v", err)
	}
	var recorded bool
	if err := db.QueryRow(ctx, `SELECT $2::uuid=ANY(skill_attachment_ids) AND submitted_messages IS NOT NULL
		FROM conversation_turns WHERE id=$1`, final.TurnID, fileID).Scan(&recorded); err != nil || !recorded {
		t.Fatalf("inherited attachment evidence was not recorded: %v", err)
	}
	req = withTestID(httptest.NewRequest("DELETE", "/", nil), conversationID)
	chi.RouteContext(req.Context()).URLParams.Add("fileID", fileID)
	res = httptest.NewRecorder()
	if err := service.deleteFile(&request{Request: req, ResponseWriter: res, account: account{ID: "clarification-test"}}); err != nil || res.Code != http.StatusNoContent {
		t.Fatalf("delete file: status=%d error=%v", res.Code, err)
	}
	var invalidated bool
	if err := db.QueryRow(ctx, `SELECT submitted_messages IS NULL AND skill_evidence_invalid
		FROM conversation_turns WHERE id=$1`, final.TurnID).Scan(&invalidated); err != nil || !invalidated {
		t.Fatalf("inherited attachment evidence survived deletion: %v", err)
	}
}
