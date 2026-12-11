package backend

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
)

func TestShareMarkdownProjection(t *testing.T) {
	source := "[Read this](/?conversation=PRIVATE_ID) and ![diagram](https://external.example/IMAGE_URL)\n\n" +
		"<script>unsafe</script>\n\n" +
		"| Left | Right |\n| --- | --- |\n| one | two |\n\n" +
		"~~~html\n<img src=x onerror=example>\n~~~\n"
	remaining := maxShareTableCells
	out, err := renderSharedMarkdown(source, &remaining)
	if err != nil {
		t.Fatal(err)
	}
	for _, expected := range []string{"Read this", "diagram", "<table>", "<pre><code>", "&lt;img src=x onerror=example&gt;"} {
		if !strings.Contains(out, expected) {
			t.Errorf("expected %q in projection, got %q", expected, out)
		}
	}
	for _, removed := range []string{"PRIVATE_ID", "IMAGE_URL", "<script", "<img", "<a "} {
		if strings.Contains(out, removed) {
			t.Errorf("unexpected %q in projection", removed)
		}
	}
}

func TestShareMarkdownTableBudget(t *testing.T) {
	remaining := 16
	table := "| A | B |\n| --- | --- |\n| 1 | 2 |\n"
	if out, err := renderSharedMarkdown(table, &remaining); err != nil || !strings.Contains(out, "<table>") {
		t.Fatalf("small table failed: %q, %v", out, err)
	}
	if _, err := renderSharedMarkdown(table, &remaining); !errors.Is(err, shareTooLarge) {
		t.Fatalf("expected aggregate table budget to reject a second table, got %v", err)
	}
}

func TestRevokedConversationSharesCountTowardStorageLimit(t *testing.T) {
	db := integrationDB(t)
	ctx := context.Background()
	owner := "sharing-owner"
	conversationID := uuid.NewString()
	origin := "https://share.example.test"
	exec := func(query string, parameters ...any) {
		t.Helper()
		if _, err := db.Exec(ctx, query, parameters...); err != nil {
			t.Fatal(err)
		}
	}
	exec("INSERT INTO accounts (id) VALUES ($1)", owner)
	exec("INSERT INTO conversations (id,account_id,title) VALUES ($1,$2,'test')", conversationID, owner)
	exec("UPDATE conversation_share_settings SET enabled=true,base_url=$1", origin)
	for i := 0; i < maxRetainedShareBytes/maxShareSnapshot; i++ {
		exec(`INSERT INTO conversation_shares (id,account_id,conversation_id,settings_generation,account_generation,
			idempotency_key,fingerprint,title,messages,snapshot_bytes,created_at,expires_at,revoked_at)
			VALUES ($1,$2,$3,1,1,$4,decode('00','hex'),'test','[]',$5,now(),now()+interval '1 day',now())`,
			uuid.NewString(), owner, conversationID, uuid.NewString(), maxShareSnapshot)
	}
	service := &Service{db: db, sharing: conversationShareConfig{key: bytes.Repeat([]byte{1}, 32),
		origins: map[string]struct{}{origin: {}}}}
	input, err := json.Marshal(shareSelection{Title: "test", MessageIDs: []string{uuid.NewString()}, Days: 7, Key: uuid.NewString()})
	if err != nil {
		t.Fatal(err)
	}
	router := chi.NewRouter()
	router.Post("/{id}", func(w http.ResponseWriter, req *http.Request) {
		r := &request{ResponseWriter: w, Request: req, account: account{ID: owner}}
		if err := service.createConversationShare(r); err != nil {
			r.fail(err)
		}
	})
	req := httptest.NewRequest(http.MethodPost, "/"+conversationID, bytes.NewReader(input))
	req.Header.Set("Content-Type", "application/json")
	response := httptest.NewRecorder()
	router.ServeHTTP(response, req)
	if response.Code != http.StatusConflict || !strings.Contains(response.Body.String(), "SHARE_HISTORY_LIMIT_REACHED") {
		t.Fatalf("retained snapshot quota: %d %s", response.Code, response.Body.String())
	}
}
