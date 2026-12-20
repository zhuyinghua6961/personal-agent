package backend

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"personal-agent/backend-go/internal/timeouts"
)

const maxOCRImage = 3 << 20

type turnAttachment struct {
	id, key, name, mime, status, code string
	pages                             int
}

func turnAttachmentIDs(files []turnAttachment) []string {
	ids := make([]string, 0, len(files))
	for _, file := range files {
		ids = append(ids, file.id)
	}
	return ids
}

func turnAttachments(ctx context.Context, db database, t *turn) ([]turnAttachment, error) {
	return conversationAttachments(ctx, db, t.conversationID, t.TurnID, nil)
}

func conversationAttachments(ctx context.Context, db database, conversation, turnID string, previousIDs []string) ([]turnAttachment, error) {
	return queryRows(ctx, db, `SELECT f.object_id,o.object_key,o.filename,o.content_type,COALESCE(d.status,''),
        COALESCE(d.error_code,''),COALESCE(d.page_count,0)
        FROM conversation_files f JOIN stored_objects o ON o.id=f.object_id
        LEFT JOIN attachment_documents d ON d.attachment_id=f.object_id
        WHERE f.conversation_id=$1 AND (f.object_id=ANY(SELECT unnest(attachment_ids) FROM conversation_turns WHERE id=$2) OR f.object_id=ANY($3::text[]::uuid[])) AND NOT f.generated
        ORDER BY f.created_at,f.object_id`,
		func(row rowScanner) (turnAttachment, error) {
			var file turnAttachment
			err := row.Scan(&file.id, &file.key, &file.name, &file.mime, &file.status, &file.code, &file.pages)
			return file, err
		}, conversation, turnID, previousIDs)
}

func (e turnExecution) recognizeAttachments(ctx context.Context, storage *objectStorage, files []turnAttachment, pages []int) error {
	if storage == nil {
		return nil
	}
	for _, file := range files {
		if ctx.Err() != nil {
			break
		}
		isPDF := documentKind(file.name, file.mime) == "pdf"
		if isPDF && (file.status == "ready" || file.code == string(parseNoPDFText)) {
			if err := e.recognizePDF(ctx, storage, file, pages); err != nil {
				return ocrStageError(err)
			}
		} else if rasterImage(file.mime) && file.status != "ready" {
			body, _, _, err := storage.openFile(ctx, file.key)
			if err != nil {
				if ctx.Err() != nil {
					return nil
				}
				if err := e.ocrFailure(ctx, file, 0, "OCR_SOURCE_UNAVAILABLE"); err != nil {
					return err
				}
				continue
			}
			image, err := io.ReadAll(io.LimitReader(body, maxOCRImage+1))
			body.Close()
			if err != nil {
				if ctx.Err() != nil {
					return nil
				}
				if err := e.ocrFailure(ctx, file, 0, "OCR_SOURCE_UNAVAILABLE"); err != nil {
					return err
				}
				continue
			}
			if err := e.recognizePage(ctx, file, 0, image); err != nil {
				return ocrStageError(err)
			}
		}
	}
	return nil
}

var stopOCRStage = errors.New("stop OCR stage")

func ocrStageError(err error) error {
	if errors.Is(err, stopOCRStage) {
		return nil
	}
	return err
}

func (e turnExecution) recognizePDF(ctx context.Context, storage *objectStorage, file turnAttachment, pages []int) error {
	var missing []int
	if file.pages > 0 {
		err := e.db.QueryRow(ctx, `SELECT ARRAY(SELECT page FROM generate_series(1,$2::integer) page
          WHERE (COALESCE(cardinality($3::int[]),0)=0 OR page.page=ANY($3))
		  AND NOT EXISTS(SELECT 1 FROM attachment_document_segments s WHERE s.attachment_id=$1 AND s.page=page.page)
          AND NOT EXISTS(SELECT 1 FROM attachment_ocr_pages o WHERE o.attachment_id=$1 AND o.page=page.page)
          ORDER BY page)`, file.id, file.pages, pages).Scan(&missing)
		if err != nil || len(missing) == 0 {
			return err
		}
	}
	body, _, _, err := storage.openFile(ctx, file.key)
	if err != nil {
		return e.ocrFailure(ctx, file, 0, "OCR_SOURCE_UNAVAILABLE")
	}
	defer body.Close()
	pdf, err := os.CreateTemp("", "agent-ocr-*.pdf")
	if err != nil {
		return e.ocrFailure(ctx, file, 0, "OCR_SOURCE_UNAVAILABLE")
	}
	defer os.Remove(pdf.Name())
	n, copyErr := io.Copy(pdf, io.LimitReader(body, maxFileBytes+1))
	closeErr := pdf.Close()
	if copyErr != nil || closeErr != nil || n > maxFileBytes {
		return e.ocrFailure(ctx, file, 0, "OCR_SOURCE_UNAVAILABLE")
	}
	if file.pages == 0 {
		info, err := runPDFTool(ctx, 1<<20, "pdfinfo", pdf.Name())
		if err != nil {
			return e.ocrFailure(ctx, file, 0, "OCR_PDF_UNAVAILABLE")
		}
		match := pdfPages.FindStringSubmatch(info)
		if match == nil {
			return e.ocrFailure(ctx, file, 0, "OCR_PDF_UNAVAILABLE")
		}
		file.pages, _ = strconv.Atoi(match[1])
		if file.pages < 1 || file.pages > maxDocumentPages {
			return e.ocrFailure(ctx, file, 0, "OCR_PDF_UNAVAILABLE")
		}
		for page := 1; page <= file.pages; page++ {
			if len(pages) == 0 || slices.Contains(pages, page) {
				missing = append(missing, page)
			}
		}
	}
	for _, page := range missing {
		if ctx.Err() != nil {
			break
		}
		number := strconv.Itoa(page)
		data, err := runPDFTool(ctx, maxOCRImage, "pdftoppm", "-f", number, "-l", number, "-scale-to", "1800", "-singlefile", "-jpeg", pdf.Name())
		if err != nil {
			if ctx.Err() != nil {
				break
			}
			if err := e.ocrFailure(ctx, file, page, "OCR_PDF_RENDER_FAILED"); err != nil {
				return err
			}
			continue
		}
		if err := e.recognizePage(ctx, file, page, []byte(data)); err != nil {
			return err
		}
	}
	return nil
}

func ocrStep(file turnAttachment, page int) (string, string) {
	key, summary := "ocr:"+file.id+":"+strconv.Itoa(page), "图片"
	if page > 0 {
		summary = fmt.Sprintf("PDF 第 %d 页", page)
	}
	if page == 0 && documentKind(file.name, file.mime) == "pdf" {
		summary = "PDF"
	}
	return key, summary
}

func (e turnExecution) ocrFailure(ctx context.Context, file turnAttachment, page int, code string) error {
	if ctx.Err() != nil {
		return nil
	}
	key, summary := ocrStep(file, page)
	return recordStep(ctx, e.db, e.turn, executionStep{key: key, kind: "ocr", provider: builtinProvider}, "failed", summary, code)
}

func (e turnExecution) recognizePage(ctx context.Context, file turnAttachment, page int, data []byte) error {
	if len(data) == 0 || len(data) > maxOCRImage {
		return e.ocrFailure(ctx, file, page, "OCR_IMAGE_LIMIT")
	}
	mime := http.DetectContentType(data)
	if !oneOf(mime, "image/png", "image/jpeg", "image/webp", "image/gif") {
		return e.ocrFailure(ctx, file, page, "OCR_IMAGE_UNSUPPORTED")
	}
	key, summary := ocrStep(file, page)
	step := executionStep{key: key, kind: "ocr", provider: builtinProvider}
	configured, err := builtinCredentialStatus(ctx, e.db)
	if err != nil {
		return err
	}
	if !configured {
		if err := e.ocrFailure(ctx, file, page, "BUILTIN_KEY_REQUIRED"); err != nil {
			return err
		}
		return stopOCRStage
	}
	if err := recordStep(ctx, e.db, e.turn, step, "running", summary, ""); err != nil {
		return err
	}
	image := builtinImage{data, mime}
	result := e.client.builtinTool(ctx, e.turn.requestID, ocr, image)
	// Explicit service unavailability is retryable. A disconnected or timed-out
	// recognition may still be running upstream and is never retried automatically.
	if result.ErrorCode == "BUILTIN_UNAVAILABLE" && waitBuiltinRetry(ctx, timeouts.Current().Control) {
		if err := recordStep(ctx, e.db, e.turn, step, "failed", summary, result.ErrorCode); err != nil {
			return err
		}
		step.key = key + ":retry"
		summary += " · 重试 " + key
		if err := recordStep(ctx, e.db, e.turn, step, "running", summary, "", object{"retryOf": key}); err != nil {
			return err
		}
		result = e.client.builtinTool(ctx, e.turn.requestID, ocr, image)
	}
	writeCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), timeouts.Current().Control)
	defer cancel()
	if errors.Is(ctx.Err(), context.DeadlineExceeded) {
		result.ErrorCode = "BUILTIN_TIMEOUT"
	}
	if errors.Is(ctx.Err(), context.Canceled) {
		return ctx.Err()
	}
	if result.ErrorCode == "" {
		if len(result.Pages) != 1 || result.Pages[0].Index != 0 {
			result.ErrorCode = "BUILTIN_INVALID_RESPONSE"
		} else {
			recognized := result.Pages[0]
			text := strings.TrimSpace(strings.ReplaceAll(recognized.Text, "\r\n", "\n"))
			if !utf8.ValidString(text) || strings.ContainsRune(text, 0) || len(text) > 64<<10 {
				result.ErrorCode = "BUILTIN_INVALID_RESPONSE"
			} else {
				if text != "" {
					if err := e.saveOCRPage(writeCtx, file, page, text); err != nil {
						return err
					}
				}
				if recognized.FinishReason == "length" {
					result.ErrorCode = "OCR_OUTPUT_TRUNCATED"
				}
			}
		}
	}
	status := "completed"
	if result.ErrorCode != "" {
		status = "failed"
	}
	var activity object
	if step.key != key {
		activity = object{"retryOf": key}
	}
	if err := recordStep(writeCtx, e.db, e.turn, step, status, summary, result.ErrorCode, activity); err != nil {
		return err
	}
	if oneOf(result.ErrorCode, "BUILTIN_KEY_REQUIRED", "BUILTIN_CREDENTIAL_UNAVAILABLE", "BUILTIN_AUTH_FAILED",
		"BUILTIN_INSUFFICIENT_BALANCE", "BUILTIN_RATE_LIMITED", "BUILTIN_UNAVAILABLE") {
		return stopOCRStage
	}
	return nil
}

func (e turnExecution) saveOCRPage(ctx context.Context, file turnAttachment, page int, text string) error {
	var parsed parsedDocument
	var err error
	if page == 0 {
		parsed, err = parseDocument(ctx, "txt", bytes.NewBufferString(text))
	} else {
		err = parsed.appendSegments(text, &page, 0)
		for i := range parsed.segments {
			parsed.segments[i].SourceID = fmt.Sprintf("p%d-%d", page, i+1)
		}
	}
	if err != nil || len(parsed.segments) == 0 {
		return err
	}
	_, err = transaction(ctx, e.db, pgx.TxOptions{}, func(tx pgx.Tx) (struct{}, error) {
		var zero struct{}
		active, err := lockGenerating(ctx, tx, e.turn)
		if err != nil || !active {
			return zero, err
		}
		var one int
		err = tx.QueryRow(ctx, `SELECT 1 FROM conversation_files f JOIN conversation_turns t ON t.conversation_id=f.conversation_id
            WHERE f.object_id=$1 AND t.id=$2 AND NOT f.generated
              AND (f.object_id=ANY(t.attachment_ids) OR f.object_id=ANY($3::text[]::uuid[]) OR EXISTS (
                SELECT 1 FROM conversation_turns prior
                WHERE prior.conversation_id=t.conversation_id AND prior.id::text=t.clarification_reply->>'turnId'
                  AND prior.status='completed' AND prior.clarification->'attachmentIds' ? f.object_id::text
              )) FOR UPDATE OF f`, file.id, e.turn.TurnID, e.turn.recalledAttachments).Scan(&one)
		if errors.Is(err, pgx.ErrNoRows) {
			return zero, nil
		}
		if err != nil {
			return zero, err
		}
		tag, err := tx.Exec(ctx, `INSERT INTO attachment_ocr_pages(attachment_id,page,content)
            VALUES($1,$2,$3) ON CONFLICT DO NOTHING`, file.id, page, text)
		if err != nil || tag.RowsAffected() == 0 {
			return zero, err
		}
		var pages *int
		if file.pages > 0 {
			pages = &file.pages
		}
		var count int
		err = tx.QueryRow(ctx, `INSERT INTO attachment_documents AS d(attachment_id,status,page_count,segment_count)
            VALUES($1,'ready',$2,$3) ON CONFLICT (attachment_id) DO UPDATE SET status='ready',
                page_count=COALESCE(d.page_count,EXCLUDED.page_count),segment_count=COALESCE(d.segment_count,0)+EXCLUDED.segment_count,
                error_code=NULL,lease_token=NULL,lease_until=NULL
            WHERE d.status='ready' OR (d.status='failed' AND d.error_code='PDF_NO_TEXT')
            RETURNING segment_count`, file.id, pages, len(parsed.segments)).Scan(&count)
		if err != nil {
			return zero, err
		}
		_, err = tx.CopyFrom(ctx, pgx.Identifier{"attachment_document_segments"},
			[]string{"attachment_id", "ordinal", "source_id", "page", "line_start", "line_end", "content"},
			pgx.CopyFromSlice(len(parsed.segments), func(i int) ([]any, error) {
				s := parsed.segments[i]
				return []any{file.id, count - len(parsed.segments) + i + 1, s.SourceID, s.Page, s.LineStart, s.LineEnd, s.Text}, nil
			}))
		return zero, err
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	return err
}
