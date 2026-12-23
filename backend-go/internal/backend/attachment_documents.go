package backend

import (
	"context"
	"errors"
	"net/http"
	"regexp"
	"strconv"

	"github.com/jackc/pgx/v5"
)

type attachmentDocument struct {
	Kind         string `json:"kind"`
	Status       string `json:"status"`
	ErrorCode    string `json:"errorCode,omitempty"`
	ErrorMessage string `json:"errorMessage,omitempty"`
	PageCount    *int   `json:"pageCount,omitempty"`
	SegmentCount *int   `json:"segmentCount,omitempty"`
}

const attachmentDocumentColumns = "d.status,d.error_code,d.page_count,d.segment_count"

var documentErrorMessages = map[documentError]string{
	parseInvalidOffice: "Office 文件已损坏或格式无效。",
	parseInvalidCSV:    "CSV 格式无效，请使用 UTF-8 和逗号分隔。",
	parseInvalidPDF:    "PDF 已损坏或格式无效。",
	parseEncrypted:     "PDF 已加密，请上传解密后的文件。",
	parseNoPDFText:     "PDF 没有可提取的文本层，可能是扫描件。",
	parseInvalidText:   "文件不是有效的 UTF-8 文本。",
	parseEmptyText:     "文件没有可读取的文本。",
	parseTooLarge:      "文档超过解析限制。",
	parseTimeout:       "文档解析超时，请重试。",
	parseStorage:       "暂时无法读取原始附件，请重试。",
	parseUnavailable:   "PDF 解析服务暂时不可用，请重试。",
	parseFailed:        "文档解析失败，请重试。",
}

func populateAttachmentDocument(file *storedFile, doc attachmentDocument, status, code *string) {
	doc.Kind = documentKind(file.Name, file.ContentType)
	if doc.Kind == "" && status != nil && rasterImage(file.ContentType) {
		doc.Kind = "image"
	}
	if doc.Kind == "" {
		return
	}
	doc.Status = "unparsed"
	if status != nil {
		doc.Status = *status
	}
	if code != nil {
		doc.ErrorCode, doc.ErrorMessage = *code, documentErrorMessages[documentError(*code)]
	}
	file.Document = &doc
}

func scanAttachmentFile(row rowScanner) (storedFile, error) {
	var file storedFile
	var doc attachmentDocument
	var status, code *string
	if err := row.Scan(&file.ID, &file.Name, &file.ContentType, &file.Size, &file.key,
		&status, &code, &doc.PageCount, &doc.SegmentCount, &file.MessageID, &file.Generated, &file.SourceKind, &file.SourceMeta, &file.AgentSource); err != nil {
		return file, err
	}
	populateAttachmentDocument(&file, doc, status, code)
	return file, nil
}

var (
	documentUnsupported   = problem(415, "DOCUMENT_UNSUPPORTED", "此文件格式不支持文档解析。")
	documentNotReady      = problem(409, "DOCUMENT_NOT_READY", "文档尚未解析完成。")
	documentSourceMissing = problem(404, "DOCUMENT_SOURCE_NOT_FOUND", "文档来源不存在。")
	documentSourcePattern = regexp.MustCompile(`^[pl][1-9][0-9]{0,7}-[1-9][0-9]{0,7}$`)
)

func documentFile(r *request, db database, lock bool) (storedFile, error) {
	id, fileID := r.param("id"), r.param("fileID")
	if !uuidPattern.MatchString(id) || !uuidPattern.MatchString(fileID) {
		return storedFile{}, fileMissing
	}
	sql := `SELECT ` + storedFileColumns + "," + attachmentDocumentColumns + `,f.message_id,f.generated,f.source_kind,f.source_meta,` + agentFileOriginSQL + `
		FROM conversation_files f JOIN stored_objects o ON o.id=f.object_id
		JOIN conversations c ON c.id=f.conversation_id
		LEFT JOIN attachment_documents d ON d.attachment_id=f.object_id
		WHERE c.account_id=$1 AND c.id=$2 AND f.object_id=$3`
	if lock {
		sql += " FOR KEY SHARE OF f"
	}
	file, err := scanAttachmentFile(db.QueryRow(r.Context(), sql, r.account.ID, id, fileID))
	if errors.Is(err, pgx.ErrNoRows) {
		return file, fileMissing
	}
	if err == nil && file.Document == nil {
		return file, documentUnsupported
	}
	return file, err
}

func enqueueAttachmentDocument(ctx context.Context, db database, id string) error {
	_, err := db.Exec(ctx, `INSERT INTO attachment_documents (attachment_id,status) VALUES ($1,'queued')
		ON CONFLICT (attachment_id) DO UPDATE SET status='queued',enqueued_at=clock_timestamp(),error_code=NULL
		WHERE attachment_documents.status='failed'`, id)
	return err
}

func (s *Service) requestAttachmentDocument(r *request) error {
	ctx := r.Context()
	doc, err := transaction(ctx, s.db, pgx.TxOptions{}, func(tx pgx.Tx) (*attachmentDocument, error) {
		file, err := documentFile(r, tx, true)
		if err != nil {
			return nil, err
		}
		if s.storage == nil {
			return nil, storageUnavailable
		}
		if err := enqueueAttachmentDocument(ctx, tx, file.ID); err != nil {
			return nil, err
		}
		file, err = documentFile(r, tx, false)
		return file.Document, err
	})
	if err != nil {
		return err
	}
	status := http.StatusAccepted
	if doc.Status == "ready" {
		status = http.StatusOK
	}
	return r.json(status, doc)
}

func (s *Service) getAttachmentDocument(r *request) error {
	file, err := documentFile(r, s.db, false)
	if err != nil {
		return err
	}
	return r.json(http.StatusOK, file.Document)
}

func scanDocumentSegment(row rowScanner) (documentSegment, error) {
	var segment documentSegment
	err := row.Scan(&segment.Ordinal, &segment.SourceID, &segment.Page, &segment.LineStart, &segment.LineEnd, &segment.Text, &segment.Location)
	return segment, err
}

const documentSegmentColumns = "ordinal,source_id,page,line_start,line_end,content,location"

func getDocumentPosition(r *request, key string, fallback, min, max int) (int, error) {
	values, present := r.URL.Query()[key]
	if !present {
		return fallback, nil
	}
	if len(values) == 1 {
		value, err := strconv.Atoi(values[0])
		if err == nil && value >= min && value <= max {
			return value, nil
		}
	}
	return 0, invalid("文档分页参数无效。")
}

func (s *Service) getAttachmentSegments(r *request) error {
	ctx := r.Context()
	result, err := transaction(ctx, s.db, snapshot, func(tx pgx.Tx) (object, error) {
		file, err := documentFile(r, tx, false)
		if err != nil {
			return nil, err
		}
		doc := file.Document
		if doc.Status != "ready" {
			return nil, documentNotReady
		}
		sourceID := r.param("sourceID")
		if sourceID != "" {
			if !documentSourcePattern.MatchString(sourceID) {
				return nil, documentSourceMissing
			}
			segment, err := scanDocumentSegment(tx.QueryRow(ctx, `SELECT `+documentSegmentColumns+`
				FROM attachment_document_segments WHERE attachment_id=$1 AND source_id=$2`, file.ID, sourceID))
			if errors.Is(err, pgx.ErrNoRows) {
				return nil, documentSourceMissing
			}
			return object{"segment": segment}, err
		}
		after, err := getDocumentPosition(r, "after", 0, 0, maxDocumentSegments)
		if err != nil {
			return nil, err
		}
		limit, err := getDocumentPosition(r, "limit", 20, 1, 100)
		if err != nil {
			return nil, err
		}
		page, err := getDocumentPosition(r, "page", 0, 1, maxDocumentPages)
		if err != nil {
			return nil, err
		}
		if page > 0 && (doc.PageCount == nil || page > *doc.PageCount) {
			return nil, documentSourceMissing
		}
		segments, err := queryRows(ctx, tx, `SELECT `+documentSegmentColumns+`
			FROM attachment_document_segments WHERE attachment_id=$1 AND ordinal>$2
			AND ($3=0 OR page=$3) ORDER BY ordinal LIMIT $4`, scanDocumentSegment, file.ID, after, page, limit+1)
		if err != nil {
			return nil, err
		}
		var nextAfter *int
		if len(segments) > limit {
			segments = segments[:limit]
			nextAfter = &segments[limit-1].Ordinal
		}
		return object{"segments": segments, "nextAfter": nextAfter}, nil
	})
	if err != nil {
		return err
	}
	return r.json(http.StatusOK, result)
}
