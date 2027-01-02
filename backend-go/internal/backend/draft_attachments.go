package backend

import (
	"context"
	"errors"
	"net/http"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

func (s *Service) stageAttachment(r *request) error {
	ctx, accountID := r.Context(), r.account.ID
	uploadID := r.Request.Header.Get("Idempotency-Key")
	if !uuidPattern.MatchString(uploadID) {
		return invalid("附件上传标识无效。")
	}
	file, spool, err := readUploadSpool(r, maxFileBytes, "files")
	if err != nil {
		return err
	}
	defer spool.Close()
	hash := spool.sha256
	lookup := func() (storedFile, error) {
		var saved storedFile
		var checksum string
		err := s.db.QueryRow(ctx, `SELECT `+storedFileColumns+`,d.checksum FROM draft_attachments d
			JOIN stored_objects o ON o.id=d.object_id WHERE d.account_id=$1 AND d.upload_id=$2
			AND (o.cleanup_after IS NULL OR o.cleanup_after>clock_timestamp())`, accountID, uploadID).
			Scan(&saved.ID, &saved.Name, &saved.ContentType, &saved.Size, &saved.key, &checksum)
		if err == nil && (saved.Name != file.Name || checksum != hash) {
			return saved, problem(409, "IDEMPOTENCY_CONFLICT", "上传标识已用于其他文件。")
		}
		return saved, err
	}
	if saved, err := lookup(); !errors.Is(err, pgx.ErrNoRows) {
		if err != nil {
			return err
		}
		return r.json(http.StatusCreated, saved)
	}
	err = s.saveSpooledObjectWithExpiry(ctx, file, spool, "24 hours", func(ctx context.Context, tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `INSERT INTO draft_attachments(object_id,account_id,upload_id,checksum)
			VALUES($1,$2,$3,$4)`, file.ID, accountID, uploadID, hash)
		return err
	})
	var conflict *pgconn.PgError
	if errors.As(err, &conflict) && conflict.Code == "23505" {
		file, err = lookup()
		if errors.Is(err, pgx.ErrNoRows) {
			return problem(409, "ATTACHMENT_EXPIRED", "附件已过期，请重新选择文件。")
		}
	}
	if err != nil {
		return err
	}
	return r.json(http.StatusCreated, file)
}

func (s *Service) discardAttachment(r *request) error {
	uploadID := r.param("uploadID")
	if !uuidPattern.MatchString(uploadID) {
		return fileMissing
	}
	_, err := s.db.Exec(r.Context(), `UPDATE stored_objects o SET cleanup_after=clock_timestamp()
		FROM draft_attachments d WHERE o.id=d.object_id AND d.account_id=$1 AND d.upload_id=$2
		AND o.cleanup_after IS NOT NULL`, r.account.ID, uploadID)
	if err != nil {
		return err
	}
	r.WriteHeader(http.StatusNoContent)
	return nil
}

func linkDraftAttachments(ctx context.Context, tx pgx.Tx, accountID, conversationID, messageID string, ids []string, imagesOnly bool) error {
	if err := admitConversationUploads(ctx, tx, accountID, conversationID, len(ids)); err != nil {
		return err
	}
	ordered := slices.Clone(ids)
	slices.Sort(ordered)
	for _, id := range ordered {
		var name, mime string
		var size int64
		err := tx.QueryRow(ctx, `SELECT o.filename,o.content_type,o.size_bytes FROM stored_objects o
			JOIN draft_attachments d ON d.object_id=o.id WHERE o.id=$1 AND d.account_id=$2
			AND o.cleanup_after>clock_timestamp() FOR UPDATE OF o`, id, accountID).Scan(&name, &mime, &size)
		if errors.Is(err, pgx.ErrNoRows) {
			return problem(409, "ATTACHMENT_UNAVAILABLE", "附件无法关联，请重新上传。")
		}
		if err != nil {
			return err
		}
		if imagesOnly && !rasterImage(strings.TrimSpace(mime)) {
			return problem(422, "LOCAL_ATTACHMENT_UNSUPPORTED", "本地模式当前仅支持附带图片截图。")
		}
		if _, err := tx.Exec(ctx, `INSERT INTO conversation_files(object_id,conversation_id,message_id) VALUES($1,$2,$3)`,
			id, conversationID, messageID); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, "UPDATE stored_objects SET cleanup_after=NULL WHERE id=$1", id); err != nil {
			return err
		}
		if shouldParseDocumentSegments(name, strings.TrimSpace(mime), size) {
			if err := enqueueAttachmentDocument(ctx, tx, id); err != nil {
				return err
			}
		}
	}
	return nil
}
