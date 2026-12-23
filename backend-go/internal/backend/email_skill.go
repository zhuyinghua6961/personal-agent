package backend

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"path"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/minio/minio-go/v7"
	"personal-agent/backend-go/internal/mailclient"
	"personal-agent/backend-go/internal/timeouts"
)

type emailPlan struct {
	Clarify            bool                    `json:"clarify"`
	Questions          []clarificationQuestion `json:"questions,omitempty"`
	MailboxID          string                  `json:"mailboxId,omitempty"`
	Action             string                  `json:"action,omitempty"`
	Folder             string                  `json:"folder,omitempty"`
	TargetFolder       string                  `json:"targetFolder,omitempty"`
	Filter             *emailPlanFilter        `json:"filter,omitempty"`
	IncludeAttachments bool                    `json:"includeAttachments,omitempty"`
	SummaryFocus       string                  `json:"summaryFocus,omitempty"`
	Compose            *emailPlanCompose       `json:"compose,omitempty"`
}

type emailPlanFilter struct {
	From       string   `json:"from,omitempty"`
	To         string   `json:"to,omitempty"`
	Subject    string   `json:"subject,omitempty"`
	Query      string   `json:"query,omitempty"`
	UnreadOnly bool     `json:"unreadOnly,omitempty"`
	Since      string   `json:"since,omitempty"`
	Before     string   `json:"before,omitempty"`
	UIDs       []uint32 `json:"uids,omitempty"`
	Limit      int      `json:"limit,omitempty"`
}

type emailPlanCompose struct {
	To                         []string `json:"to,omitempty"`
	Cc                         []string `json:"cc,omitempty"`
	Bcc                        []string `json:"bcc,omitempty"`
	Subject                    string   `json:"subject,omitempty"`
	Body                       string   `json:"body,omitempty"`
	AttachmentIDs              []string `json:"attachmentIds,omitempty"`
	ReplyToUID                 uint32   `json:"replyToUid,omitempty"`
	ForwardUID                 uint32   `json:"forwardUid,omitempty"`
	IncludeOriginalAttachments bool     `json:"includeOriginalAttachments,omitempty"`
}

type emailBatchSummary struct {
	BatchOverview     string                  `json:"batchOverview"`
	Items             []emailBatchSummaryItem `json:"items"`
	CrossCuttingTodos []string                `json:"crossCuttingTodos,omitempty"`
}

type emailBatchSummaryItem struct {
	UID             uint32   `json:"uid"`
	Subject         string   `json:"subject"`
	From            string   `json:"from"`
	Date            string   `json:"date"`
	KeyPoints       []string `json:"keyPoints"`
	ActionItems     []string `json:"actionItems,omitempty"`
	AttachmentNotes string   `json:"attachmentNotes,omitempty"`
}

type emailAttachmentSourceMeta struct {
	MailboxID    string `json:"mailboxId"`
	MailboxLabel string `json:"mailboxLabel"`
	MailboxEmail string `json:"mailboxEmail"`
	Folder       string `json:"folder"`
	EmailUID     uint32 `json:"emailUid"`
	MessageID    string `json:"messageId,omitempty"`
	EmailSubject string `json:"emailSubject"`
	EmailFrom    string `json:"emailFrom"`
	EmailDate    string `json:"emailDate"`
	PartID       string `json:"partId"`
	SHA256       string `json:"sha256"`
}

type savedEmailAttachment struct {
	ID           string `json:"id"`
	Name         string `json:"name"`
	ContentType  string `json:"contentType"`
	Size         int64  `json:"size"`
	EmailUID     uint32 `json:"emailUid"`
	EmailSubject string `json:"emailSubject"`
	Excerpt      string `json:"excerpt,omitempty"`
}

func (h *turnHarness) resolveTurnMailboxConfig(ctx context.Context, m accountMailbox) (mailclient.Config, error) {
	var store credentialStore
	if h.mailCreds != nil {
		store = *h.mailCreds
	} else {
		var err error
		store, err = configuredCredentials()
		if err != nil {
			return mailclient.Config{}, mailboxUnavailable
		}
	}
	password, err := store.resolve(ctx, mailboxSecretBinding(m.AccountID, m.ID), m.secretRef)
	if err != nil || password == "" {
		return mailclient.Config{}, problem(503, "MAILBOX_SECRET_UNAVAILABLE", "无法读取邮箱授权码，请前往「个人设置 → 邮箱管理」重新保存授权码。")
	}
	return mailclient.Config{
		Email:    m.Email,
		Username: m.Username,
		Password: password,
		Provider: m.Provider,
		IMAP:     mailclient.ServerEndpoint{Host: m.IMAPHost, Port: m.IMAPPort, Encryption: m.IMAPEncryption},
		SMTP:     mailclient.ServerEndpoint{Host: m.SMTPHost, Port: m.SMTPPort, Encryption: m.SMTPEncryption},
	}, nil
}

func (h *turnHarness) sessionConversationFiles(ctx context.Context) ([]storedFile, error) {
	return queryRows(ctx, h.db, `SELECT `+storedFileColumns+`,f.source_kind,f.source_meta
		FROM conversation_files f JOIN stored_objects o ON o.id=f.object_id
		WHERE f.conversation_id=$1 ORDER BY f.created_at DESC,f.object_id DESC LIMIT 40`,
		func(row rowScanner) (storedFile, error) {
			var f storedFile
			err := row.Scan(&f.ID, &f.Name, &f.ContentType, &f.Size, &f.key, &f.SourceKind, &f.SourceMeta)
			return f, err
		}, h.turn.conversationID)
}

func (h *turnHarness) saveEmailAttachmentToConversation(ctx context.Context, storage *objectStorage, m accountMailbox, folder string, email mailclient.MessageDetail, att mailclient.ParsedAttachment, maxBytes int64) (*savedEmailAttachment, error) {
	if storage == nil || att.Truncated || len(att.Data) == 0 || int64(len(att.Data)) > maxBytes {
		return nil, nil
	}
	sum := sha256.Sum256(att.Data)
	sumHex := hex.EncodeToString(sum[:])

	// Deduplicate within the same conversation by mailbox + folder + uid + sha256.
	var existingID, existingName, existingCT string
	var existingSize int64
	err := h.db.QueryRow(ctx, `SELECT o.id::text,o.filename,o.content_type,o.size_bytes
		FROM conversation_files f JOIN stored_objects o ON o.id=f.object_id
		WHERE f.conversation_id=$1 AND f.source_kind='email_attachment'
		  AND f.source_meta->>'mailboxId'=$2
		  AND f.source_meta->>'folder'=$3
		  AND (f.source_meta->>'emailUid')::bigint=$4
		  AND f.source_meta->>'sha256'=$5
		LIMIT 1`, h.turn.conversationID, m.ID, folder, int64(email.UID), sumHex).
		Scan(&existingID, &existingName, &existingCT, &existingSize)
	if err == nil && existingID != "" {
		return &savedEmailAttachment{
			ID:           existingID,
			Name:         existingName,
			ContentType:  existingCT,
			Size:         existingSize,
			EmailUID:     email.UID,
			EmailSubject: email.Subject,
			Excerpt:      extractInlineAttachmentExcerpt(existingName, existingCT, att.Data),
		}, nil
	}
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return nil, err
	}

	ct := strings.TrimSpace(att.ContentType)
	if ct == "" || ct == "application/octet-stream" {
		detected := mediaType(http.DetectContentType(att.Data))
		if detected != "" {
			ct = detected
		} else {
			ct = "application/octet-stream"
		}
	}
	fileID := uuid.NewString()
	key := "files/" + fileID
	meta := emailAttachmentSourceMeta{
		MailboxID:    m.ID,
		MailboxLabel: m.Label,
		MailboxEmail: m.Email,
		Folder:       folder,
		EmailUID:     email.UID,
		MessageID:    email.MessageID,
		EmailSubject: email.Subject,
		EmailFrom:    email.From,
		EmailDate:    email.Date.UTC().Format(time.RFC3339),
		PartID:       att.PartID,
		SHA256:       sumHex,
	}
	rawMeta, err := marshalJSON(meta)
	if err != nil {
		return nil, err
	}

	ioCtx, cancel := context.WithTimeout(ctx, timeouts.Current().FileIO)
	defer cancel()
	if _, err := h.db.Exec(ioCtx, `INSERT INTO stored_objects
		(id,object_key,filename,content_type,size_bytes,cleanup_after)
		VALUES ($1,$2,$3,$4,$5,clock_timestamp()+interval '5 minutes')`,
		fileID, key, att.Filename, ct, int64(len(att.Data))); err != nil {
		return nil, err
	}
	parseSegments := shouldParseDocumentSegments(att.Filename, ct, int64(len(att.Data)))
	_, err = transaction(ioCtx, h.db, pgx.TxOptions{}, func(tx pgx.Tx) (struct{}, error) {
		var zero struct{}
		if err := tx.QueryRow(ioCtx, "SELECT id FROM stored_objects WHERE id=$1 FOR UPDATE", fileID).Scan(&fileID); err != nil {
			return zero, err
		}
		if _, err := storage.Client.PutObject(ioCtx, storage.bucket, key, bytes.NewReader(att.Data), int64(len(att.Data)),
			minio.PutObjectOptions{ContentType: ct, DisableMultipart: int64(len(att.Data)) <= 5<<20}); err != nil {
			return zero, err
		}
		if _, err := tx.Exec(ioCtx, `INSERT INTO conversation_files
			(object_id,conversation_id,message_id,generated,source_kind,source_meta)
			VALUES ($1,$2,$3,false,'email_attachment',$4)`,
			fileID, h.turn.conversationID, h.turn.AssistantID, rawMeta); err != nil {
			return zero, err
		}
		if parseSegments {
			if err := enqueueAttachmentDocument(ioCtx, tx, fileID); err != nil {
				return zero, err
			}
		}
		_, err := tx.Exec(ioCtx, "UPDATE stored_objects SET cleanup_after=NULL WHERE id=$1", fileID)
		return zero, err
	})
	if err != nil {
		return nil, err
	}
	return &savedEmailAttachment{
		ID:           fileID,
		Name:         att.Filename,
		ContentType:  ct,
		Size:         int64(len(att.Data)),
		EmailUID:     email.UID,
		EmailSubject: email.Subject,
		Excerpt:      extractInlineAttachmentExcerpt(att.Filename, ct, att.Data),
	}, nil
}

func extractInlineAttachmentExcerpt(name, contentType string, data []byte) string {
	ext := strings.ToLower(path.Ext(name))
	if len(data) == 0 {
		return ""
	}
	if strings.HasPrefix(contentType, "text/") || oneOf(ext, ".txt", ".md", ".markdown", ".csv", ".json", ".xml", ".log", ".yaml", ".yml") {
		if utf8.Valid(data) {
			text := strings.TrimSpace(string(data))
			if utf8.RuneCountInString(text) > 3000 {
				text = string([]rune(text)[:3000]) + "\n…（附件内容已截断，完整文件已转存至当前会话）"
			}
			return text
		}
	}
	return ""
}

func (h *turnHarness) planEmailOperation(ctx context.Context, config contextInput, budget modelBudget, question string, mailboxes []accountMailbox, sessionFiles []storedFile) (emailPlan, error) {
	mailboxOptions := make([]object, 0, len(mailboxes))
	for _, m := range mailboxes {
		mailboxOptions = append(mailboxOptions, object{
			"id": m.ID, "label": m.Label, "email": m.Email, "isDefault": m.IsDefault,
		})
	}
	fileOptions := make([]object, 0, len(sessionFiles))
	for _, f := range sessionFiles {
		fileOptions = append(fileOptions, object{
			"id": f.ID, "name": f.Name, "size": f.Size, "sourceKind": f.SourceKind,
		})
	}
	payload := object{
		"question":     question,
		"currentDate":  time.Now().UTC().Format(time.DateOnly),
		"timeZone":     h.turn.timeZone,
		"mailboxes":    mailboxOptions,
		"sessionFiles": fileOptions,
	}
	if h.answers != nil {
		payload["clarificationAnswers"] = h.answers
	}
	rawInput, _ := marshalJSON(payload)

	var plan emailPlan
	callCtx, cancel := timeouts.Reserve(ctx, timeouts.Current().AuxLLM)
	defer cancel()
	input := skillAnalysisInput{
		summaryInput: summaryInput{
			contextInput:    config,
			Content:         string(rawInput),
			MaxOutputTokens: min(1024, budget.OutputReserve),
		},
		Operation: "email_plan",
	}
	valid, err := h.analyzeSkillStage(callCtx, input, &plan, 32<<10, func() bool {
		if plan.Clarify {
			return len(plan.Questions) > 0 && len(plan.Questions) <= 4
		}
		return oneOf(plan.Action,
			"list_folders", "list_emails", "read_emails", "summarize_emails",
			"compose", "reply", "forward",
			"mark_read", "mark_unread", "archive", "delete",
		)
	})
	if err != nil && callCtx.Err() == nil {
		return emailPlan{}, err
	}
	if valid {
		return plan, nil
	}
	return fallbackEmailPlan(question, mailboxes), nil
}

func fallbackEmailPlan(question string, mailboxes []accountMailbox) emailPlan {
	lower := strings.ToLower(question)
	plan := emailPlan{Action: "summarize_emails", Folder: "INBOX", Filter: &emailPlanFilter{}}
	if len(mailboxes) == 1 {
		plan.MailboxID = mailboxes[0].ID
	} else {
		for _, m := range mailboxes {
			if m.IsDefault {
				plan.MailboxID = m.ID
				break
			}
		}
	}
	switch {
	case strings.Contains(question, "文件夹") || strings.Contains(lower, "folder"):
		plan.Action = "list_folders"
	case strings.Contains(question, "列表") || strings.Contains(question, "有哪些邮件") || strings.Contains(question, "查邮件") || strings.Contains(question, "拉取邮件"):
		plan.Action = "list_emails"
	case strings.Contains(question, "附件") || strings.Contains(lower, "attachment"):
		plan.IncludeAttachments = true
	}
	if strings.Contains(question, "未读") || strings.Contains(lower, "unread") {
		plan.Filter.UnreadOnly = true
	}
	return plan
}

func chooseMailboxForPlan(plan emailPlan, mailboxes []accountMailbox) (*accountMailbox, bool) {
	if plan.MailboxID != "" {
		for i := range mailboxes {
			if mailboxes[i].ID == plan.MailboxID {
				return &mailboxes[i], true
			}
		}
	}
	if len(mailboxes) == 1 {
		return &mailboxes[0], true
	}
	for i := range mailboxes {
		if mailboxes[i].IsDefault {
			return &mailboxes[i], true
		}
	}
	return nil, false
}

func parsePlanDate(raw string) *time.Time {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return nil
	}
	t, err := time.Parse(time.DateOnly, raw)
	if err != nil {
		return nil
	}
	utc := t.UTC()
	return &utc
}

func (h *turnHarness) runEmailManagementSkill(ctx context.Context, storage *objectStorage, budget modelBudget, input *chatInput,
	question message, definition pinnedSkill, activation string) error {
	revision, _ := ctx.Value(skillRevisionKey{}).(int64)
	metadata := object{
		"id":         definition.ID,
		"version":    definition.Version,
		"name":       definition.Name,
		"activation": activation,
		"status":     "running",
	}
	if err := h.saveSkill(ctx, metadata, nil, revision); err != nil {
		return err
	}

	settings, err := readEmailSkillSettings(ctx, h.db, false)
	if err != nil {
		return err
	}
	mailboxes, err := listAccountMailboxes(ctx, h.db, h.turn.accountID, true)
	if err != nil {
		return err
	}
	if len(mailboxes) == 0 {
		metadata["status"] = "needs_input"
		_ = h.saveSkill(ctx, metadata, nil, revision)
		h.turn.directReply = "当前账号尚未配置已启用的授权邮箱。请点击左下角账号菜单进入「邮箱管理」，添加并测试连接至少一个邮箱后再使用邮箱管理技能。"
		return nil
	}

	sessionFiles, err := h.sessionConversationFiles(ctx)
	if err != nil {
		return err
	}

	stepPlan := executionStep{key: "skill:email:plan", kind: "skill"}
	if err := recordStep(ctx, h.db, h.turn, stepPlan, "running", "", "", object{"skillStage": "解析邮箱操作意图"}); err != nil {
		return err
	}
	plan, err := h.planEmailOperation(ctx, input.contextInput, budget, question.Content, mailboxes, sessionFiles)
	if err != nil {
		_ = recordStep(ctx, h.db, h.turn, stepPlan, "failed", "EMAIL_PLAN_FAILED", "", object{"skillStage": "解析邮箱操作意图"})
		return err
	}
	_ = recordStep(ctx, h.db, h.turn, stepPlan, "completed", "", "", object{"skillStage": "解析邮箱操作意图", "action": plan.Action})

	buildClarification := func(questions []clarificationQuestion) *turnClarification {
		rootID := h.priorClarify.RootTurnID
		if rootID == "" {
			rootID = h.turn.TurnID
		}
		return &turnClarification{
			RootTurnID: rootID,
			Round:      h.priorClarify.Round + 1,
			Questions:  questions,
		}
	}

	if plan.Clarify && len(plan.Questions) > 0 {
		metadata["status"] = "needs_input"
		_ = h.saveSkill(ctx, metadata, nil, revision)
		h.turn.clarification = buildClarification(plan.Questions)
		return nil
	}

	mailbox, ok := chooseMailboxForPlan(plan, mailboxes)
	if !ok {
		opts := make([]clarificationOption, 0, min(len(mailboxes), 5))
		for i, m := range mailboxes {
			if i >= 5 {
				break
			}
			opts = append(opts, clarificationOption{
				ID:    fmt.Sprintf("mb_%d", i+1),
				Label: fmt.Sprintf("%s (%s)", m.Label, m.Email),
			})
		}
		metadata["status"] = "needs_input"
		_ = h.saveSkill(ctx, metadata, nil, revision)
		h.turn.clarification = buildClarification([]clarificationQuestion{{
			ID:       "mailbox",
			Prompt:   "当前账号绑定了多个邮箱且未设置默认邮箱，请选择本次要操作的邮箱：",
			Options:  opts,
			Required: true,
		}})
		return nil
	}

	cfg, err := h.resolveTurnMailboxConfig(ctx, *mailbox)
	if err != nil {
		return err
	}
	folder := strings.TrimSpace(plan.Folder)
	if folder == "" {
		folder = "INBOX"
	}

	switch plan.Action {
	case "list_folders":
		return h.runEmailListFolders(ctx, input, definition, metadata, revision, *mailbox, cfg)
	case "list_emails":
		return h.runEmailListMessages(ctx, input, definition, metadata, revision, *mailbox, cfg, folder, plan, settings)
	case "read_emails", "summarize_emails":
		return h.runEmailReadAndSummarize(ctx, storage, budget, input, definition, metadata, revision, *mailbox, cfg, folder, plan, settings)
	case "compose", "reply", "forward":
		return h.runEmailBuildComposeDraft(ctx, storage, metadata, revision, *mailbox, mailboxes, sessionFiles, cfg, folder, plan, settings)
	case "mark_read", "mark_unread", "archive", "delete":
		return h.runEmailBuildOrganizeDraft(ctx, metadata, revision, *mailbox, cfg, folder, plan, settings)
	default:
		return h.runEmailListMessages(ctx, input, definition, metadata, revision, *mailbox, cfg, folder, plan, settings)
	}
}

func (h *turnHarness) injectEmailEvidence(input *chatInput, definition pinnedSkill, evidence object) {
	raw, _ := marshalJSON(evidence)
	msg := message{Role: "system", Content: toolContextPrefix + string(raw)}
	// Insert right before the final user message so the model reads it as grounded evidence.
	if len(input.Messages) > 0 {
		last := input.Messages[len(input.Messages)-1]
		input.Messages = append(append([]message{}, input.Messages[:len(input.Messages)-1]...), msg, last)
	} else {
		input.Messages = append(input.Messages, msg)
	}
	input.SkillInstructions = strings.TrimSpace(definition.Instructions)
}

func (h *turnHarness) runEmailListFolders(ctx context.Context, input *chatInput, definition pinnedSkill, metadata object, revision int64, m accountMailbox, cfg mailclient.Config) error {
	step := executionStep{key: "skill:email:folders", kind: "skill"}
	_ = recordStep(ctx, h.db, h.turn, step, "running", "", "", object{"skillStage": "获取邮箱文件夹列表", "mailbox": m.Email})
	callCtx, cancel := timeouts.Reserve(ctx, timeouts.Current().Standard)
	folders, err := mailclient.ListFolders(callCtx, cfg, h.mailDialOpts)
	cancel()
	if err != nil {
		code, msg := classifyMailError("imap", err)
		_ = recordStep(ctx, h.db, h.turn, step, "failed", code, "", object{"skillStage": "获取邮箱文件夹列表"})
		return problem(502, code, msg)
	}
	_ = recordStep(ctx, h.db, h.turn, step, "completed", "", fmt.Sprintf("%d 个文件夹", len(folders)), object{"skillStage": "获取邮箱文件夹列表"})
	h.injectEmailEvidence(input, definition, object{
		"tool":    "email_list_folders",
		"mailbox": object{"label": m.Label, "email": m.Email},
		"folders": folders,
	})
	return h.saveSkill(ctx, metadata, nil, revision)
}

func buildListQuery(folder string, filter *emailPlanFilter, limit int) mailclient.ListQuery {
	q := mailclient.ListQuery{Folder: folder, Limit: limit}
	if filter != nil {
		q.From = filter.From
		q.To = filter.To
		q.Subject = filter.Subject
		q.Query = filter.Query
		q.UnreadOnly = filter.UnreadOnly
		q.Since = parsePlanDate(filter.Since)
		q.Before = parsePlanDate(filter.Before)
	}
	return q
}

func (h *turnHarness) runEmailListMessages(ctx context.Context, input *chatInput, definition pinnedSkill, metadata object, revision int64,
	m accountMailbox, cfg mailclient.Config, folder string, plan emailPlan, settings emailSkillSettings) error {
	limit := min(20, settings.ListLimit)
	if plan.Filter != nil && plan.Filter.Limit > 0 {
		limit = min(plan.Filter.Limit, settings.ListLimit)
	}
	step := executionStep{key: "skill:email:list", kind: "skill"}
	_ = recordStep(ctx, h.db, h.turn, step, "running", "", "", object{"skillStage": "拉取邮件列表", "mailbox": m.Email, "folder": folder})
	callCtx, cancel := timeouts.Reserve(ctx, timeouts.Current().Standard)
	res, err := mailclient.ListMessages(callCtx, cfg, h.mailDialOpts, buildListQuery(folder, plan.Filter, limit))
	cancel()
	if err != nil {
		code, msg := classifyMailError("imap", err)
		_ = recordStep(ctx, h.db, h.turn, step, "failed", code, "", object{"skillStage": "拉取邮件列表"})
		return problem(502, code, msg)
	}
	_ = recordStep(ctx, h.db, h.turn, step, "completed", "", fmt.Sprintf("命中 %d 封，返回 %d 封", res.TotalMatch, len(res.Messages)), object{"skillStage": "拉取邮件列表"})
	h.injectEmailEvidence(input, definition, object{
		"tool":       "email_list_messages",
		"mailbox":    object{"label": m.Label, "email": m.Email},
		"folder":     res.Folder,
		"totalMatch": res.TotalMatch,
		"limit":      limit,
		"messages":   res.Messages,
	})
	return h.saveSkill(ctx, metadata, nil, revision)
}

func (h *turnHarness) runEmailReadAndSummarize(ctx context.Context, storage *objectStorage, budget modelBudget, input *chatInput,
	definition pinnedSkill, metadata object, revision int64, m accountMailbox, cfg mailclient.Config, folder string, plan emailPlan, settings emailSkillSettings) error {
	var targetUIDs []uint32
	totalMatch := 0
	resolvedFolder := folder

	if plan.Filter != nil && len(plan.Filter.UIDs) > 0 {
		for _, uid := range plan.Filter.UIDs {
			if len(targetUIDs) >= settings.MaxTotalReadLimit {
				break
			}
			targetUIDs = append(targetUIDs, uid)
		}
		totalMatch = len(plan.Filter.UIDs)
	} else {
		requested := settings.MaxTotalReadLimit
		if plan.Filter != nil && plan.Filter.Limit > 0 {
			requested = min(plan.Filter.Limit, settings.MaxTotalReadLimit)
		}
		step := executionStep{key: "skill:email:search", kind: "skill"}
		_ = recordStep(ctx, h.db, h.turn, step, "running", "", "", object{"skillStage": "检索待总结邮件", "mailbox": m.Email, "folder": folder})
		callCtx, cancel := timeouts.Reserve(ctx, timeouts.Current().Standard)
		res, err := mailclient.ListMessages(callCtx, cfg, h.mailDialOpts, buildListQuery(folder, plan.Filter, requested))
		cancel()
		if err != nil {
			code, msg := classifyMailError("imap", err)
			_ = recordStep(ctx, h.db, h.turn, step, "failed", code, "", object{"skillStage": "检索待总结邮件"})
			return problem(502, code, msg)
		}
		resolvedFolder = res.Folder
		totalMatch = res.TotalMatch
		for _, item := range res.Messages {
			targetUIDs = append(targetUIDs, item.UID)
		}
		_ = recordStep(ctx, h.db, h.turn, step, "completed", "", fmt.Sprintf("命中 %d 封，计划读取 %d 封", totalMatch, len(targetUIDs)), object{"skillStage": "检索待总结邮件"})
	}

	if len(targetUIDs) == 0 {
		h.injectEmailEvidence(input, definition, object{
			"tool":       "email_summarize",
			"mailbox":    object{"label": m.Label, "email": m.Email},
			"folder":     resolvedFolder,
			"totalMatch": 0,
			"messages":   []any{},
		})
		return h.saveSkill(ctx, metadata, nil, revision)
	}

	batchSize := max(1, settings.BatchReadLimit)
	totalToRead := len(targetUIDs)
	savedAttachments := make([]savedEmailAttachment, 0)
	maxAttachBytes := settings.maxAttachmentBytes()

	// Case 1: Single-batch direct read (<= batchReadLimit, default 10).
	if totalToRead <= batchSize {
		step := executionStep{key: "skill:email:fetch:1", kind: "skill"}
		_ = recordStep(ctx, h.db, h.turn, step, "running", "", fmt.Sprintf("读取 %d 封邮件", totalToRead), object{"skillStage": "读取邮件正文与附件"})
		callCtx, cancel := timeouts.Reserve(ctx, timeouts.Current().Standard)
		details, err := mailclient.FetchMessages(callCtx, cfg, h.mailDialOpts, resolvedFolder, targetUIDs, plan.IncludeAttachments, maxAttachBytes)
		cancel()
		if err != nil {
			code, msg := classifyMailError("imap", err)
			_ = recordStep(ctx, h.db, h.turn, step, "failed", code, "", object{"skillStage": "读取邮件正文与附件"})
			return problem(502, code, msg)
		}
		evidenceEmails := make([]object, 0, len(details))
		for _, d := range details {
			attNotes := make([]object, 0, len(d.Attachments))
			for _, att := range d.Attachments {
				if plan.IncludeAttachments && len(att.Data) > 0 {
					saved, saveErr := h.saveEmailAttachmentToConversation(ctx, storage, m, resolvedFolder, d, att, maxAttachBytes)
					if saveErr == nil && saved != nil {
						savedAttachments = append(savedAttachments, *saved)
						attNotes = append(attNotes, object{
							"id": saved.ID, "name": saved.Name, "size": saved.Size, "savedToConversation": true, "excerpt": saved.Excerpt,
						})
						continue
					}
				}
				attNotes = append(attNotes, object{
					"name": att.Filename, "size": att.Size, "contentType": att.ContentType, "truncated": att.Truncated,
				})
			}
			evidenceEmails = append(evidenceEmails, object{
				"uid": d.UID, "subject": d.Subject, "from": d.From, "to": d.To, "cc": d.Cc,
				"date": d.Date.UTC().Format(time.RFC3339), "seen": d.Seen, "body": d.Body,
				"truncated": d.Truncated, "attachments": attNotes,
			})
		}
		_ = recordStep(ctx, h.db, h.turn, step, "completed", "", fmt.Sprintf("已读取 %d 封邮件", len(details)), object{"skillStage": "读取邮件正文与附件"})
		if len(savedAttachments) > 0 {
			metadata["savedAttachments"] = savedAttachments
		}
		h.injectEmailEvidence(input, definition, object{
			"tool":             "email_read_single_batch",
			"mailbox":          object{"label": m.Label, "email": m.Email},
			"folder":           resolvedFolder,
			"totalMatch":       totalMatch,
			"readCount":        len(details),
			"summaryFocus":     plan.SummaryFocus,
			"emails":           evidenceEmails,
			"savedAttachments": savedAttachments,
		})
		return h.saveSkill(ctx, metadata, nil, revision)
	}

	// Case 2: Multi-stage batched read + Map-Reduce synthesis (> batchReadLimit, e.g. 20 emails in 2 batches of 10).
	totalBatches := (totalToRead + batchSize - 1) / batchSize
	batchResults := make([]object, 0, totalBatches)
	readSoFar := 0
	stoppedEarly := false

	for batchIndex := 0; batchIndex < totalBatches; batchIndex++ {
		if ctx.Err() != nil {
			stoppedEarly = true
			break
		}
		if deadline, ok := ctx.Deadline(); ok && time.Until(deadline) < 2*timeouts.Current().Control {
			stoppedEarly = true
			break
		}
		start := batchIndex * batchSize
		end := min(start+batchSize, totalToRead)
		chunkUIDs := targetUIDs[start:end]
		stageLabel := fmt.Sprintf("分阶段读取与整理（第 %d/%d 批，%d–%d / %d 封）", batchIndex+1, totalBatches, start+1, end, totalToRead)
		step := executionStep{key: fmt.Sprintf("skill:email:batch:%d", batchIndex+1), kind: "skill"}
		_ = recordStep(ctx, h.db, h.turn, step, "running", "", stageLabel, object{
			"skillStage": stageLabel, "batch": batchIndex + 1, "totalBatches": totalBatches,
		})

		fetchCtx, fetchCancel := timeouts.Reserve(ctx, timeouts.Current().Standard)
		details, err := mailclient.FetchMessages(fetchCtx, cfg, h.mailDialOpts, resolvedFolder, chunkUIDs, plan.IncludeAttachments, maxAttachBytes)
		fetchCancel()
		if err != nil {
			code, msg := classifyMailError("imap", err)
			_ = recordStep(ctx, h.db, h.turn, step, "failed", code, "", object{"skillStage": stageLabel})
			if batchIndex == 0 {
				return problem(502, code, msg)
			}
			stoppedEarly = true
			break
		}
		readSoFar += len(details)

		chunkPayload := make([]object, 0, len(details))
		for _, d := range details {
			attNotes := make([]object, 0, len(d.Attachments))
			for _, att := range d.Attachments {
				if plan.IncludeAttachments && len(att.Data) > 0 {
					saved, saveErr := h.saveEmailAttachmentToConversation(ctx, storage, m, resolvedFolder, d, att, maxAttachBytes)
					if saveErr == nil && saved != nil {
						savedAttachments = append(savedAttachments, *saved)
						attNotes = append(attNotes, object{"name": saved.Name, "excerpt": saved.Excerpt})
						continue
					}
				}
				attNotes = append(attNotes, object{"name": att.Filename, "size": att.Size})
			}
			bodyExcerpt := d.Body
			if utf8.RuneCountInString(bodyExcerpt) > 4000 {
				bodyExcerpt = string([]rune(bodyExcerpt)[:4000]) + "…（单封正文已截断）"
			}
			chunkPayload = append(chunkPayload, object{
				"uid": d.UID, "subject": d.Subject, "from": d.From,
				"date": d.Date.UTC().Format(time.RFC3339), "body": bodyExcerpt, "attachments": attNotes,
			})
		}

		// Map stage: ask runtime for structured batch summary.
		mapInputRaw, _ := marshalJSON(object{
			"batchIndex":   batchIndex + 1,
			"totalBatches": totalBatches,
			"summaryFocus": plan.SummaryFocus,
			"emails":       chunkPayload,
		})
		var batchSum emailBatchSummary
		sumCtx, sumCancel := timeouts.Reserve(ctx, timeouts.Current().AuxLLM)
		valid, sumErr := h.analyzeSkillStage(sumCtx, skillAnalysisInput{
			summaryInput: summaryInput{
				contextInput:    input.contextInput,
				Content:         string(mapInputRaw),
				MaxOutputTokens: min(2048, budget.OutputReserve),
			},
			Operation: "email_batch_summary",
		}, &batchSum, 64<<10, func() bool {
			return batchSum.BatchOverview != "" && len(batchSum.Items) > 0
		})
		sumCancel()

		if sumErr == nil && valid {
			batchResults = append(batchResults, object{
				"batch":   batchIndex + 1,
				"range":   fmt.Sprintf("%d-%d", start+1, end),
				"summary": batchSum,
			})
		} else {
			// Deterministic fallback summary if auxiliary model fails for this batch.
			fallbackItems := make([]object, 0, len(details))
			for _, d := range details {
				snippet := d.Body
				if utf8.RuneCountInString(snippet) > 300 {
					snippet = string([]rune(snippet)[:300]) + "…"
				}
				fallbackItems = append(fallbackItems, object{
					"uid": d.UID, "subject": d.Subject, "from": d.From,
					"date": d.Date.UTC().Format(time.RFC3339), "snippet": snippet,
				})
			}
			batchResults = append(batchResults, object{
				"batch":         batchIndex + 1,
				"range":         fmt.Sprintf("%d-%d", start+1, end),
				"fallbackItems": fallbackItems,
			})
		}
		_ = recordStep(ctx, h.db, h.turn, step, "completed", "", fmt.Sprintf("完成第 %d/%d 批（%d 封）", batchIndex+1, totalBatches, len(details)), object{
			"skillStage": stageLabel, "batch": batchIndex + 1, "totalBatches": totalBatches,
		})
	}

	if stoppedEarly || totalMatch > readSoFar {
		metadata["status"] = "partial"
	}
	metadata["coverage"] = object{
		"totalMatch":        totalMatch,
		"readCount":         readSoFar,
		"batchReadLimit":    batchSize,
		"maxTotalReadLimit": settings.MaxTotalReadLimit,
		"batchesCompleted":  len(batchResults),
		"totalBatches":      totalBatches,
		"stoppedEarly":      stoppedEarly,
	}
	if len(savedAttachments) > 0 {
		metadata["savedAttachments"] = savedAttachments
	}

	h.injectEmailEvidence(input, definition, object{
		"tool":              "email_batched_summary",
		"mailbox":           object{"label": m.Label, "email": m.Email},
		"folder":            resolvedFolder,
		"totalMatch":        totalMatch,
		"readCount":         readSoFar,
		"batchReadLimit":    batchSize,
		"maxTotalReadLimit": settings.MaxTotalReadLimit,
		"batchesCompleted":  len(batchResults),
		"totalBatches":      totalBatches,
		"stoppedEarly":      stoppedEarly,
		"summaryFocus":      plan.SummaryFocus,
		"batches":           batchResults,
		"savedAttachments":  savedAttachments,
	})
	return h.saveSkill(ctx, metadata, nil, revision)
}

func (h *turnHarness) runEmailBuildComposeDraft(ctx context.Context, storage *objectStorage, metadata object, revision int64,
	m accountMailbox, allMailboxes []accountMailbox, sessionFiles []storedFile, cfg mailclient.Config, folder string, plan emailPlan, settings emailSkillSettings) error {
	compose := emailComposePayload{
		Mode:            plan.Action,
		MailboxID:       m.ID,
		MailboxLabel:    m.Label,
		FromEmail:       m.Email,
		MaxAttachmentMB: settings.MaxAttachmentMB,
	}
	if plan.Compose != nil {
		for _, addr := range plan.Compose.To {
			if norm := mailclient.NormalizeEmail(addr); norm != "" && !slices.Contains(compose.To, norm) {
				compose.To = append(compose.To, norm)
			}
		}
		for _, addr := range plan.Compose.Cc {
			if norm := mailclient.NormalizeEmail(addr); norm != "" && !slices.Contains(compose.Cc, norm) {
				compose.Cc = append(compose.Cc, norm)
			}
		}
		for _, addr := range plan.Compose.Bcc {
			if norm := mailclient.NormalizeEmail(addr); norm != "" && !slices.Contains(compose.Bcc, norm) {
				compose.Bcc = append(compose.Bcc, norm)
			}
		}
		compose.Subject = strings.TrimSpace(plan.Compose.Subject)
		compose.Body = plan.Compose.Body
	}

	// For reply / forward, fetch the referenced original email to attach threading headers & quote.
	if plan.Action == "reply" || plan.Action == "forward" {
		step := executionStep{key: "skill:email:source", kind: "skill"}
		_ = recordStep(ctx, h.db, h.turn, step, "running", "", "", object{"skillStage": "核对原邮件信息"})
		var targetUID uint32
		if plan.Compose != nil {
			if plan.Action == "reply" {
				targetUID = plan.Compose.ReplyToUID
			} else {
				targetUID = plan.Compose.ForwardUID
			}
		}
		resolvedFolder := folder
		if targetUID == 0 {
			listCtx, listCancel := timeouts.Reserve(ctx, timeouts.Current().Standard)
			res, err := mailclient.ListMessages(listCtx, cfg, h.mailDialOpts, buildListQuery(folder, plan.Filter, 5))
			listCancel()
			if err != nil {
				code, msg := classifyMailError("imap", err)
				_ = recordStep(ctx, h.db, h.turn, step, "failed", code, "", object{"skillStage": "核对原邮件信息"})
				return problem(502, code, msg)
			}
			resolvedFolder = res.Folder
			if len(res.Messages) > 0 {
				targetUID = res.Messages[0].UID
			}
		}
		if targetUID > 0 {
			includeOrigAtt := plan.Action == "forward" && (plan.Compose == nil || plan.Compose.IncludeOriginalAttachments)
			fetchCtx, fetchCancel := timeouts.Reserve(ctx, timeouts.Current().Standard)
			details, err := mailclient.FetchMessages(fetchCtx, cfg, h.mailDialOpts, resolvedFolder, []uint32{targetUID}, includeOrigAtt, settings.maxAttachmentBytes())
			fetchCancel()
			if err == nil && len(details) > 0 {
				orig := details[0]
				compose.SourceFolder = resolvedFolder
				compose.SourceSubject = orig.Subject
				compose.SourceFrom = orig.From
				if plan.Action == "reply" {
					compose.ReplyToUID = orig.UID
					compose.InReplyTo = orig.MessageID
					compose.References = append(append([]string{}, orig.References...), orig.MessageID)
					if len(compose.To) == 0 {
						replyTarget := orig.ReplyTo
						if replyTarget == "" {
							replyTarget = orig.From
						}
						if norm := extractEmailAddress(replyTarget); norm != "" {
							compose.To = []string{norm}
						}
					}
					if compose.Subject == "" {
						if strings.HasPrefix(strings.ToLower(orig.Subject), "re:") {
							compose.Subject = orig.Subject
						} else {
							compose.Subject = "Re: " + orig.Subject
						}
					}
					quote := fmt.Sprintf("\n\n--- 原始邮件 ---\n发件人: %s\n时间: %s\n主题: %s\n\n%s",
						orig.From, orig.Date.UTC().Format("2006-01-02 15:04"), orig.Subject, orig.Body)
					if !strings.Contains(compose.Body, "--- 原始邮件 ---") {
						compose.Body = strings.TrimSpace(compose.Body) + quote
					}
				} else {
					compose.ForwardUID = orig.UID
					if compose.Subject == "" {
						if strings.HasPrefix(strings.ToLower(orig.Subject), "fwd:") || strings.HasPrefix(strings.ToLower(orig.Subject), "fw:") {
							compose.Subject = orig.Subject
						} else {
							compose.Subject = "Fwd: " + orig.Subject
						}
					}
					quote := fmt.Sprintf("\n\n---------- 转发邮件 ----------\n发件人: %s\n时间: %s\n主题: %s\n\n%s",
						orig.From, orig.Date.UTC().Format("2006-01-02 15:04"), orig.Subject, orig.Body)
					if !strings.Contains(compose.Body, "---------- 转发邮件 ----------") {
						compose.Body = strings.TrimSpace(compose.Body) + quote
					}
					if includeOrigAtt {
						for _, att := range orig.Attachments {
							saved, saveErr := h.saveEmailAttachmentToConversation(ctx, storage, m, resolvedFolder, orig, att, settings.maxAttachmentBytes())
							if saveErr == nil && saved != nil {
								compose.Attachments = append(compose.Attachments, emailDraftAttachment{
									ID: saved.ID, Name: saved.Name, Size: saved.Size, SourceKind: "email_attachment",
								})
								sessionFiles = append(sessionFiles, storedFile{
									ID: saved.ID, Name: saved.Name, ContentType: saved.ContentType, Size: saved.Size, SourceKind: "email_attachment",
								})
							}
						}
					}
				}
			}
		}
		_ = recordStep(ctx, h.db, h.turn, step, "completed", "", "", object{"skillStage": "核对原邮件信息"})
	}

	// Build available conversation files & pre-selected attachments.
	fileByID := make(map[string]storedFile, len(sessionFiles))
	availAtts := make([]emailDraftAttachment, 0, len(sessionFiles))
	seenAvail := map[string]bool{}
	for _, f := range sessionFiles {
		fileByID[f.ID] = f
		if !seenAvail[f.ID] {
			seenAvail[f.ID] = true
			availAtts = append(availAtts, emailDraftAttachment{
				ID: f.ID, Name: f.Name, Size: f.Size, SourceKind: f.SourceKind,
			})
		}
	}
	compose.AvailableAttachments = availAtts
	if plan.Compose != nil {
		for _, aid := range plan.Compose.AttachmentIDs {
			if f, exists := fileByID[aid]; exists {
				if !slices.ContainsFunc(compose.Attachments, func(a emailDraftAttachment) bool { return a.ID == f.ID }) {
					compose.Attachments = append(compose.Attachments, emailDraftAttachment{
						ID: f.ID, Name: f.Name, Size: f.Size, SourceKind: f.SourceKind,
					})
				}
			}
		}
	}

	mbOpts := make([]emailDraftMailboxOption, 0, len(allMailboxes))
	for _, item := range allMailboxes {
		mbOpts = append(mbOpts, emailDraftMailboxOption{ID: item.ID, Label: item.Label, Email: item.Email})
	}
	compose.AvailableMailboxes = mbOpts

	draftID := uuid.NewString()
	rawDraft, _ := marshalJSON(compose)
	pub := object{
		"draftId":   draftID,
		"kind":      emailDraftKindCompose,
		"status":    "pending",
		"mailboxId": m.ID,
		"draft":     rawDraft,
	}
	h.turn.stagedEmailDraft = &stagedEmailDraft{
		id:        draftID,
		mailboxID: m.ID,
		kind:      emailDraftKindCompose,
		payload:   compose,
		public:    pub,
	}
	metadata["status"] = "completed"
	if err := h.saveSkill(ctx, metadata, nil, revision); err != nil {
		return err
	}
	modeLabel := "发送邮件"
	if plan.Action == "reply" {
		modeLabel = "回复邮件"
	} else if plan.Action == "forward" {
		modeLabel = "转发邮件"
	}
	h.turn.directReply = fmt.Sprintf("已为你准备好%s草稿卡片（发件邮箱：%s · %s）。请核对或直接修改收件人、主题、正文与附件后点击「确认发送」。", modeLabel, m.Label, m.Email)
	return nil
}

func (h *turnHarness) runEmailBuildOrganizeDraft(ctx context.Context, metadata object, revision int64,
	m accountMailbox, cfg mailclient.Config, folder string, plan emailPlan, settings emailSkillSettings) error {
	step := executionStep{key: "skill:email:organize:lookup", kind: "skill"}
	_ = recordStep(ctx, h.db, h.turn, step, "running", "", "", object{"skillStage": "核对待整理邮件清单"})

	callCtx, cancel := timeouts.Reserve(ctx, timeouts.Current().Standard)
	folders, err := mailclient.ListFolders(callCtx, cfg, h.mailDialOpts)
	if err != nil {
		cancel()
		code, msg := classifyMailError("imap", err)
		_ = recordStep(ctx, h.db, h.turn, step, "failed", code, "", object{"skillStage": "核对待整理邮件清单"})
		return problem(502, code, msg)
	}
	var summaries []mailclient.MessageSummary
	resolvedFolder := folder
	if plan.Filter != nil && len(plan.Filter.UIDs) > 0 {
		details, err := mailclient.FetchMessages(callCtx, cfg, h.mailDialOpts, folder, plan.Filter.UIDs, false, 0)
		if err != nil {
			cancel()
			code, msg := classifyMailError("imap", err)
			_ = recordStep(ctx, h.db, h.turn, step, "failed", code, "", object{"skillStage": "核对待整理邮件清单"})
			return problem(502, code, msg)
		}
		for _, d := range details {
			resolvedFolder = d.Folder
			summaries = append(summaries, d.MessageSummary)
		}
	} else {
		limit := min(20, settings.ListLimit)
		if plan.Filter != nil && plan.Filter.Limit > 0 {
			limit = min(plan.Filter.Limit, settings.ListLimit)
		}
		res, err := mailclient.ListMessages(callCtx, cfg, h.mailDialOpts, buildListQuery(folder, plan.Filter, limit))
		if err != nil {
			cancel()
			code, msg := classifyMailError("imap", err)
			_ = recordStep(ctx, h.db, h.turn, step, "failed", code, "", object{"skillStage": "核对待整理邮件清单"})
			return problem(502, code, msg)
		}
		resolvedFolder = res.Folder
		summaries = res.Messages
	}
	cancel()

	if len(summaries) == 0 {
		_ = recordStep(ctx, h.db, h.turn, step, "completed", "", "未找到匹配的邮件", object{"skillStage": "核对待整理邮件清单"})
		metadata["status"] = "completed"
		_ = h.saveSkill(ctx, metadata, nil, revision)
		h.turn.directReply = fmt.Sprintf("在「%s（%s）」的 %s 文件夹中没有找到符合条件的邮件，未生成操作卡片。", m.Label, m.Email, resolvedFolder)
		return nil
	}

	items := make([]emailOrganizeItem, 0, len(summaries))
	uids := make([]uint32, 0, len(summaries))
	for _, s := range summaries {
		items = append(items, emailOrganizeItem{
			UID:     s.UID,
			Subject: s.Subject,
			From:    s.From,
			Date:    s.Date.UTC().Format(time.RFC3339),
			Seen:    s.Seen,
		})
		uids = append(uids, s.UID)
	}

	targetFolder := strings.TrimSpace(plan.TargetFolder)
	permanent := false
	if plan.Action == "archive" {
		var archive string
		for _, f := range folders {
			if (targetFolder == "" && f.Role == "archive") || strings.EqualFold(f.Name, targetFolder) {
				archive = f.Name
				break
			}
		}
		if archive == "" || strings.EqualFold(archive, resolvedFolder) {
			return problem(422, "EMAIL_ARCHIVE_FOLDER_UNAVAILABLE", "请选择不同于当前文件夹的有效归档目录。")
		}
		targetFolder = archive
	}
	if plan.Action == "delete" {
		trash := ""
		for _, f := range folders {
			if f.Role == "trash" {
				trash = f.Name
				break
			}
		}
		if trash != "" && !strings.EqualFold(trash, resolvedFolder) {
			targetFolder = trash
		} else {
			permanent = true
		}
	}

	org := emailOrganizePayload{
		Action:          plan.Action,
		MailboxID:       m.ID,
		MailboxLabel:    m.Label,
		MailboxEmail:    m.Email,
		Folder:          resolvedFolder,
		UIDValidity:     summaries[0].UIDValidity,
		MailboxRevision: m.Revision,
		TargetFolder:    targetFolder,
		Permanent:       permanent,
		Items:           items,
		SelectedUIDs:    uids,
	}
	draftID := uuid.NewString()
	rawDraft, _ := marshalJSON(org)
	pub := object{
		"draftId":   draftID,
		"kind":      emailDraftKindOrganize,
		"status":    "pending",
		"mailboxId": m.ID,
		"draft":     rawDraft,
	}
	h.turn.stagedEmailDraft = &stagedEmailDraft{
		id:        draftID,
		mailboxID: m.ID,
		kind:      emailDraftKindOrganize,
		payload:   org,
		public:    pub,
	}
	_ = recordStep(ctx, h.db, h.turn, step, "completed", "", fmt.Sprintf("匹配 %d 封待确认邮件", len(items)), object{"skillStage": "核对待整理邮件清单"})
	metadata["status"] = "completed"
	if err := h.saveSkill(ctx, metadata, nil, revision); err != nil {
		return err
	}
	actionText := map[string]string{
		"mark_read":   "标记为已读",
		"mark_unread": "标记为未读",
		"archive":     "归档",
		"delete":      "删除",
	}[plan.Action]
	if plan.Action == "delete" && !permanent && targetFolder != "" {
		actionText = fmt.Sprintf("移至「%s」", targetFolder)
	} else if plan.Action == "delete" && permanent {
		actionText = "彻底删除（不可恢复）"
	}
	h.turn.directReply = fmt.Sprintf("已在「%s（%s）」中匹配到 %d 封邮件，拟执行「%s」。请在下方确认卡片中核对并勾选邮件后点击确认执行。", m.Label, m.Email, len(items), actionText)
	return nil
}

func extractEmailAddress(raw string) string {
	raw = strings.TrimSpace(raw)
	if start := strings.LastIndex(raw, "<"); start >= 0 {
		if end := strings.Index(raw[start+1:], ">"); end >= 0 {
			if norm := mailclient.NormalizeEmail(raw[start+1 : start+1+end]); norm != "" {
				return norm
			}
		}
	}
	return mailclient.NormalizeEmail(raw)
}
