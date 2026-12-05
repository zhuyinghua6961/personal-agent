package backend

import (
	"context"
	"encoding/json"
	"errors"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
)

func TestBoundedHistoryAndAttachmentInvalidation(t *testing.T) {
	db := integrationDB(t)
	ctx := context.Background()
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := db.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec(`INSERT INTO accounts (id) VALUES ($1)`, evalAccount)
	var fixture harnessEvalCase
	fixture.ID = "cache-context-regression"
	fixture.Input.History = []message{{"user", "Old question"}, {"assistant", "Old answer"}, {"user", "Recent question"}, {"assistant", "Recent answer"}}
	fixture.Input.Attachment = &struct {
		Type, Text string
		OCRPages   []string
	}{Type: "document", Text: "Document fixture"}
	prompt := strings.Repeat("a", 64)
	ids := seedEvalTurn(t, db, fixture, prompt)
	var conversationID, fileID string
	var before int64
	if err := db.QueryRow(ctx, `SELECT t.conversation_id,t.attachment_ids[1],u.position FROM conversation_turns t
		JOIN conversation_messages u ON u.id=t.user_message_id WHERE t.id=$1`, ids.TurnID).Scan(&conversationID, &fileID, &before); err != nil {
		t.Fatal(err)
	}
	evidence := []message{{"user", attachmentContextPrefix + strings.Repeat("attachment detail ", 100)}, {"user", "Old question"}}
	exec(`UPDATE conversation_turns SET submitted_messages=$2,attachment_ids=ARRAY[$3::uuid]
		WHERE user_message_id=(SELECT id FROM conversation_messages WHERE conversation_id=$1 ORDER BY position LIMIT 1)`, conversationID, evidence, fileID)
	latest, hasOlder, err := readHistoryTurns(ctx, db, conversationID, 0, before, 10, 1024, true)
	if err != nil || !hasOlder || len(latest) != 1 || latest[0].messages[0].Content != "Recent question" {
		t.Fatalf("recent history count=%d older=%v error=%v", len(latest), hasOlder, err)
	}
	oldest, hasNewer, err := readHistoryTurns(ctx, db, conversationID, 0, before, 10, 1024, false)
	if err != nil || !hasNewer || len(oldest) != 1 || oldest[0].messages[0] != evidence[0] {
		t.Fatalf("oldest history count=%d newer=%v error=%v", len(oldest), hasNewer, err)
	}
	claim, err := claimTurn(ctx, db, time.Minute)
	if err != nil || claim.turn == nil || claim.turn.TurnID != ids.TurnID {
		t.Fatalf("claim: %v", err)
	}
	summarizer := turnSummarizer{db: db, turn: claim.turn, input: contextInput{ModelID: evalModel, PromptVersion: prompt}}
	saved := conversationSummary{Through: oldest[0].last, MessageID: oldest[0].lastID, Content: json.RawMessage(`{"facts":["attachment detail"]}`)}
	if err := summarizer.save(ctx, saved); err != nil {
		t.Fatal(err)
	}
	req := withTestID(httptest.NewRequest("DELETE", "/", nil), conversationID)
	chi.RouteContext(req.Context()).URLParams.Add("fileID", fileID)
	res := httptest.NewRecorder()
	service := Service{db: db}
	if err := service.deleteFile(&request{Request: req, ResponseWriter: res, account: account{ID: evalAccount}}); err != nil || res.Code != 204 {
		t.Fatalf("delete file: status=%d error=%v", res.Code, err)
	}
	if err := summarizer.save(ctx, saved); !errors.Is(err, contextEvidenceChanged) {
		t.Fatalf("expected stale summary to be rejected, got %v", err)
	}
	summary, err := readSummary(ctx, db, conversationID)
	if err != nil || summary.Through != 0 || summary.Content != nil || summary.Revision != 1 {
		t.Fatalf("expected invalidated summary, got %+v error=%v", summary, err)
	}
	if err := markSubmitted(ctx, db, claim.turn, chatInput{turnMessages: evidence}); err != nil {
		t.Fatal(err)
	}
	var retained int
	if err := db.QueryRow(ctx, `SELECT count(*) FROM conversation_turns WHERE conversation_id=$1 AND submitted_messages IS NOT NULL`, conversationID).Scan(&retained); err != nil || retained != 0 {
		t.Fatalf("deleted attachment evidence survived: count=%d error=%v", retained, err)
	}
}
