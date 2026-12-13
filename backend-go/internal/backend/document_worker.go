package backend

import (
	"context"
	"errors"
	"log"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"personal-agent/backend-go/internal/timeouts"
)

type documentJob struct {
	id, token, name, contentType, key string
	size                              int64
}

func (s *Service) MaintainAttachmentDocuments(ctx context.Context) {
	if s.storage == nil {
		return
	}
	ticker := time.NewTicker(2 * time.Second)
	defer ticker.Stop()
	for ctx.Err() == nil {
		worked, err := s.processAttachmentDocument(ctx)
		if err != nil && ctx.Err() == nil {
			log.Printf("attachment document worker: %T", err)
		}
		if worked && err == nil {
			continue
		}
		select {
		case <-ctx.Done():
		case <-ticker.C:
		}
	}
}

func (s *Service) claimAttachmentDocument(ctx context.Context) (documentJob, error) {
	ctx, cancel := context.WithTimeout(ctx, timeouts.Current().Control)
	defer cancel()
	_, err := s.db.Exec(ctx, `UPDATE attachment_documents
		SET status='failed',error_code=$1,lease_token=NULL,lease_until=NULL
		WHERE status='parsing' AND lease_until<=clock_timestamp()`, string(parseTimeout))
	if err != nil {
		return documentJob{}, err
	}
	job := documentJob{token: uuid.NewString()}
	err = s.db.QueryRow(ctx, `WITH next_job AS (
		SELECT attachment_id FROM attachment_documents WHERE status='queued'
		ORDER BY enqueued_at,attachment_id LIMIT 1 FOR UPDATE SKIP LOCKED
	)
	UPDATE attachment_documents d SET status='parsing',lease_token=$1,
		lease_until=clock_timestamp()+($2::double precision*interval '1 millisecond')
	FROM next_job n JOIN stored_objects o ON o.id=n.attachment_id
	WHERE d.attachment_id=n.attachment_id
	RETURNING d.attachment_id,o.filename,o.content_type,o.object_key,o.size_bytes`, job.token, (timeouts.Current().Standard+timeouts.Current().Control).Milliseconds()).
		Scan(&job.id, &job.name, &job.contentType, &job.key, &job.size)
	return job, err
}

func (s *Service) processAttachmentDocument(ctx context.Context) (bool, error) {
	job, err := s.claimAttachmentDocument(ctx)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	parseCtx, cancel := context.WithTimeout(ctx, timeouts.Current().Standard)
	defer cancel()
	result, failure := s.parseAttachmentDocument(parseCtx, job)
	if parseCtx.Err() != nil {
		failure = parseTimeout
	}
	return true, s.finishAttachmentDocument(context.WithoutCancel(ctx), job, result, failure)
}

func (s *Service) parseAttachmentDocument(ctx context.Context, job documentJob) (parsedDocument, error) {
	if !shouldParseDocumentSegments(job.name, job.contentType, job.size) {
		return parsedDocument{}, parseTooLarge
	}
	kind := documentKind(job.name, job.contentType)
	if kind == "" {
		return parsedDocument{}, parseFailed
	}
	body, info, _, err := s.storage.openFile(ctx, job.key)
	if err != nil {
		return parsedDocument{}, parseStorage
	}
	defer body.Close()
	if info.Size != job.size {
		return parsedDocument{}, parseStorage
	}
	return parseDocument(ctx, kind, body)
}

func (s *Service) finishAttachmentDocument(ctx context.Context, job documentJob, result parsedDocument, failure error) error {
	ctx, cancel := context.WithTimeout(ctx, timeouts.Current().Control)
	defer cancel()
	_, err := transaction(ctx, s.db, pgx.TxOptions{}, func(tx pgx.Tx) (struct{}, error) {
		var zero struct{}
		status := "ready"
		count := len(result.segments)
		segmentCount := &count
		var code *string
		if failure != nil {
			status, result.pageCount, segmentCount = "failed", nil, nil
			reason := parseFailed
			errors.As(failure, &reason)
			value := string(reason)
			code = &value
		}
		// Only the current lease holder can publish, and deleting the file cascades to this row.
		tag, err := tx.Exec(ctx, `UPDATE attachment_documents
			SET status=$3,error_code=$4,page_count=$5,segment_count=$6,lease_token=NULL,lease_until=NULL
			WHERE attachment_id=$1 AND lease_token=$2 AND lease_until>clock_timestamp()`,
			job.id, job.token, status, code, result.pageCount, segmentCount)
		if err != nil || tag.RowsAffected() == 0 || failure != nil {
			return zero, err
		}
		_, err = tx.CopyFrom(ctx, pgx.Identifier{"attachment_document_segments"},
			[]string{"attachment_id", "ordinal", "source_id", "page", "line_start", "line_end", "content", "location"},
			pgx.CopyFromSlice(len(result.segments), func(i int) ([]any, error) {
				item := result.segments[i]
				return []any{job.id, item.Ordinal, item.SourceID, item.Page, item.LineStart, item.LineEnd, item.Text, item.Location}, nil
			}))
		return zero, err
	})
	return err
}
