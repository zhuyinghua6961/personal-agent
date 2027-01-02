package backend

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"unicode"

	"github.com/jackc/pgx/v5"
)

func (s *Service) storageRoutes(handle func(string, string, endpoint)) {
	handle("GET", "/v1/profile", onLocalDevice(s.getProfile))
	handle("PATCH", "/v1/profile", s.updateProfile)
	handle("GET", "/v1/profile/preferences", s.getProfilePreferences)
	handle("PATCH", "/v1/profile/preferences", s.updateProfilePreferences)
	handle("PUT", "/v1/profile/avatar", s.limitUploads(s.updateAvatar))
	handle("GET", "/v1/profile/avatar/{id}", s.getAvatar)
	handle("GET", "/v1/admin/conversation-attachment-settings", ownerOnly(s.getAttachmentSettings))
	handle("PUT", "/v1/admin/conversation-attachment-settings", ownerOnly(s.updateAttachmentSettings))
	handle("GET", "/v1/attachments/quota", s.getAttachmentQuota)
	handle("POST", "/v1/attachments/drafts", s.limitUploads(s.stageAttachment))
	handle("DELETE", "/v1/attachments/drafts/{uploadID}", s.discardAttachment)
	handle("GET", "/v1/files", s.listAccountFiles)
	handle("GET", "/v1/conversations/{id}/files", s.listFiles)
	handle("POST", "/v1/conversations/{id}/files", s.limitUploads(s.addFile))
	handle("GET", "/v1/conversations/{id}/files/{fileID}", s.getFile)
	handle("GET", "/v1/conversations/{id}/files/{fileID}/preview/pdf", s.getFilePreviewPDF)
	handle("GET", "/v1/conversations/{id}/files/{fileID}/preview/workbook", s.getFilePreviewWorkbook)
	handle("DELETE", "/v1/conversations/{id}/files/{fileID}", s.deleteFile)
	handle("GET", "/v1/conversations/{id}/files/{fileID}/document", s.getAttachmentDocument)
	handle("POST", "/v1/conversations/{id}/files/{fileID}/document", s.requestAttachmentDocument)
	handle("GET", "/v1/conversations/{id}/files/{fileID}/document/slide-image", s.getSlideImage)
	handle("GET", "/v1/conversations/{id}/files/{fileID}/document/segments", s.getAttachmentSegments)
	handle("GET", "/v1/conversations/{id}/files/{fileID}/document/segments/{sourceID}", s.getAttachmentSegments)
}

func (s *Service) limitUploads(next endpoint) endpoint {
	return func(r *request) error {
		if s.storage == nil {
			return storageUnavailable
		}
		select {
		case s.storage.uploads <- struct{}{}:
			defer func() { <-s.storage.uploads }()
			return next(r)
		default:
			return uploadBusy
		}
	}
}

type profile struct {
	Nickname              string `json:"nickname"`
	AvatarURL             string `json:"avatarUrl"`
	AccountID             string `json:"accountId,omitempty"`
	LocalProjectCommands  bool   `json:"localProjectCommands,omitempty"`
	LocalDateCommand      bool   `json:"localDateCommand,omitempty"`
	LocalWorkspaceBound   bool   `json:"localWorkspaceBound,omitempty"`
	LocalBrowserRead      bool   `json:"localBrowserRead,omitempty"`
	LocalBrowserContext   bool   `json:"localBrowserContext,omitempty"`
	LocalImageAttachments bool   `json:"localImageAttachments,omitempty"`
	LocalBashReadonly     bool   `json:"localBashReadonly,omitempty"`
	LocalParallelRead     bool   `json:"localParallelRead,omitempty"`
}

func (s *Service) getProfile(r *request) error {
	var result profile
	if localDevice(r.Context()) != "" {
		result.AccountID = r.account.ID
		result.LocalProjectCommands = true
		result.LocalDateCommand = true
		result.LocalWorkspaceBound = true
		result.LocalBrowserRead = true
		result.LocalBrowserContext = true
		result.LocalImageAttachments = true
		result.LocalBashReadonly = true
		result.LocalParallelRead = true
	}
	var avatar *string
	err := s.db.QueryRow(r.Context(), `SELECT COALESCE(p.nickname,a.login_name,a.id),p.avatar_id
		FROM accounts a LEFT JOIN account_profiles p ON p.account_id=a.id WHERE a.id=$1`,
		r.account.ID).Scan(&result.Nickname, &avatar)
	if err != nil {
		return err
	}
	if avatar != nil {
		result.AvatarURL = "/v1/profile/avatar/" + *avatar
	}
	return r.json(http.StatusOK, result)
}

func (s *Service) updateProfile(r *request) error {
	body, err := r.body(1024, true, invalid("请输入有效昵称。"), invalid("昵称过长。"))
	if err != nil {
		return err
	}
	nickname := trim(textValue(body["nickname"]))
	if !allowedFields(body, "nickname") || !wellFormedField(r.rawBody, "nickname") ||
		!validText(nickname, 64) || strings.ContainsFunc(nickname, unicode.IsControl) {
		return invalid("昵称须为 1–64 个字符。")
	}
	if _, err := s.db.Exec(r.Context(), `INSERT INTO account_profiles (account_id,nickname) VALUES ($1,$2)
		ON CONFLICT (account_id) DO UPDATE SET nickname=EXCLUDED.nickname`, r.account.ID, nickname); err != nil {
		return err
	}
	return s.getProfile(r)
}

func (s *Service) updateAvatar(r *request) error {
	file, data, err := readUpload(r, maxAvatarBytes, "avatars")
	if err != nil {
		return err
	}
	if !validAvatar(file, data) {
		return problem(415, "INVALID_AVATAR", "请上传有效的 JPEG、PNG、GIF 或 WebP 图片，图片尺寸不得超过上传限制。")
	}
	err = s.saveObject(r.Context(), file, data, func(ctx context.Context, tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, "INSERT INTO account_profiles (account_id) VALUES ($1) ON CONFLICT DO NOTHING", r.account.ID); err != nil {
			return err
		}
		var previous *string
		if err := tx.QueryRow(ctx, "SELECT avatar_id FROM account_profiles WHERE account_id=$1 FOR UPDATE", r.account.ID).Scan(&previous); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, "UPDATE account_profiles SET avatar_id=$2 WHERE account_id=$1", r.account.ID, file.ID); err != nil {
			return err
		}
		if previous != nil {
			return queueCleanup(ctx, tx, *previous)
		}
		return nil
	})
	if err != nil {
		return err
	}
	return s.getProfile(r)
}

func (s *Service) getAvatar(r *request) error {
	id := r.param("id")
	if !uuidPattern.MatchString(id) {
		return fileMissing
	}
	file, err := scanStoredFile(s.db.QueryRow(r.Context(), `SELECT `+storedFileColumns+`
		FROM account_profiles p JOIN stored_objects o ON o.id=p.avatar_id
		WHERE p.account_id=$1 AND p.avatar_id=$2`, r.account.ID, id))
	if errors.Is(err, pgx.ErrNoRows) {
		return fileMissing
	}
	if err != nil {
		return err
	}
	return s.serveObject(r, file, true)
}

func (s *Service) fileConversation(r *request) (string, error) {
	id := r.param("id")
	if !uuidPattern.MatchString(id) {
		return "", conversationMissing
	}
	_, err := ownedConversation(r.Context(), s.db, r.account.ID, id, false)
	return id, err
}

func (s *Service) listFiles(r *request) error {
	id, err := s.fileConversation(r)
	if err != nil {
		return err
	}
	files, err := queryRows(r.Context(), s.db, `SELECT `+storedFileColumns+","+attachmentDocumentColumns+`,f.message_id,f.generated,f.source_kind,f.source_meta,`+agentFileOriginSQL+`
		FROM conversation_files f JOIN stored_objects o ON o.id=f.object_id
		LEFT JOIN attachment_documents d ON d.attachment_id=f.object_id
		WHERE f.conversation_id=$1 ORDER BY f.created_at,f.object_id`, scanAttachmentFile, id)
	if err != nil {
		return err
	}
	return r.json(http.StatusOK, object{"files": files})
}

func (s *Service) addFile(r *request) error {
	id, err := s.fileConversation(r)
	if err != nil {
		return err
	}
	file, spool, err := readUploadSpool(r, maxFileBytes, "files")
	if err != nil {
		return err
	}
	defer spool.Close()
	parseSegments := shouldParseDocumentSegments(file.Name, file.ContentType, file.Size)
	if parseSegments {
		if kind := documentKind(file.Name, file.ContentType); kind != "" {
			file.Document = &attachmentDocument{Kind: kind, Status: "queued"}
		}
	}
	err = s.saveSpooledObjectWithExpiry(r.Context(), file, spool, "", func(ctx context.Context, tx pgx.Tx) error {
		if err := admitConversationUploads(ctx, tx, r.account.ID, id, 1); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `INSERT INTO conversation_files (object_id,conversation_id) VALUES ($1,$2)`, file.ID, id); err != nil {
			return err
		}
		if parseSegments {
			return enqueueAttachmentDocument(ctx, tx, file.ID)
		}
		return nil
	})
	if err != nil {
		return err
	}
	return r.json(http.StatusCreated, file)
}

func (s *Service) getFile(r *request) error {
	file, err := s.ownedConversationFile(r)
	if err != nil {
		return err
	}
	return s.serveObject(r, file, r.URL.Query().Get("inline") == "1")
}

func (s *Service) ownedConversationFile(r *request) (storedFile, error) {
	id, err := s.fileConversation(r)
	if err != nil {
		return storedFile{}, err
	}
	fileID := r.param("fileID")
	if !uuidPattern.MatchString(fileID) {
		return storedFile{}, fileMissing
	}
	file, err := scanStoredFile(s.db.QueryRow(r.Context(), `SELECT `+storedFileColumns+`
		FROM conversation_files f JOIN stored_objects o ON o.id=f.object_id
		WHERE f.conversation_id=$1 AND f.object_id=$2`, id, fileID))
	if errors.Is(err, pgx.ErrNoRows) {
		return storedFile{}, fileMissing
	}
	if err != nil {
		return storedFile{}, err
	}
	return file, nil
}

func queueCleanup(ctx context.Context, tx pgx.Tx, id string) error {
	_, err := tx.Exec(ctx, "UPDATE stored_objects SET cleanup_after=clock_timestamp() WHERE id=$1", id)
	return err
}

func (s *Service) deleteFile(r *request) error {
	id, err := s.fileConversation(r)
	if err != nil {
		return err
	}
	fileID := r.param("fileID")
	if !uuidPattern.MatchString(fileID) {
		return fileMissing
	}
	_, err = transaction(r.Context(), s.db, pgx.TxOptions{}, func(tx pgx.Tx) (struct{}, error) {
		var zero struct{}
		if err := lockContextEvidence(r.Context(), tx, id); err != nil {
			return zero, err
		}
		tag, err := tx.Exec(r.Context(), `DELETE FROM conversation_files f USING conversations c
            WHERE f.conversation_id=c.id AND c.account_id=$1 AND c.id=$2 AND f.object_id=$3`, r.account.ID, id, fileID)
		if err != nil {
			return zero, err
		}
		if tag.RowsAffected() != 1 {
			return zero, fileMissing
		}
		if err := invalidateAttachmentContext(r.Context(), tx, id, fileID); err != nil {
			return zero, err
		}
		if err := appendEvent(r.Context(), tx, r.account.ID, "message.attachment_removed",
			object{"conversationId": id, "attachmentId": fileID}); err != nil {
			return zero, err
		}
		if err := appendEvent(r.Context(), tx, r.account.ID, "conversation.files.changed",
			object{"conversationId": id}); err != nil {
			return zero, err
		}
		return zero, queueCleanup(r.Context(), tx, fileID)
	})
	if err != nil {
		return err
	}
	r.WriteHeader(http.StatusNoContent)
	return nil
}

func invalidateAttachmentContext(ctx context.Context, tx pgx.Tx, conversationID, fileID string) error {
	_, err := tx.Exec(ctx, `WITH affected AS (
		UPDATE conversation_turns SET submitted_messages=NULL,
			skill_evidence_invalid=(skill_evidence_invalid OR $2::uuid=ANY(skill_attachment_ids) OR $2::uuid=ANY(session_attachment_ids))
		WHERE conversation_id=$1 AND ($2::uuid=ANY(attachment_ids) OR $2::uuid=ANY(skill_attachment_ids) OR $2::uuid=ANY(session_attachment_ids))
		RETURNING id,user_message_id
	), removed_stages AS (
		DELETE FROM conversation_skill_stage_results s USING affected a WHERE s.turn_id=a.id
	), removed AS (
		DELETE FROM conversation_context_summaries s
		WHERE s.conversation_id=$1 AND EXISTS (
			SELECT 1 FROM affected JOIN conversation_messages u ON u.id=affected.user_message_id
			WHERE u.position<=s.through_position
		)
	)
	UPDATE conversations SET context_revision=context_revision+1 WHERE id=$1 AND EXISTS (SELECT 1 FROM affected)`, conversationID, fileID)
	return err
}
