package backend

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

func TestPDFCommandOutputLimit(t *testing.T) {
	_, err := runPDFTool(context.Background(), 4, "sh", "-c", "printf '%s' '12345'")
	if !errors.Is(err, parseTooLarge) {
		t.Fatalf("output limit error: %v", err)
	}
}

func TestParseDocumentTextPositions(t *testing.T) {
	ctx := context.Background()
	long := strings.Repeat("a", segmentBytes-1) + "界"
	for _, kind := range []string{"txt", "markdown"} {
		result, err := parseDocument(ctx, kind, strings.NewReader("\ufeff一行\r\n二行\r\n\t\r\n"+long+"\r\n末行"))
		if err != nil || len(result.segments) != 3 {
			t.Fatalf("%s: %d segments, %v", kind, len(result.segments), err)
		}
		for i, want := range []struct {
			source, text string
			start, end   int
		}{{"l1-1", "一行\n二行", 1, 2}, {"l4-1", long[:segmentBytes-1], 4, 4}, {"l4-2", "界\n末行", 4, 5}} {
			got := result.segments[i]
			if got.Ordinal != i+1 || got.SourceID != want.source || got.Text != want.text ||
				*got.LineStart != want.start || *got.LineEnd != want.end || got.Page != nil {
				t.Errorf("%s segment %d: %+v", kind, i+1, got)
			}
		}
	}
	for _, data := range []string{"\xff", "text\x00"} {
		if _, err := parseDocument(ctx, "txt", strings.NewReader(data)); !errors.Is(err, parseInvalidText) {
			t.Errorf("invalid text error: %v", err)
		}
	}
}

func TestAttachmentDocumentLeasesAndDeletion(t *testing.T) {
	db := integrationDB(t)
	ctx := context.Background()
	s := &Service{db: db}
	conversationID := uuid.NewString()
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := db.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec("INSERT INTO accounts (id) VALUES ('documents')")
	exec("INSERT INTO conversations (id,account_id,title) VALUES ($1,'documents','test')", conversationID)
	file := func() string {
		id := uuid.NewString()
		exec(`INSERT INTO stored_objects (id,object_key,filename,content_type,size_bytes)
			VALUES ($1,$2,'test.txt','text/plain',7)`, id, "files/"+id)
		exec("INSERT INTO conversation_files (object_id,conversation_id) VALUES ($1,$2)", id, conversationID)
		return id
	}
	queue := func(id string) {
		t.Helper()
		if err := enqueueAttachmentDocument(ctx, db, id); err != nil {
			t.Fatal(err)
		}
	}
	counts := func(id string, docs, segments int) {
		t.Helper()
		var d, n int
		err := db.QueryRow(ctx, `SELECT (SELECT count(*) FROM attachment_documents WHERE attachment_id=$1),
			(SELECT count(*) FROM attachment_document_segments WHERE attachment_id=$1)`, id).Scan(&d, &n)
		if err != nil || d != docs || n != segments {
			t.Fatalf("document counts: got (%d, %d, %v), want (%d, %d)", d, n, err, docs, segments)
		}
	}
	result, err := parseDocument(ctx, "txt", strings.NewReader("one\n\ntwo"))
	if err != nil {
		t.Fatal(err)
	}
	id := file()
	queue(id)
	queue(id)
	var group sync.WaitGroup
	claimed := make(chan documentJob, 2)
	for range 2 {
		group.Add(1)
		go func() {
			defer group.Done()
			job, err := s.claimAttachmentDocument(ctx)
			switch {
			case err == nil:
				claimed <- job
			case !errors.Is(err, pgx.ErrNoRows):
				t.Error(err)
			}
		}()
	}
	group.Wait()
	close(claimed)
	if len(claimed) != 1 {
		t.Fatalf("concurrent claims: %d", len(claimed))
	}
	stale := <-claimed
	queue(id)
	exec("UPDATE attachment_documents SET lease_until=now()-interval '1 second' WHERE attachment_id=$1", id)
	if _, err := s.claimAttachmentDocument(ctx); !errors.Is(err, pgx.ErrNoRows) {
		t.Fatalf("expired task should fail before retry: %v", err)
	}
	var status, code string
	err = db.QueryRow(ctx, "SELECT status,error_code FROM attachment_documents WHERE attachment_id=$1", id).Scan(&status, &code)
	if err != nil || status != "failed" || code != string(parseTimeout) {
		t.Fatalf("expired task: %s %s %v", status, code, err)
	}
	queue(id)
	current, err := s.claimAttachmentDocument(ctx)
	if err != nil || current.id != id || current.token == stale.token {
		t.Fatalf("retry claim: %v", err)
	}
	finish := func(job documentJob) {
		t.Helper()
		if err := s.finishAttachmentDocument(ctx, job, result, nil); err != nil {
			t.Fatal(err)
		}
	}
	finish(stale)
	counts(id, 1, 0)
	finish(current)
	finish(current)
	queue(id)
	counts(id, 1, 2)

	deleted := file()
	queue(deleted)
	inFlight, err := s.claimAttachmentDocument(ctx)
	if err != nil || inFlight.id != deleted {
		t.Fatalf("claim attachment to delete: %v", err)
	}
	requestURL := "/v1/conversations/" + conversationID + "/files/" + deleted
	req := withTestID(httptest.NewRequest(http.MethodDelete, requestURL, nil), conversationID)
	chi.RouteContext(req.Context()).URLParams.Add("fileID", deleted)
	response := httptest.NewRecorder()
	err = s.deleteFile(&request{ResponseWriter: response, Request: req, account: account{ID: "documents"}})
	if err != nil || response.Code != http.StatusNoContent {
		t.Fatalf("delete during parsing: HTTP %d, %v", response.Code, err)
	}
	finish(inFlight)
	counts(deleted, 0, 0)
	exec("DELETE FROM conversation_files WHERE object_id=$1", id)
	counts(id, 0, 0)
}
