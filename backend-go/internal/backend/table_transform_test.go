package backend

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime/multipart"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"personal-agent/backend-go/internal/skills"
	"personal-agent/backend-go/internal/timeouts"
)

func TestDocumentKindAndLargeTableSegmentBypass(t *testing.T) {
	if got := documentKind("legacy.xls", "application/vnd.ms-excel"); got != "xls" {
		t.Fatalf("expected xls, got %q", got)
	}
	if !isTabularKind("xls") || !isTabularKind("xlsx") || !isTabularKind("csv") || isTabularKind("pdf") {
		t.Fatalf("unexpected isTabularKind behavior")
	}
	if shouldParseDocumentSegments("legacy.xls", "application/vnd.ms-excel", 1024) {
		t.Fatalf("legacy .xls should bypass PG segment parsing")
	}
	if shouldParseDocumentSegments("huge.xlsx", "application/zip", maxInlineTableParseBytes+1) {
		t.Fatalf("xlsx > 10 MiB should bypass PG segment parsing")
	}
	if !shouldParseDocumentSegments("small.xlsx", "application/zip", 1024) {
		t.Fatalf("small xlsx should still parse segments for regular Q&A")
	}
	if !shouldParseDocumentSegments("doc.pdf", "application/pdf", 18<<20) {
		t.Fatalf("PDF <= 20 MiB should still parse segments")
	}
	smallButLong := strings.NewReader("id,amount\n" + strings.Repeat("A,1\n", maxInlineTableRows))
	if _, err := parseStructuredDocument(context.Background(), "csv", smallButLong); err != parseTooLarge {
		t.Fatalf("expected row count to prevent indexing, got %v", err)
	}
}

func TestReadUploadSpoolSmallAndLargeFiles(t *testing.T) {
	runCase := func(name string, size int, expectSpill bool) {
		t.Helper()
		payload := bytes.Repeat([]byte("A1,100.50\n"), size/10+1)[:size]
		expectedHash := fmt.Sprintf("%x", sha256.Sum256(payload))

		var body bytes.Buffer
		mw := multipart.NewWriter(&body)
		part, err := mw.CreateFormFile("file", name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := part.Write(payload); err != nil {
			t.Fatal(err)
		}
		if err := mw.Close(); err != nil {
			t.Fatal(err)
		}

		req := httptest.NewRequest(http.MethodPost, "/v1/attachments/drafts", &body)
		req.Header.Set("Content-Type", mw.FormDataContentType())
		rec := httptest.NewRecorder()
		r := &request{ResponseWriter: rec, Request: req, id: uuid.NewString()}

		stored, spool, err := readUploadSpool(r, maxFileBytes, "files")
		if err != nil {
			t.Fatalf("readUploadSpool(%s) failed: %v", name, err)
		}
		var tmpPath string
		if spool.file != nil {
			tmpPath = spool.file.Name()
		}
		defer spool.Close()

		if stored.Size != int64(size) {
			t.Fatalf("size mismatch: got %d want %d", stored.Size, size)
		}
		if spool.sha256 != expectedHash {
			t.Fatalf("hash mismatch: got %s want %s", spool.sha256, expectedHash)
		}
		if expectSpill && spool.file == nil {
			t.Fatalf("expected temp file spill for %d bytes", size)
		}
		if !expectSpill && spool.file != nil {
			t.Fatalf("did not expect temp file spill for %d bytes", size)
		}
		reader, err := spool.Reader()
		if err != nil {
			t.Fatal(err)
		}
		got, err := io.ReadAll(reader)
		if err != nil || !bytes.Equal(got, payload) {
			t.Fatalf("spooled reader content mismatch")
		}
		spool.Close()
		if tmpPath != "" {
			if _, err := os.Stat(tmpPath); !os.IsNotExist(err) {
				t.Fatalf("expected temp file %s to be deleted after Close", tmpPath)
			}
		}
	}

	runCase("small.csv", 1024, false)
	runCase("large.csv", spoolThresholdBytes+256*1024, true)
}

func TestTransformConfirmValidationAndHelpers(t *testing.T) {
	validID := uuid.NewString()
	c, err := parseTransformConfirm(object{"draftId": validID}, "")
	if err != nil || c.DraftID != strings.ToLower(validID) {
		t.Fatalf("expected valid transformConfirm, got %v %v", c, err)
	}
	if _, err := parseTransformConfirm(object{"draftId": validID}, "extra content"); err == nil {
		t.Fatalf("expected non-empty content with transformConfirm to fail")
	}
	if _, err := parseTransformConfirm(object{"draftId": "not-a-uuid"}, ""); err == nil {
		t.Fatalf("expected invalid uuid to fail")
	}
	if _, err := parseTransformConfirm(object{"draftId": validID, "extra": true}, ""); err == nil {
		t.Fatalf("expected unknown field to fail")
	}

	rawSpec := json.RawMessage(fmt.Sprintf(`{
		"spec_version":"1.0",
		"sources":[{"alias":"s","file_id":%q,"kind":"csv"}],
		"target":{"template_file_id":%q,"regions":[]}
	}`, validID, uuid.NewString()))
	sources, tplID, err := extractSpecFileIDs(rawSpec)
	if err != nil || len(sources) != 1 || tplID == "" {
		t.Fatalf("extractSpecFileIDs failed: %v", err)
	}

	if got := cleanTableOutputFilename("2026月报/汇总", "tpl.xlsx"); got != "2026月报 汇总.xlsx" {
		t.Fatalf("unexpected cleaned filename: %q", got)
	}

	md := formatAuditSuccessMarkdown("月报.xlsx", object{
		"sourceLedgers": map[string]any{
			"sales": map[string]any{"sheet": "明细", "validRows": 100, "rawRows": 102, "excludedBlankRows": 1, "excludedHiddenRows": 1},
		},
		"gates": map[string]any{
			"L2_formulas": map[string]any{"formulaCount": 20, "newErrorCount": 0, "engine": "libreoffice-calc"},
			"L3_reconciliation": map[string]any{
				"checks": []any{
					map[string]any{"kind": "sum", "name": "金额守恒", "sourceSum": "1500.30", "targetSum": "1500.30", "recalculatedTotalValue": "1500.30", "delta": "0.00"},
				},
			},
		},
	})
	if !strings.Contains(md, "1500.30") || !strings.Contains(md, "libreoffice-calc") {
		t.Fatalf("unexpected audit markdown: %s", md)
	}
}

func TestTableAnalysisErrorPreservesMappingInvalidAndPassesProviderErrors(t *testing.T) {
	for _, err := range []error{modelOutputInvalid, modelOutputIncomplete} {
		mapped := tableAnalysisError(err)
		if got := errorCodeOf(mapped); got != "TABLE_MAPPING_INVALID" {
			t.Fatalf("expected TABLE_MAPPING_INVALID for %v, got %s", err, got)
		}
	}
	if got := tableAnalysisError(upstreamTimeout); !errors.Is(got, upstreamTimeout) {
		t.Fatalf("timeout should pass through, got %v", got)
	}
}

func TestTableWorkerUDSMultipartResponseParsing(t *testing.T) {
	dir, err := os.MkdirTemp("/tmp", "tw-*")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	sock := filepath.Join(dir, "tw.sock")
	listener, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()

	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/healthz" {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"status":"ok"}`))
			return
		}
		if r.URL.Path == "/v1/execute" {
			mw := multipart.NewWriter(w)
			w.Header().Set("Content-Type", "multipart/mixed; boundary="+mw.Boundary())
			p1, _ := mw.CreateFormField("report")
			_, _ = p1.Write([]byte(`{"status":"PASS","gates":{"L2_formulas":{"newErrorCount":0}}}`))
			p2, _ := mw.CreateFormFile("workbook", "out.xlsx")
			_, _ = p2.Write([]byte("PK\x03\x04mock-xlsx-payload"))
			_ = mw.Close()
			return
		}
		http.NotFound(w, r)
	})}
	go func() { _ = srv.Serve(listener) }()
	defer srv.Close()

	t.Setenv("TABLE_WORKER_SOCKET", sock)

	client, cleanup := newTableWorkerHTTPClient()
	defer cleanup()
	resp, err := client.Get("http://table-worker/healthz")
	if err != nil || resp.StatusCode != 200 {
		t.Fatalf("UDS healthz failed: %v", err)
	}
	_ = resp.Body.Close()
}

func TestTableWorkerStopsObjectReadAtJobDeadline(t *testing.T) {
	if timeouts.Current().TableJob != time.Second || timeouts.Current().Grace != 4*time.Second {
		command := exec.CommandContext(t.Context(), os.Args[0], "-test.run=^TestTableWorkerStopsObjectReadAtJobDeadline$")
		command.Env = append(os.Environ(), "TABLE_WORKER_JOB_TIMEOUT_SECONDS=1", "FILE_IO_TIMEOUT_SECONDS=10", "SERVICE_TIMEOUT_GRACE_SECONDS=4")
		if output, err := command.CombinedOutput(); err != nil {
			t.Fatalf("short timeout fixture failed: %v\n%s", err, output)
		}
		return
	}

	dir, err := os.MkdirTemp("/tmp", "tw-deadline-*")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(dir)
	socket := filepath.Join(dir, "worker.sock")
	listener, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	worker := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
	})}
	go func() { _ = worker.Serve(listener) }()
	defer worker.Close()

	objectRead := make(chan struct{})
	objects := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		close(objectRead)
		<-r.Context().Done()
	}))
	defer objects.Close()
	t.Setenv("TABLE_WORKER_SOCKET", socket)
	t.Setenv("OBJECT_STORAGE_URL", objects.URL)
	t.Setenv("OBJECT_STORAGE_BUCKET", "fixture")
	t.Setenv("OBJECT_STORAGE_ACCESS_KEY", "fixture-access")
	t.Setenv("OBJECT_STORAGE_SECRET_KEY", "fixture-secret")
	storage, err := newObjectStorage()
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 4*time.Second)
	defer cancel()
	started := time.Now()
	resp, cleanup, err := streamTableWorkerMultipart(ctx, storage, "/v1/inspect",
		[]tableWorkerFile{{FileID: "source", Name: "source.csv", Kind: "csv", Key: "source"}}, nil)
	defer cleanup()
	if resp != nil {
		defer resp.Body.Close()
	}
	if elapsed := time.Since(started); !errors.Is(err, tableWorkerTimeout) || elapsed >= 3*time.Second {
		t.Fatalf("object read should end at the 1s job deadline with %v, got %v after %s", tableWorkerTimeout, err, elapsed)
	}
	select {
	case <-objectRead:
	default:
		t.Fatal("fixture never attempted the object read")
	}
}

func TestReadTableWorkerTimeoutCodes(t *testing.T) {
	for _, code := range []*apiError{tableWorkerTimeout, tableWorkerQueueTimeout, fileIOTimeout} {
		body := io.NopCloser(strings.NewReader(fmt.Sprintf(`{"detail":"timed out","code":%q}`, code.Code)))
		response := &http.Response{StatusCode: http.StatusGatewayTimeout, Body: body}
		if got := readTableWorkerError(response); got != code {
			t.Errorf("readTableWorkerError(%s) = %v", code.Code, got)
		}
	}
}

func TestTableTransformDraftConfirmationDB(t *testing.T) {
	db := integrationDB(t)
	ctx := context.Background()
	t.Setenv("TABLE_TRANSFORM_ENABLED", "true")
	t.Setenv("TABLE_WORKER_SOCKET", "/tmp/mock-tw.sock")

	accountID := "table-user"
	convID := uuid.NewString()
	turnID := uuid.NewString()
	userMsgID := uuid.NewString()
	asstMsgID := uuid.NewString()
	srcObjID := uuid.NewString()
	tplObjID := uuid.NewString()
	draftID := uuid.NewString()

	if _, err := db.Exec(ctx, "INSERT INTO accounts (id) VALUES ($1)", accountID); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(ctx, "INSERT INTO conversations (id, account_id, title, first_turn_key) VALUES ($1,$2,'Test','k1')", convID, accountID); err != nil {
		t.Fatal(err)
	}
	for _, item := range []struct{ id, name, mime string }{
		{srcObjID, "src.csv", "text/csv"},
		{tplObjID, "tpl.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"},
	} {
		if _, err := db.Exec(ctx, `INSERT INTO stored_objects (id,object_key,filename,content_type,size_bytes) VALUES ($1,$2,$3,$4,128)`,
			item.id, "files/"+item.id, item.name, item.mime); err != nil {
			t.Fatal(err)
		}
		if _, err := db.Exec(ctx, `INSERT INTO conversation_files (object_id,conversation_id) VALUES ($1,$2)`, item.id, convID); err != nil {
			t.Fatal(err)
		}
	}
	skillMeta := object{
		"id": skills.TableTransformID, "name": "表格模板转换", "status": "completed",
		"transformDraft": object{"draftId": draftID, "status": "pending"},
	}
	if _, err := db.Exec(ctx, `INSERT INTO conversation_turns (id,conversation_id,idempotency_key,user_message_id,assistant_message_id,model_id,request_id,status,skill)
		VALUES ($1,$2,'t1',$3,$4,'mock/chat','req-1','completed',$5)`, turnID, convID, userMsgID, asstMsgID, skillMeta); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(ctx, `INSERT INTO table_transform_drafts
		(id,conversation_id,account_id,turn_id,root_turn_id,status,output_filename,summary,source_object_ids,template_object_id,inspect_summary,mapping_spec,preview)
		VALUES ($1,$2,$3,$4,$4,'pending','out.xlsx','ok',ARRAY[$5::uuid],$6::uuid,'[]'::jsonb,'{}'::jsonb,'{}'::jsonb)`,
		draftID, convID, accountID, turnID, srcObjID, tplObjID); err != nil {
		t.Fatal(err)
	}

	// 1. Valid confirmation succeeds and populates submission fields.
	sub := turnSubmission{transformConfirm: &transformConfirm{DraftID: draftID}}
	if err := pgx.BeginFunc(ctx, db, func(tx pgx.Tx) error {
		return validateTransformConfirm(ctx, tx, convID, accountID, &sub)
	}); err != nil {
		t.Fatalf("expected valid confirmation, got %v", err)
	}
	if sub.resumeSkillID != skills.TableTransformID || !strings.Contains(sub.content, "out.xlsx") {
		t.Fatalf("unexpected submission after validate: %+v", sub)
	}

	// 2. Concurrent / duplicate confirmation is blocked once a non-failed confirm turn exists.
	failedConfirmID, failedUserID := uuid.NewString(), uuid.NewString()
	if _, err := db.Exec(ctx, `INSERT INTO conversation_turns (id,conversation_id,idempotency_key,user_message_id,assistant_message_id,model_id,request_id,status,transform_confirm)
		VALUES ($1,$2,'t2',$3,$4,'mock/chat','req-2','queued',$5)`,
		failedConfirmID, convID, failedUserID, uuid.NewString(), object{"draftId": draftID}); err != nil {
		t.Fatal(err)
	}
	err := pgx.BeginFunc(ctx, db, func(tx pgx.Tx) error {
		return validateTransformConfirm(ctx, tx, convID, accountID, &turnSubmission{transformConfirm: &transformConfirm{DraftID: draftID}})
	})
	if err != staleTransformDraft {
		t.Fatalf("expected staleTransformDraft for duplicate confirmation, got %v", err)
	}
	if _, err := db.Exec(ctx, "UPDATE conversation_turns SET status='failed' WHERE id=$1", failedConfirmID); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(ctx, "INSERT INTO conversation_messages (id,conversation_id,turn_id,role,content) VALUES ($1,$2,$3,'user',$4)",
		failedUserID, convID, failedConfirmID, sub.content); err != nil {
		t.Fatal(err)
	}
	retryBody, _ := marshalJSON(object{"modelId": "mock/chat", "content": sub.content, "retryOf": failedConfirmID})
	retry := func() turnIDs {
		t.Helper()
		r := httptest.NewRequest(http.MethodPost, "/v1/conversations/"+convID+"/turns", bytes.NewReader(retryBody))
		params := chi.NewRouteContext()
		params.URLParams.Add("id", convID)
		r = r.WithContext(context.WithValue(r.Context(), chi.RouteCtxKey, params))
		r.Header.Set("Idempotency-Key", "retry-confirm")
		r.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		// No Runtime client is configured for this service.
		service := &Service{db: db}
		if err := service.enqueueTurn(&request{Request: r, ResponseWriter: w, id: uuid.NewString(), account: account{ID: accountID}}); err != nil {
			t.Fatal(err)
		}
		var ids turnIDs
		if err := json.Unmarshal(w.Body.Bytes(), &ids); err != nil || w.Code != 202 {
			t.Fatalf("retry rejected: HTTP %d, %s, %v", w.Code, w.Body.String(), err)
		}
		return ids
	}
	retried := retry()
	if replay := retry(); replay != retried {
		t.Fatalf("retry replay returned %+v, expected %+v", replay, retried)
	}
	var retriedConfirm *transformConfirm
	if err := db.QueryRow(ctx, "SELECT transform_confirm FROM conversation_turns WHERE id=$1", retried.TurnID).Scan(&retriedConfirm); err != nil ||
		!sameTransformConfirm(retriedConfirm, sub.transformConfirm) {
		t.Fatalf("retry dropped confirmed mapping: %+v, %v", retriedConfirm, err)
	}

	t.Run("expiry while waiting to publish retains pending draft", func(t *testing.T) {
		fixtureCtx, stop := context.WithTimeout(t.Context(), 10*time.Second)
		defer stop()
		fileID := uuid.NewString()
		if _, err := db.Exec(fixtureCtx, `INSERT INTO stored_objects (id,object_key,filename,content_type,size_bytes,cleanup_after)
			VALUES ($1,$2,'out.xlsx',$3,128,clock_timestamp()+interval '1 minute')`,
			fileID, "files/"+fileID, exportTypes["xlsx"].mime); err != nil {
			t.Fatal(err)
		}
		if _, err := db.Exec(fixtureCtx, `UPDATE conversation_turns SET status='generating',lease_expires_at=clock_timestamp()+interval '1 minute'
			WHERE id=$1`, retried.TurnID); err != nil {
			t.Fatal(err)
		}
		tx, err := db.Begin(fixtureCtx)
		if err != nil {
			t.Fatal(err)
		}
		defer tx.Rollback(context.Background())
		if err := lockContextEvidence(fixtureCtx, tx, convID); err != nil {
			t.Fatal(err)
		}
		var holderPID int
		if err := tx.QueryRow(fixtureCtx, "SELECT pg_backend_pid()").Scan(&holderPID); err != nil {
			t.Fatal(err)
		}
		ready := &turn{
			turnIDs: retried, accountID: accountID, conversationID: convID,
			transformConfirm: sub.transformConfirm,
			stagedTransform: &stagedTransformArtifact{
				File: storedFile{ID: fileID}, DraftID: draftID, AuditReport: object{"status": "PASS"},
			},
		}
		turnCtx, expire := context.WithCancelCause(fixtureCtx)
		defer expire(nil)
		done := make(chan error, 1)
		go func() { done <- finishGeneratedTurn(turnCtx, fixtureCtx, db, ready, nil) }()
		for {
			var blocked bool
			err := db.QueryRow(fixtureCtx, `SELECT EXISTS (SELECT 1 FROM pg_stat_activity
				WHERE $1=ANY(pg_blocking_pids(pid)))`, holderPID).Scan(&blocked)
			if err != nil {
				t.Fatal(err)
			}
			if blocked {
				break
			}
			select {
			case err := <-done:
				t.Fatalf("finalization returned before waiting for the lock: %v", err)
			case <-time.After(10 * time.Millisecond):
			}
		}
		expire(turnTimeout)
		if err := tx.Rollback(fixtureCtx); err != nil {
			t.Fatal(err)
		}
		select {
		case err := <-done:
			if err != nil {
				t.Fatal(err)
			}
		case <-fixtureCtx.Done():
			t.Fatal(fixtureCtx.Err())
		}
		var status, code, draftStatus string
		var staged, published bool
		if err := db.QueryRow(fixtureCtx, `SELECT t.status,t.failure_code,d.status,
			o.cleanup_after IS NOT NULL, EXISTS(SELECT 1 FROM conversation_files WHERE object_id=o.id)
			FROM conversation_turns t, table_transform_drafts d, stored_objects o
			WHERE t.id=$1 AND d.id=$2 AND o.id=$3`, retried.TurnID, draftID, fileID).
			Scan(&status, &code, &draftStatus, &staged, &published); err != nil {
			t.Fatal(err)
		}
		if status != "failed" || code != turnTimeout.Code || draftStatus != "pending" || !staged || published {
			t.Fatalf("turn=%s/%s, draft=%s, staged=%t, published=%t", status, code, draftStatus, staged, published)
		}
	})

	// 3. Projection SQL dynamically reflects updated status ('executed') on conversationDetail.
	if _, err := db.Exec(ctx, `UPDATE table_transform_drafts SET status='executed' WHERE id=$1`, draftID); err != nil {
		t.Fatal(err)
	}
	var projectedStatus string
	if err := db.QueryRow(ctx, `SELECT (jsonb_set(t.skill, '{transformDraft,status}',
		COALESCE((SELECT to_jsonb(d.status) FROM table_transform_drafts d WHERE d.id=(t.skill->'transformDraft'->>'draftId')::uuid), t.skill->'transformDraft'->'status')))->'transformDraft'->>'status'
		FROM conversation_turns t WHERE t.id=$1`, turnID).Scan(&projectedStatus); err != nil {
		t.Fatal(err)
	}
	if projectedStatus != "executed" {
		t.Fatalf("expected live projected status 'executed', got %q", projectedStatus)
	}

	// 4. Missing source attachment blocks confirmation of a pending draft.
	draft2 := uuid.NewString()
	turn2 := uuid.NewString()
	if _, err := db.Exec(ctx, `INSERT INTO conversation_turns (id,conversation_id,idempotency_key,user_message_id,assistant_message_id,model_id,request_id,status)
		VALUES ($1,$2,'t3',$3,$4,'mock/chat','req-3','completed')`, turn2, convID, uuid.NewString(), uuid.NewString()); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(ctx, `INSERT INTO table_transform_drafts
		(id,conversation_id,account_id,turn_id,root_turn_id,status,output_filename,summary,source_object_ids,template_object_id,inspect_summary,mapping_spec,preview)
		VALUES ($1,$2,$3,$4,$4,'pending','out2.xlsx','ok',ARRAY[$5::uuid],$6::uuid,'[]'::jsonb,'{}'::jsonb,'{}'::jsonb)`,
		draft2, convID, accountID, turn2, srcObjID, tplObjID); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(ctx, `DELETE FROM conversation_files WHERE conversation_id=$1 AND object_id=$2`, convID, srcObjID); err != nil {
		t.Fatal(err)
	}
	err = pgx.BeginFunc(ctx, db, func(tx pgx.Tx) error {
		return validateTransformConfirm(ctx, tx, convID, accountID, &turnSubmission{transformConfirm: &transformConfirm{DraftID: draft2}})
	})
	if err != transformSourceMissing {
		t.Fatalf("expected transformSourceMissing when source deleted, got %v", err)
	}

	// The draft retains the template ID for audit without blocking object cleanup.
	if _, err := db.Exec(ctx, "DELETE FROM conversation_files WHERE object_id=$1", tplObjID); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(ctx, "DELETE FROM stored_objects WHERE id=$1", tplObjID); err != nil {
		t.Fatalf("template object cleanup was blocked by the draft: %v", err)
	}
	var historicalTemplate string
	if err := db.QueryRow(ctx, "SELECT template_object_id::text FROM table_transform_drafts WHERE id=$1", draft2).Scan(&historicalTemplate); err != nil || historicalTemplate != tplObjID {
		t.Fatalf("expected template ID in audit history, got %q: %v", historicalTemplate, err)
	}
}
