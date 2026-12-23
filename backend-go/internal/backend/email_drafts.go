package backend

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"personal-agent/backend-go/internal/mailclient"
	"personal-agent/backend-go/internal/timeouts"
)

const (
	emailDraftKindCompose  = "compose"
	emailDraftKindOrganize = "organize"
)

var (
	emailDraftMissing   = problem(404, "EMAIL_DRAFT_NOT_FOUND", "找不到该邮件操作卡片。")
	emailDraftInvalid   = invalid("请检查发件邮箱、收件人、主题、正文或待处理邮件。")
	emailDraftStale     = problem(409, "EMAIL_DRAFT_STATE_CHANGED", "该邮件操作卡片已处理、已取消或已失效，请刷新后查看最新状态。")
	emailDraftExecuting = problem(409, "EMAIL_DRAFT_EXECUTING", "该邮件操作正在执行中，请稍候。")
)

type emailDraftAttachment struct {
	ID         string `json:"id"`
	Name       string `json:"name"`
	Size       int64  `json:"size"`
	SourceKind string `json:"sourceKind,omitempty"`
}

type emailDraftMailboxOption struct {
	ID    string `json:"id"`
	Label string `json:"label"`
	Email string `json:"email"`
}

type emailComposePayload struct {
	Mode                 string                    `json:"mode"` // compose | reply | forward
	MailboxID            string                    `json:"mailboxId"`
	MailboxLabel         string                    `json:"mailboxLabel,omitempty"`
	FromEmail            string                    `json:"fromEmail,omitempty"`
	To                   []string                  `json:"to"`
	Cc                   []string                  `json:"cc,omitempty"`
	Bcc                  []string                  `json:"bcc,omitempty"`
	Subject              string                    `json:"subject"`
	Body                 string                    `json:"body"`
	InReplyTo            string                    `json:"inReplyTo,omitempty"`
	References           []string                  `json:"references,omitempty"`
	ReplyToUID           uint32                    `json:"replyToUid,omitempty"`
	ForwardUID           uint32                    `json:"forwardUid,omitempty"`
	SourceFolder         string                    `json:"sourceFolder,omitempty"`
	SourceSubject        string                    `json:"sourceSubject,omitempty"`
	SourceFrom           string                    `json:"sourceFrom,omitempty"`
	Attachments          []emailDraftAttachment    `json:"attachments,omitempty"`
	AvailableAttachments []emailDraftAttachment    `json:"availableAttachments,omitempty"`
	AvailableMailboxes   []emailDraftMailboxOption `json:"availableMailboxes,omitempty"`
	MaxAttachmentMB      int                       `json:"maxAttachmentMB,omitempty"`
}

type emailOrganizeItem struct {
	UID     uint32 `json:"uid"`
	Subject string `json:"subject"`
	From    string `json:"from"`
	Date    string `json:"date"`
	Seen    bool   `json:"seen"`
}

type emailOrganizePayload struct {
	Action          string              `json:"action"` // mark_read | mark_unread | archive | delete
	MailboxID       string              `json:"mailboxId"`
	MailboxLabel    string              `json:"mailboxLabel,omitempty"`
	MailboxEmail    string              `json:"mailboxEmail,omitempty"`
	Folder          string              `json:"folder"`
	UIDValidity     uint32              `json:"uidValidity,omitempty"`
	MailboxRevision int64               `json:"mailboxRevision,omitempty"`
	TargetFolder    string              `json:"targetFolder,omitempty"`
	Permanent       bool                `json:"permanent,omitempty"`
	Items           []emailOrganizeItem `json:"items"`
	SelectedUIDs    []uint32            `json:"selectedUids,omitempty"`
}

type stagedEmailDraft struct {
	id        string
	mailboxID string
	kind      string
	payload   any
	public    object
}

type emailDraftRecord struct {
	ID             string
	AccountID      string
	ConversationID string
	TurnID         string
	MailboxID      *string
	Kind           string
	Status         string
	DraftPayload   json.RawMessage
	FinalPayload   json.RawMessage
	ResultPayload  json.RawMessage
	ErrorCode      string
	ErrorMessage   string
	IdempotencyKey string
	ConfirmedAt    *time.Time
	ExecutedAt     *time.Time
	CreatedAt      time.Time
	UpdatedAt      time.Time
}

const emailDraftColumns = `id::text,account_id,conversation_id::text,turn_id::text,mailbox_id::text,kind,status,draft_payload,final_payload,result_payload,error_code,error_message,idempotency_key,confirmed_at,executed_at,created_at,updated_at`

func scanEmailDraft(row rowScanner) (emailDraftRecord, error) {
	var d emailDraftRecord
	err := row.Scan(
		&d.ID, &d.AccountID, &d.ConversationID, &d.TurnID, &d.MailboxID,
		&d.Kind, &d.Status, &d.DraftPayload, &d.FinalPayload, &d.ResultPayload,
		&d.ErrorCode, &d.ErrorMessage, &d.IdempotencyKey,
		&d.ConfirmedAt, &d.ExecutedAt, &d.CreatedAt, &d.UpdatedAt,
	)
	return d, err
}

func lockOwnedEmailDraft(ctx context.Context, tx pgx.Tx, draftID, conversationID, accountID string) (emailDraftRecord, error) {
	return scanEmailDraft(tx.QueryRow(ctx, `SELECT `+emailDraftColumns+`
		FROM email_action_drafts d
		WHERE d.id=$1 AND d.account_id=$3
		  AND (d.conversation_id=$2 OR EXISTS (
			SELECT 1 FROM task_run_deliveries td
			JOIN scheduled_task_runs sr ON sr.id=td.run_id
			WHERE sr.turn_id=d.turn_id AND td.destination_id=$2 AND td.status='delivered'
		  ))
		FOR UPDATE`, draftID, conversationID, accountID))
}

func (d emailDraftRecord) outcomeUncertain() bool {
	return d.ErrorCode == "EMAIL_DELIVERY_UNCERTAIN" || d.ErrorCode == "EMAIL_ORGANIZE_UNCERTAIN"
}

func (d emailDraftRecord) publicObject() object {
	out := object{
		"draftId":        d.ID,
		"conversationId": d.ConversationID,
		"kind":           d.Kind,
		"status":         d.Status,
	}
	if d.MailboxID != nil {
		out["mailboxId"] = *d.MailboxID
	}
	if len(d.DraftPayload) > 0 {
		out["draft"] = d.DraftPayload
	}
	if len(d.FinalPayload) > 0 {
		out["final"] = d.FinalPayload
	}
	if len(d.ResultPayload) > 0 {
		out["result"] = d.ResultPayload
	}
	if d.ErrorCode != "" {
		out["errorCode"] = d.ErrorCode
	}
	if d.ErrorMessage != "" {
		out["errorMessage"] = d.ErrorMessage
	}
	if d.ExecutedAt != nil {
		out["executedAt"] = d.ExecutedAt.UTC()
	}
	return out
}

// SQL expression used in GET /v1/conversations/{id} to overlay the latest
// email_action_drafts row onto t.skill->'emailDraft'.
const mergeEmailDraftSkillSQL = `jsonb_set(
	t.skill,
	'{emailDraft}',
	COALESCE(
		(SELECT jsonb_strip_nulls(jsonb_build_object(
			'draftId', d.id::text,
			'conversationId', d.conversation_id::text,
			'kind', d.kind,
			'status', d.status,
			'mailboxId', d.mailbox_id::text,
			'draft', d.draft_payload,
			'final', d.final_payload,
			'result', d.result_payload,
			'errorCode', NULLIF(d.error_code, ''),
			'errorMessage', NULLIF(d.error_message, ''),
			'executedAt', d.executed_at
		)) FROM email_action_drafts d WHERE d.id = (t.skill->'emailDraft'->>'draftId')::uuid),
		t.skill->'emailDraft'
	)
)`

func (s *Service) emailDraftRoutes(handle func(string, string, endpoint)) {
	handle("POST", "/v1/conversations/{id}/email-drafts/{draftID}/confirm", s.confirmEmailDraft)
	handle("POST", "/v1/conversations/{id}/email-drafts/{draftID}/cancel", s.cancelEmailDraft)
}

func finishEmailDraft(ctx context.Context, tx pgx.Tx, t *turn, failure *apiError, payload object) error {
	if failure != nil || t.stagedEmailDraft == nil {
		return nil
	}
	draft := t.stagedEmailDraft
	rawPayload, err := marshalJSON(draft.payload)
	if err != nil {
		return err
	}
	var mailboxArg *string
	if draft.mailboxID != "" {
		mailboxArg = &draft.mailboxID
	}
	if _, err := tx.Exec(ctx, `INSERT INTO email_action_drafts
		(id,account_id,conversation_id,turn_id,mailbox_id,kind,status,draft_payload)
		VALUES ($1,$2,$3,$4,$5,$6,'pending',$7)`,
		draft.id, t.accountID, t.conversationID, t.TurnID, mailboxArg, draft.kind, rawPayload); err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `UPDATE conversation_turns SET skill=jsonb_set(skill,'{emailDraft}',$2::jsonb) WHERE id=$1`,
		t.TurnID, draft.public)
	return err
}

func normalizeEmailList(raw any, maxCount int) ([]string, bool) {
	if raw == nil {
		return nil, true
	}
	items, ok := raw.([]any)
	if !ok || len(items) > maxCount {
		return nil, false
	}
	out := make([]string, 0, len(items))
	seen := map[string]bool{}
	for _, item := range items {
		addr := mailclient.NormalizeEmail(textValue(item))
		if addr == "" {
			return nil, false
		}
		if !seen[addr] {
			seen[addr] = true
			out = append(out, addr)
		}
	}
	return out, true
}

func (s *Service) confirmEmailDraft(r *request) error {
	conversationID := r.param("id")
	draftID := r.param("draftID")
	if !uuidPattern.MatchString(conversationID) || !uuidPattern.MatchString(draftID) {
		return emailDraftMissing
	}
	body, err := r.body(256<<10, true, emailDraftInvalid, llmTooLarge)
	if err != nil {
		return err
	}
	idempotencyKey := strings.TrimSpace(r.Request.Header.Get("Idempotency-Key"))
	if len(idempotencyKey) > 200 {
		return emailDraftInvalid
	}

	ctx := r.Context()
	settings, err := readEmailSkillSettings(ctx, s.db, false)
	if err != nil {
		return err
	}

	// Phase 1: Validate and atomically claim the draft as executing.
	type claimedExec struct {
		alreadyDone bool
		record      emailDraftRecord
		mailbox     accountMailbox
		compose     *emailComposePayload
		organize    *emailOrganizePayload
		attachments []storedFile
	}

	claimed, err := transaction(ctx, s.db, pgx.TxOptions{}, func(tx pgx.Tx) (claimedExec, error) {
		var out claimedExec
		rec, err := lockOwnedEmailDraft(ctx, tx, draftID, conversationID, r.account.ID)
		if errors.Is(err, pgx.ErrNoRows) {
			return out, emailDraftMissing
		}
		if err != nil {
			return out, err
		}
		if rec.Status == "executed" || rec.outcomeUncertain() {
			if idempotencyKey != "" && rec.IdempotencyKey == idempotencyKey {
				out.alreadyDone = true
				out.record = rec
				return out, nil
			}
			return out, emailDraftStale
		}
		if rec.Status == "executing" {
			return out, emailDraftExecuting
		}
		if rec.Status != "pending" && rec.Status != "failed" {
			return out, emailDraftStale
		}

		switch rec.Kind {
		case emailDraftKindCompose:
			if !allowedFields(body, "mailboxId", "to", "cc", "bcc", "subject", "body", "attachmentIds") {
				return out, emailDraftInvalid
			}
			var orig emailComposePayload
			if err := json.Unmarshal(rec.DraftPayload, &orig); err != nil {
				return out, err
			}
			targetMailboxID := orig.MailboxID
			if rawID := strings.TrimSpace(textValue(body["mailboxId"])); rawID != "" {
				if !uuidPattern.MatchString(rawID) {
					return out, emailDraftInvalid
				}
				targetMailboxID = rawID
			}
			m, err := scanMailbox(tx.QueryRow(ctx, "SELECT "+mailboxColumns+" FROM account_mailboxes WHERE id=$1 AND account_id=$2 AND enabled", targetMailboxID, r.account.ID))
			if errors.Is(err, pgx.ErrNoRows) {
				return out, problem(422, "MAILBOX_UNAVAILABLE", "所选发件邮箱不存在或已停用，请重新选择邮箱。")
			}
			if err != nil {
				return out, err
			}
			to, ok := normalizeEmailList(body["to"], 50)
			if !ok || len(to) == 0 {
				return out, invalid("请至少填写一个有效的收件人邮箱地址。")
			}
			cc, ok := normalizeEmailList(body["cc"], 50)
			if !ok {
				return out, invalid("抄送邮箱格式无效。")
			}
			bcc, ok := normalizeEmailList(body["bcc"], 50)
			if !ok {
				return out, invalid("密送邮箱格式无效。")
			}
			if len(to)+len(cc)+len(bcc) > 50 {
				return out, invalid("单封邮件收件人总数不能超过 50 个。")
			}
			subject := strings.TrimSpace(textValue(body["subject"]))
			if utf8.RuneCountInString(subject) < 1 || utf8.RuneCountInString(subject) > 300 || strings.ContainsAny(subject, "\x00\r\n") {
				return out, invalid("请填写 1–300 字的有效邮件主题。")
			}
			msgBody := textValue(body["body"])
			if utf8.RuneCountInString(msgBody) > 100000 || strings.Contains(msgBody, "\x00") {
				return out, invalid("邮件正文过长或包含非法字符。")
			}
			var attachmentIDs []string
			if rawAtts, exists := body["attachmentIds"]; exists && rawAtts != nil {
				list, ok := rawAtts.([]any)
				if !ok || len(list) > 20 {
					return out, invalid("附件列表无效。")
				}
				for _, item := range list {
					aid := strings.TrimSpace(textValue(item))
					if !uuidPattern.MatchString(aid) {
						return out, invalid("附件标识无效。")
					}
					if !slices.Contains(attachmentIDs, aid) {
						attachmentIDs = append(attachmentIDs, aid)
					}
				}
			}
			var attachFiles []storedFile
			var totalSize int64
			selectedMeta := make([]emailDraftAttachment, 0, len(attachmentIDs))
			if len(attachmentIDs) > 0 {
				rows, err := queryRows(ctx, tx, `SELECT `+storedFileColumns+`,f.source_kind
					FROM conversation_files f JOIN stored_objects o ON o.id=f.object_id
					WHERE f.conversation_id IN ($1,$2) AND f.object_id=ANY($3::text[]::uuid[])`,
					func(row rowScanner) (storedFile, error) {
						var f storedFile
						err := row.Scan(&f.ID, &f.Name, &f.ContentType, &f.Size, &f.key, &f.SourceKind)
						return f, err
					}, conversationID, rec.ConversationID, attachmentIDs)
				if err != nil {
					return out, err
				}
				if len(rows) != len(attachmentIDs) {
					return out, problem(422, "ATTACHMENT_NOT_FOUND", "部分待发送的会话附件已不存在，请刷新后重新选择。")
				}
				byID := make(map[string]storedFile, len(rows))
				for _, f := range rows {
					byID[f.ID] = f
				}
				for _, aid := range attachmentIDs {
					f := byID[aid]
					totalSize += f.Size
					attachFiles = append(attachFiles, f)
					selectedMeta = append(selectedMeta, emailDraftAttachment{
						ID: f.ID, Name: f.Name, Size: f.Size, SourceKind: f.SourceKind,
					})
				}
				if totalSize > settings.maxAttachmentBytes() {
					return out, problem(422, "EMAIL_ATTACHMENT_LIMIT",
						fmt.Sprintf("待发送附件总大小超过系统上限（%d MiB），请移除部分附件后再发送。", settings.MaxAttachmentMB))
				}
			}

			finalPayload := emailComposePayload{
				Mode:            orig.Mode,
				MailboxID:       m.ID,
				MailboxLabel:    m.Label,
				FromEmail:       m.Email,
				To:              to,
				Cc:              cc,
				Bcc:             bcc,
				Subject:         subject,
				Body:            msgBody,
				InReplyTo:       orig.InReplyTo,
				References:      orig.References,
				ReplyToUID:      orig.ReplyToUID,
				ForwardUID:      orig.ForwardUID,
				SourceFolder:    orig.SourceFolder,
				SourceSubject:   orig.SourceSubject,
				SourceFrom:      orig.SourceFrom,
				Attachments:     selectedMeta,
				MaxAttachmentMB: settings.MaxAttachmentMB,
			}
			rawFinal, err := marshalJSON(finalPayload)
			if err != nil {
				return out, err
			}
			rec, err = scanEmailDraft(tx.QueryRow(ctx, `UPDATE email_action_drafts
				SET status='executing', mailbox_id=$2, final_payload=$3, idempotency_key=$4,
				    error_code='', error_message='', confirmed_at=clock_timestamp(), updated_at=clock_timestamp()
				WHERE id=$1 RETURNING `+emailDraftColumns, draftID, m.ID, rawFinal, idempotencyKey))
			if err != nil {
				return out, err
			}
			out.record = rec
			out.mailbox = m
			out.compose = &finalPayload
			out.attachments = attachFiles
			return out, nil

		case emailDraftKindOrganize:
			if !allowedFields(body, "selectedUids") {
				return out, emailDraftInvalid
			}
			var orig emailOrganizePayload
			if err := json.Unmarshal(rec.DraftPayload, &orig); err != nil {
				return out, err
			}
			m, err := scanMailbox(tx.QueryRow(ctx, "SELECT "+mailboxColumns+" FROM account_mailboxes WHERE id=$1 AND account_id=$2 AND enabled", orig.MailboxID, r.account.ID))
			if errors.Is(err, pgx.ErrNoRows) {
				return out, problem(422, "MAILBOX_UNAVAILABLE", "关联邮箱不存在或已停用，无法执行整理操作。")
			}
			if err != nil {
				return out, err
			}
			if orig.UIDValidity == 0 || orig.MailboxRevision != m.Revision {
				return out, problem(409, "EMAIL_FOLDER_CHANGED", "邮箱配置或文件夹已变化，请重新生成整理卡片。")
			}
			allowedUIDs := map[uint32]bool{}
			for _, item := range orig.Items {
				allowedUIDs[item.UID] = true
			}
			var selected []uint32
			if rawUIDs, exists := body["selectedUids"]; exists && rawUIDs != nil {
				arr, ok := rawUIDs.([]any)
				if !ok || len(arr) == 0 {
					return out, invalid("请至少勾选一封待处理的邮件。")
				}
				for _, v := range arr {
					n := integer(v, 1<<32-1)
					if n == 0 || !allowedUIDs[uint32(n)] {
						return out, emailDraftInvalid
					}
					uid := uint32(n)
					if !slices.Contains(selected, uid) {
						selected = append(selected, uid)
					}
				}
			} else {
				for _, item := range orig.Items {
					selected = append(selected, item.UID)
				}
			}
			if len(selected) == 0 {
				return out, invalid("没有可执行的邮件。")
			}
			finalPayload := orig
			finalPayload.SelectedUIDs = selected
			rawFinal, err := marshalJSON(finalPayload)
			if err != nil {
				return out, err
			}
			rec, err = scanEmailDraft(tx.QueryRow(ctx, `UPDATE email_action_drafts
				SET status='executing', final_payload=$2, idempotency_key=$3,
				    error_code='', error_message='', confirmed_at=clock_timestamp(), updated_at=clock_timestamp()
				WHERE id=$1 RETURNING `+emailDraftColumns, draftID, rawFinal, idempotencyKey))
			if err != nil {
				return out, err
			}
			out.record = rec
			out.mailbox = m
			out.organize = &finalPayload
			return out, nil

		default:
			return out, emailDraftInvalid
		}
	})
	if err != nil {
		return err
	}
	if claimed.alreadyDone {
		result := object{"draft": claimed.record.publicObject()}
		if claimed.record.ErrorCode != "" {
			result["error"] = object{"code": claimed.record.ErrorCode, "message": claimed.record.ErrorMessage}
		}
		return r.json(http.StatusOK, result)
	}

	// Phase 2: Perform external SMTP/IMAP execution outside database transaction lock.
	operationCtx, release := timeouts.Reserve(ctx, timeouts.Current().Control)
	defer release()
	execCtx, cancel := context.WithTimeout(operationCtx, timeouts.Current().Standard)
	defer cancel()

	cfg, cfgErr := s.resolveMailboxConfig(execCtx, claimed.mailbox)
	var resultObj object
	var execErrCode, execErrMsg string

	if cfgErr != nil {
		if apiErr, ok := cfgErr.(*apiError); ok {
			execErrCode, execErrMsg = apiErr.Code, apiErr.Message
		} else {
			execErrCode, execErrMsg = "MAILBOX_SECRET_UNAVAILABLE", "无法读取邮箱授权码，请重新保存授权码。"
		}
	} else if claimed.compose != nil {
		outAttachments := make([]mailclient.OutgoingAttachment, 0, len(claimed.attachments))
		var readErr error
		if len(claimed.attachments) > 0 && s.storage == nil {
			readErr = storageUnavailable
		}
		for _, f := range claimed.attachments {
			if readErr != nil {
				break
			}
			rc, _, _, err := s.storage.openFile(execCtx, f.key)
			if err != nil {
				readErr = err
				break
			}
			data, err := io.ReadAll(io.LimitReader(rc, settings.maxAttachmentBytes()+1))
			_ = rc.Close()
			if err != nil {
				readErr = err
				break
			}
			outAttachments = append(outAttachments, mailclient.OutgoingAttachment{
				Filename:    f.Name,
				ContentType: f.ContentType,
				Data:        data,
			})
		}
		if readErr != nil {
			execErrCode, execErrMsg = "EMAIL_ATTACHMENT_READ_FAILED", "读取会话附件失败，请稍后重试。"
		} else {
			msgID, sendErr := mailclient.SendMessage(execCtx, cfg, s.mailDialOpts, mailclient.OutgoingMessage{
				From:        claimed.mailbox.Email,
				FromName:    claimed.mailbox.Label,
				To:          claimed.compose.To,
				Cc:          claimed.compose.Cc,
				Bcc:         claimed.compose.Bcc,
				Subject:     claimed.compose.Subject,
				Body:        claimed.compose.Body,
				InReplyTo:   claimed.compose.InReplyTo,
				References:  claimed.compose.References,
				Attachments: outAttachments,
			})
			if sendErr != nil {
				execErrCode, execErrMsg = classifyMailError("smtp", sendErr)
			} else {
				resultObj = object{
					"messageId":       msgID,
					"fromEmail":       claimed.mailbox.Email,
					"to":              claimed.compose.To,
					"cc":              claimed.compose.Cc,
					"bcc":             claimed.compose.Bcc,
					"attachmentCount": len(outAttachments),
					"sentAt":          time.Now().UTC(),
				}
			}
		}
	} else if claimed.organize != nil {
		orgRes, orgErr := mailclient.OrganizeMessages(
			execCtx,
			cfg,
			s.mailDialOpts,
			mailclient.OrganizeRequest{
				Folder:       claimed.organize.Folder,
				UIDValidity:  claimed.organize.UIDValidity,
				UIDs:         claimed.organize.SelectedUIDs,
				Action:       mailclient.OrganizeAction(claimed.organize.Action),
				TargetFolder: claimed.organize.TargetFolder,
				Permanent:    claimed.organize.Permanent,
			},
		)
		if orgErr != nil {
			execErrCode, execErrMsg = classifyMailError("imap", orgErr)
		} else if orgRes.Succeeded == 0 && orgRes.Failed > 0 {
			execErrCode, execErrMsg = "EMAIL_ORGANIZE_FAILED", "未能完成邮件整理操作，目标邮件可能已被移动或删除。"
		}
		if orgErr == nil || len(orgRes.Items) > 0 {
			resultObj = object{
				"folder":       orgRes.Folder,
				"targetFolder": orgRes.TargetFolder,
				"permanent":    orgRes.Permanent,
				"succeeded":    orgRes.Succeeded,
				"failed":       orgRes.Failed,
				"items":        orgRes.Items,
			}
		}
	}

	// Phase 3: Persist terminal state and emit SSE update event.
	nextStatus := "executed"
	if execErrCode != "" {
		nextStatus = "failed"
	}
	var rawResult json.RawMessage
	if resultObj != nil {
		rawResult, _ = marshalJSON(resultObj)
	}
	// Record the outcome of the external operation even if its HTTP client disconnected.
	writeCtx, stop := context.WithTimeout(context.WithoutCancel(ctx), timeouts.Current().Control)
	defer stop()
	finalRec, err := transaction(writeCtx, s.db, pgx.TxOptions{}, func(tx pgx.Tx) (emailDraftRecord, error) {
		rec, err := scanEmailDraft(tx.QueryRow(writeCtx, `UPDATE email_action_drafts
			SET status=$2, result_payload=$3, error_code=$4, error_message=$5,
			    executed_at=CASE WHEN $2='executed' THEN clock_timestamp() ELSE executed_at END,
			    updated_at=clock_timestamp()
			WHERE id=$1 RETURNING `+emailDraftColumns,
			draftID, nextStatus, rawResult, execErrCode, execErrMsg))
		if err != nil {
			return rec, err
		}
		if err := appendEvent(writeCtx, tx, r.account.ID, "email.draft.updated", object{
			"conversationId": conversationID,
			"turnId":         rec.TurnID,
			"draft":          rec.publicObject(),
		}); err != nil {
			return rec, err
		}
		return rec, nil
	})
	if err != nil {
		return err
	}
	if execErrCode != "" {
		return r.json(http.StatusOK, object{
			"draft": finalRec.publicObject(),
			"error": object{"code": execErrCode, "message": execErrMsg},
		})
	}
	return r.json(http.StatusOK, object{"draft": finalRec.publicObject()})
}

func (s *Service) cancelEmailDraft(r *request) error {
	conversationID := r.param("id")
	draftID := r.param("draftID")
	if !uuidPattern.MatchString(conversationID) || !uuidPattern.MatchString(draftID) {
		return emailDraftMissing
	}
	ctx := r.Context()
	cancelled, err := transaction(ctx, s.db, pgx.TxOptions{}, func(tx pgx.Tx) (emailDraftRecord, error) {
		rec, err := lockOwnedEmailDraft(ctx, tx, draftID, conversationID, r.account.ID)
		if errors.Is(err, pgx.ErrNoRows) {
			return rec, emailDraftMissing
		}
		if err != nil {
			return rec, err
		}
		if rec.Status == "cancelled" {
			return rec, nil
		}
		if rec.outcomeUncertain() || (rec.Status != "pending" && rec.Status != "failed") {
			return rec, emailDraftStale
		}
		rec, err = scanEmailDraft(tx.QueryRow(ctx, `UPDATE email_action_drafts
			SET status='cancelled', updated_at=clock_timestamp()
			WHERE id=$1 RETURNING `+emailDraftColumns, draftID))
		if err != nil {
			return rec, err
		}
		if err := appendEvent(ctx, tx, r.account.ID, "email.draft.updated", object{
			"conversationId": conversationID,
			"turnId":         rec.TurnID,
			"draft":          rec.publicObject(),
		}); err != nil {
			return rec, err
		}
		return rec, nil
	})
	if err != nil {
		return err
	}
	return r.json(http.StatusOK, object{"draft": cancelled.publicObject()})
}
