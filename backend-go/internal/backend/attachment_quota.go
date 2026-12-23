package backend

import (
	"context"
	"errors"
	"fmt"
	"math"

	"github.com/jackc/pgx/v5"
)

type attachmentSettings struct {
	Limit    int   `json:"limit"`
	Revision int64 `json:"revision"`
}

type attachmentQuota struct {
	Limit     int `json:"limit"`
	Remaining int `json:"remaining"`
}

func readAttachmentSettings(ctx context.Context, db database, lock string) (attachmentSettings, error) {
	var out attachmentSettings
	err := db.QueryRow(ctx, "SELECT upload_limit,revision FROM conversation_attachment_settings WHERE singleton"+lock).
		Scan(&out.Limit, &out.Revision)
	return out, err
}

func (s *Service) getAttachmentSettings(r *request) error {
	settings, err := readAttachmentSettings(r.Context(), s.db, "")
	if err != nil {
		return err
	}
	return r.json(200, settings)
}

func (s *Service) updateAttachmentSettings(r *request) error {
	bad := invalid("请填写大于 0 的附件上限及当前设置修订号。")
	body, err := r.body(4096, true, bad, llmTooLarge)
	if err != nil {
		return err
	}
	limit := int(integer(body["limit"], math.MaxInt32))
	revision := integer(body["revision"], 1<<53-1)
	if !allowedFields(body, "limit", "revision") || limit == 0 || revision == 0 {
		return bad
	}
	ctx := r.Context()
	settings, err := asOwner(r, s.db, func(tx pgx.Tx) (attachmentSettings, error) {
		current, err := readAttachmentSettings(ctx, tx, " FOR UPDATE")
		if err != nil {
			return current, err
		}
		if revision != current.Revision {
			return current, problem(409, "REVISION_CONFLICT", "附件设置已更新，请重新加载。")
		}
		if limit == current.Limit {
			return current, nil
		}
		if _, err := tx.Exec(ctx, "UPDATE conversation_attachment_settings SET upload_limit=$1,revision=revision+1 WHERE singleton", limit); err != nil {
			return current, err
		}
		updated := attachmentSettings{Limit: limit, Revision: revision + 1}
		err = audit(ctx, tx, r.account.ID, r.id, "conversation.attachment.settings", "conversation-attachments", "success",
			object{"previousLimit": current.Limit, "limit": limit, "revision": updated.Revision}, nil)
		return updated, err
	})
	if err != nil {
		return err
	}
	return r.json(200, settings)
}

func readAttachmentQuota(ctx context.Context, db database, accountID, conversationID string, lock string) (attachmentQuota, error) {
	var limit, used int
	err := db.QueryRow(ctx, `SELECT s.upload_limit, (SELECT count(*) FROM conversation_files f
		WHERE f.conversation_id=c.id AND f.source_kind='uploaded')
		FROM conversation_attachment_settings s
		LEFT JOIN conversations c ON c.id=NULLIF($2,'')::uuid AND c.account_id=$1
		WHERE s.singleton AND ($2='' OR c.id IS NOT NULL)`+lock, accountID, conversationID).Scan(&limit, &used)
	if errors.Is(err, pgx.ErrNoRows) {
		return attachmentQuota{}, conversationMissing
	}
	return attachmentQuota{Limit: limit, Remaining: max(0, limit-used)}, err
}

func (s *Service) getAttachmentQuota(r *request) error {
	id := r.URL.Query().Get("conversationId")
	if id != "" && !uuidPattern.MatchString(id) {
		return conversationMissing
	}
	quota, err := readAttachmentQuota(r.Context(), s.db, r.account.ID, id, "")
	if err != nil {
		return err
	}
	return r.json(200, quota)
}

func admitConversationUploads(ctx context.Context, tx pgx.Tx, accountID, conversationID string, count int) error {
	if count == 0 {
		return nil
	}
	// Lock the conversation before counting in a separate statement so concurrent
	// uploads see the committed files of the previous holder of the lock.
	if _, err := ownedConversation(ctx, tx, accountID, conversationID, true); err != nil {
		return err
	}
	quota, err := readAttachmentQuota(ctx, tx, accountID, conversationID, " FOR SHARE OF s")
	if err != nil {
		return err
	}
	if count > quota.Remaining {
		return problem(409, "ATTACHMENT_LIMIT_REACHED",
			fmt.Sprintf("每个会话最多保留 %d 个上传附件，当前还可添加 %d 个。", quota.Limit, quota.Remaining))
	}
	return nil
}
