package backend

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/minio/minio-go/v7"
	"github.com/yuin/goldmark/ast"
	"github.com/yuin/goldmark/text"
	"personal-agent/backend-go/internal/skills"

	"personal-agent/backend-go/internal/timeouts"
)

const exportAllowance = 75 * time.Second
const maxExportBytes = 50 << 20
const maxWorkbookPayload = 2 << 20
const exportDescriptionPrefix = "File description: "
const exportFileReady = "文件已生成。"
const exportDocumentReady = "文档已生成，可下载查看。"
const maxExportDescriptionLength = 240
const exportDescriptionAllowance = len(exportDescriptionPrefix) + maxExportDescriptionLength*4 + len("\r\n\r\n")

var (
	exportUnavailable       = problem(422, "EXPORT_FORMAT_UNAVAILABLE", "当前无法生成这种文件格式。")
	exportSourceUnavailable = problem(422, "EXPORT_SOURCE_UNAVAILABLE", "无法验证原回复及其来源。请根据当前可用资料重新生成。")
	exportTooLarge          = problem(422, "EXPORT_TOO_LARGE", "导出内容超出上限，请缩小范围后重试。")
	exportFailed            = problem(502, "EXPORT_FAILED", "未能生成文件，请重试。")
	exportFormatRequired    = problem(422, "EXPORT_FORMAT_REQUIRED", "请选择 Markdown、Word、PDF 或 Excel 文件格式。")
)

type documentExport struct {
	Format          string            `json:"format"`
	SourceMessageID string            `json:"sourceMessageId,omitempty"`
	Table           *exportTableRange `json:"table,omitempty"`
	Compose         bool              `json:"compose,omitempty"`
	TableFileID     string            `json:"tableFileId,omitempty"`
	workbook        string
	document        *generatedDocument
}

type generatedDocument struct {
	body        string
	description string
}

type exportTableRange struct {
	Attachment  int    `json:"attachment"`
	Sheet       string `json:"sheet,omitempty"`
	FirstRow    int    `json:"firstRow,omitempty"`
	LastRow     int    `json:"lastRow,omitempty"`
	FirstColumn int    `json:"firstColumn,omitempty"`
	LastColumn  int    `json:"lastColumn,omitempty"`
}

func (r exportTableRange) valid() bool {
	return r.Attachment > 0 && len(r.Sheet) <= 128 &&
		((r.FirstRow == 0 && r.LastRow == 0) || (r.FirstRow > 0 && r.LastRow >= r.FirstRow && r.LastRow <= 1048576)) &&
		((r.FirstColumn == 0 && r.LastColumn == 0) || (r.FirstColumn > 0 && r.LastColumn >= r.FirstColumn && r.LastColumn <= 16384))
}

type exportResult struct {
	Format string    `json:"format"`
	Status string    `json:"status"`
	Error  *apiError `json:"error,omitempty"`
}

type exportArtifact struct {
	File        storedFile
	ContentHash [32]byte
	Revision    int64
}

var exportTypes = map[string]struct{ extension, mime string }{
	"markdown": {"md", "text/markdown; charset=utf-8"},
	"docx":     {"docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"},
	"pdf":      {"pdf", "application/pdf"},
	"xlsx":     {"xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"},
}

const publicArtifactsSQL = `(SELECT jsonb_agg(jsonb_build_object('id',o.id,'name',o.filename,
	'format',COALESCE(p.format,t.export_result->>'format'),'contentType',o.content_type,'size',o.size_bytes))
	FROM conversation_files f JOIN stored_objects o ON o.id=f.object_id LEFT JOIN agent_artifacts p ON p.object_id=o.id
	WHERE f.conversation_id=m.conversation_id AND f.generated AND (f.message_id=m.id OR f.object_id=t.agent_adopted_artifact_id))`

func exportFormatConfigured(format string) bool {
	_, known := exportTypes[format]
	return known && (!oneOf(format, "docx", "pdf") || os.Getenv("DOCUMENT_RENDER_SOCKET") != "")
}

func parseDocumentExport(raw any) (*documentExport, error) {
	fields, ok := raw.(map[string]any)
	if !ok || !allowedFields(fields, "format", "sourceMessageId", "table") {
		return nil, conversationInvalid
	}
	format := textValue(fields["format"])
	if _, known := exportTypes[format]; !known {
		return nil, exportUnavailable
	}
	plan := &documentExport{Format: format}
	if value, present := fields["sourceMessageId"]; present {
		plan.SourceMessageID = strings.ToLower(textValue(value))
		if !uuidPattern.MatchString(plan.SourceMessageID) {
			return nil, conversationInvalid
		}
	}
	if value, present := fields["table"]; present {
		data, err := json.Marshal(value)
		decoder := json.NewDecoder(bytes.NewReader(data))
		decoder.DisallowUnknownFields()
		if format != "xlsx" || err != nil || decoder.Decode(&plan.Table) != nil || plan.Table == nil || !plan.Table.valid() {
			return nil, conversationInvalid
		}
	}
	return plan, nil
}

func sameExport(a, b *documentExport) bool {
	if a == nil || b == nil {
		return a == b
	}
	if a.Format != b.Format || a.SourceMessageID != b.SourceMessageID {
		return false
	}
	if a.Table == nil || b.Table == nil {
		return a.Table == b.Table
	}
	return *a.Table == *b.Table
}

// The historical context can include earlier assistant replies and compressed history.
// Check the conservative set of prior dependencies, including attachment IDs kept after deletion.
func exportEvidenceAvailable(ctx context.Context, db database, conversationID string, through int64) (bool, error) {
	var available bool
	err := db.QueryRow(ctx, `SELECT NOT EXISTS (
		SELECT 1 FROM conversation_turns prior JOIN conversation_messages u ON u.id=prior.user_message_id
		WHERE prior.conversation_id=$1 AND prior.status IN ('completed','generating') AND u.position<=$2
		  AND (prior.skill_evidence_invalid OR EXISTS (
		    SELECT 1 FROM unnest(prior.attachment_ids || prior.skill_attachment_ids) a(id)
		    WHERE NOT EXISTS (SELECT 1 FROM conversation_files f WHERE f.conversation_id=$1 AND f.object_id=a.id AND NOT f.generated)
		  ))
	) AND NOT EXISTS (
		SELECT 1 FROM task_run_deliveries d WHERE d.destination_id=$1 AND d.status='delivered' AND d.position<=$2
	)`, conversationID, through).Scan(&available)
	return available, err
}

// Record a conservative provenance manifest. Historical turns and summaries can
// contribute evidence even when the current model request holds only excerpts.
func recordAnswerSources(ctx context.Context, tx pgx.Tx, t *turn) error {
	_, err := tx.Exec(ctx, `WITH prior AS (
        SELECT p.id,p.attachment_ids,p.skill_attachment_ids,p.skill_evidence_invalid
        FROM conversation_turns p JOIN conversation_messages u ON u.id=p.user_message_id
        WHERE p.conversation_id=$2 AND (p.status='completed' OR p.id=$1)
          AND u.position<=(SELECT position FROM conversation_messages WHERE id=$3)
    )
    UPDATE conversation_turns SET answer_sources=jsonb_build_object(
        'attachments', ARRAY(SELECT DISTINCT a.id FROM prior p
            CROSS JOIN LATERAL unnest(p.attachment_ids || p.skill_attachment_ids) a(id)),
        'snapshots', ARRAY(SELECT DISTINCT w.snapshot_id FROM prior p
            JOIN conversation_web_submissions w ON w.turn_id=p.id),
        'unverifiable', EXISTS (SELECT 1 FROM prior WHERE skill_evidence_invalid) OR EXISTS (
            SELECT 1 FROM task_run_deliveries d WHERE d.destination_id=$2 AND d.status='delivered'
              AND d.position<=(SELECT position FROM conversation_messages WHERE id=$3))
    ) WHERE id=$1`, t.TurnID, t.conversationID, t.UserID)
	return err
}

func recordedExportEvidenceAvailable(ctx context.Context, db database, turnID, conversationID string, position int64) (bool, error) {
	var available *bool
	err := db.QueryRow(ctx, `SELECT CASE WHEN answer_sources IS NOT NULL THEN
      NOT (answer_sources->>'unverifiable')::boolean AND NOT skill_evidence_invalid
      AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements_text(answer_sources->'attachments') a(id)
        WHERE NOT EXISTS (SELECT 1 FROM conversation_files f WHERE f.conversation_id=$2 AND f.object_id=a.id::uuid AND NOT f.generated))
      AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements_text(answer_sources->'snapshots') a(id)
        WHERE NOT EXISTS (SELECT 1 FROM conversation_web_snapshots s WHERE s.conversation_id=$2 AND s.id=a.id::uuid))
      END FROM conversation_turns WHERE id=$1`, turnID, conversationID).Scan(&available)
	if err != nil {
		return false, err
	}
	if available != nil {
		return *available, nil
	}
	return exportEvidenceAvailable(ctx, db, conversationID, position)
}

func readExportSource(ctx context.Context, db database, conversationID, accountID, sourceID, beforeID string) (string, error) {
	var content, turnID string
	var draft *skillDraft
	var position int64
	err := db.QueryRow(ctx, `SELECT COALESCE(t.export_body,m.content),m.position,t.id,t.skill->'draft'
		FROM conversation_messages m JOIN conversation_turns t ON t.assistant_message_id=m.id AND t.id=m.turn_id AND t.conversation_id=m.conversation_id
		JOIN conversations c ON c.id=m.conversation_id
		WHERE m.id=$1 AND c.id=$2 AND c.account_id=$3 AND m.role='assistant' AND t.status='completed'
        AND COALESCE(t.export_plan->>'sourceMessageId','')='' AND COALESCE(t.skill->>'status','')<>'needs_input'
        AND (COALESCE(t.export_plan->>'format','')<>'xlsx' OR m.content<>'文件已生成。')
		AND ($4='' OR m.position<(SELECT position FROM conversation_messages WHERE id=NULLIF($4,'')::uuid AND conversation_id=$2))`,
		sourceID, conversationID, accountID, beforeID).Scan(&content, &position, &turnID, &draft)
	if errors.Is(err, pgx.ErrNoRows) || err == nil && strings.TrimSpace(content) == "" {
		return "", exportSourceUnavailable
	}
	if err != nil {
		return "", err
	}
	available, err := recordedExportEvidenceAvailable(ctx, db, turnID, conversationID, position)
	if err == nil && !available {
		err = exportSourceUnavailable
	}
	if draft != nil {
		content = exportSkillDraft(draft)
	}
	return content, err
}

func exportSkillDraft(draft *skillDraft) string {
	row := func(s string) string {
		return strings.ReplaceAll(strings.Join(strings.Fields(s), " "), "|", "\\|")
	}
	return fmt.Sprintf("# %s\n\n| 项目 | 内容 |\n| --- | --- |\n| 用途 | %s |\n| 所需输入 | %s |\n| 执行说明 | %s |",
		draft.Name, row(draft.Description), row(draft.InputHint), row(draft.Instructions))
}

func exportBody(ctx context.Context, db database, t *turn) (body, skillStatus string, err error) {
	if t.exportPlan.SourceMessageID != "" {
		body, err = readExportSource(ctx, db, t.conversationID, t.accountID, t.exportPlan.SourceMessageID, t.UserID)
		return
	}
	var position int64
	var skillID string
	var citations []string
	err = db.QueryRow(ctx, `SELECT a.content,u.position,COALESCE(t.skill->>'id',''),COALESCE(t.skill->>'status',''),
		ARRAY(SELECT jsonb_array_elements_text(COALESCE(t.skill->'citationUrls','[]'::jsonb)))
		FROM conversation_turns t JOIN conversation_messages a ON a.id=t.assistant_message_id
		JOIN conversation_messages u ON u.id=t.user_message_id WHERE t.id=$1`, t.TurnID).Scan(&body, &position, &skillID, &skillStatus, &citations)
	if err != nil || skillStatus == "needs_input" {
		return
	}
	if t.exportPlan.document != nil {
		body = t.exportPlan.document.body
	} else if t.exportPlan.Table != nil && t.exportPlan.workbook != "" {
		body = t.exportPlan.workbook
	}
	if skillID == skills.CreatorID {
		if t.skillDraft == nil {
			return "", "needs_input", nil
		}
		body = exportSkillDraft(t.skillDraft)
	}
	available, err := recordedExportEvidenceAvailable(ctx, db, t.TurnID, t.conversationID, position)
	if err == nil && !available {
		err = exportSourceUnavailable
	}
	if err == nil && knownSkill(skillID) && skillID != "create-skill" {
		body, _ = verifySkillCitations(body, citations)
	}
	return
}

const (
	exportWorkbookOutputID    = "export_workbook"
	exportRangeReviewOutputID = "export_range_review"
	skillDraftOutputID        = "skill_draft"
)

// answerOutputContract selects the structured output contract for the final
// answer stream. Documents and Markdown table exports stay plain Markdown.
func answerOutputContract(input chatInput) *modelOutputContract {
	switch {
	case input.createSkill:
		return &modelOutputContract{ID: skillDraftOutputID}
	case input.exportWorkbook && input.exportRangeReview:
		return &modelOutputContract{ID: exportRangeReviewOutputID}
	case input.exportWorkbook:
		return &modelOutputContract{ID: exportWorkbookOutputID}
	default:
		return nil
	}
}

func configureExportAnswer(t *turn, input *chatInput) {
	input.OutputContract = nil
	if input.createSkill {
		input.OutputContract = answerOutputContract(*input)
		return
	}
	if t.exportPlan == nil || input.skillNeedsInput {
		return
	}
	if input.exportRangeReview {
		input.exportWorkbook = true
		input.SkillInstructions += ` Output only JSON for exactly one reconciliation sheet: {"title":"Reconciliation","sheets":[{"name":"核对结果","headers":["Item","Source value","MCP value","Difference","Conclusion or missing evidence"],"rows":[[{"text":"item"},null,null,null,{"text":"reason"}]]}]}. Localize column headers and findings. Use real committed tool results to fill the table. Include at least one row. For unavailable data or unverified checks, state what is missing and leave unknown values empty. A cell is null or an object with exactly one key: text, number, boolean, or date (YYYY-MM-DD). Keep identifiers and leading-zero values such as order numbers as text. Do not emit formulas or Markdown. The system copies the user's chosen rows and columns separately.`
		input.SkillInstructions += " Treat a successful committed MCP result as already obtained with any required approval. " +
			"State missing evidence only for checks without a successful result. Keep approval and workbook delivery status out of worksheet cells."
		input.OutputContract = answerOutputContract(*input)
		return
	}
	input.SkillInstructions += "\nThe user requested a downloadable file. The application will render your response and attach the downloadable file in " +
		strings.ToUpper(t.exportPlan.Format) + " format after you finish. " +
		"When the user has not provided a title and the format supports headings, start with a concise title that identifies the document. " +
		"Omit comments about whether you can create files, manual export instructions, download links, and claims that the file is already available."
	if t.exportPlan.Format == "xlsx" && !t.exportFromAnswer {
		input.exportWorkbook = true
		input.SkillInstructions += ` Emit only JSON: {"title":"Descriptive workbook title","sheets":[{"name":"Sheet1","headers":["Name"],"rows":[[{"text":"Example"}]]}]}. Each cell is null or an object with exactly one key: text (string), number (JSON number), boolean (boolean), or date (YYYY-MM-DD). Keep identifiers and leading-zero values as text. Use at most 8 sheets and 50000 cells in total. No formulas. No Markdown fences.`
	} else {
		input.exportDocument = true
		if t.exportPlan.Format == "xlsx" {
			input.SkillInstructions += "\nPresent the final results in Markdown tables with clear column names. Put relevant source links in the table cells."
		}
		input.SkillInstructions += "\nEmit one plain-text line starting with exactly \"" + exportDescriptionPrefix + "\". " +
			"After the prefix, describe the document in one or two short sentences in the user's language, at most 240 characters, without links, Markdown, or file delivery claims. " +
			"For fiction, introduce the premise without spoilers. For other documents, give the scope or the main topics. " +
			"Leave a blank line after the description. Start directly with the document content after that blank line and write the complete document. " +
			"If the user is continuing, expanding, revising, or combining content from earlier turns in this conversation, keep prior names, plot, and facts consistent and output the complete updated or combined document rather than starting an unrelated piece. " +
			"The first line is shown beside the download and excluded from the file."
	}
	input.OutputContract = answerOutputContract(*input)
}

var exportDescriptionMarkup = regexp.MustCompile("[[:punct:]]")

func parseGeneratedDocument(reply string) (*generatedDocument, error) {
	document := &generatedDocument{body: reply}
	firstLine, rest, hasBody := strings.Cut(strings.TrimLeftFunc(reply, unicode.IsSpace), "\n")
	description, hasDescription := strings.CutPrefix(strings.TrimRight(firstLine, "\r"), strings.TrimSpace(exportDescriptionPrefix))
	if hasDescription {
		if !hasBody {
			return nil, exportInvalidContent
		}
		document.body = strings.TrimLeft(rest, "\r\n")
		if description = strings.TrimSpace(description); validText(description, maxExportDescriptionLength) {
			document.description = exportDescriptionMarkup.ReplaceAllStringFunc(description, func(mark string) string {
				return "\\" + mark
			})
		}
	}
	if len(document.body) > maxReportBytes {
		return nil, exportTooLarge
	}
	if strings.TrimSpace(document.body) == "" {
		return nil, exportInvalidContent
	}
	return document, nil
}

func failExport(t *turn, cause error) *apiError {
	var result *apiError
	if !errors.As(cause, &result) {
		result = exportFailed
	}
	t.exportResult = &exportResult{t.exportPlan.Format, "failed", result}
	if !t.exportCanKeepAnswer || result == exportSourceUnavailable || result == skillEvidenceChanged {
		return result
	}
	return nil
}

var exportRenderTimeout = problem(504, "EXPORT_RENDER_TIMEOUT", "文档渲染超时，请重试。")

func prepareExport(ctx context.Context, db *pgxpool.Pool, storage *objectStorage, t *turn) *apiError {
	if _, ok := exportTypes[t.exportPlan.Format]; !ok {
		return failExport(t, exportUnavailable)
	}
	var revision int64
	if err := db.QueryRow(ctx, "SELECT context_revision FROM conversations WHERE id=$1", t.conversationID).Scan(&revision); err != nil {
		return failExport(t, err)
	}
	if t.exportRevision != nil && revision != *t.exportRevision {
		return failExport(t, skillEvidenceChanged)
	}
	body, status, err := exportBody(ctx, db, t)
	if err != nil {
		return failExport(t, err)
	}
	if status == "needs_input" {
		t.exportResult = &exportResult{Format: t.exportPlan.Format, Status: "needs_input"}
		return nil
	}
	step := executionStep{key: "export:render", kind: "skill"}
	if err := recordStep(ctx, db, t, step, "running", "", "", object{"skillStage": "生成文件"}); err != nil {
		return failExport(t, err)
	}
	filename, err := exportFilename(ctx, db, t, body)
	if err != nil {
		return failExport(t, err)
	}
	settings := timeouts.Current()
	renderParent, release := timeouts.Reserve(ctx, settings.FileIO)
	renderCtx, cancel := context.WithTimeout(renderParent, settings.Standard)
	data, err := renderExport(renderCtx, db, storage, t, body)
	if errors.Is(renderCtx.Err(), context.DeadlineExceeded) {
		err = exportRenderTimeout
	}
	cancel()
	release()
	if err != nil {
		failure := failExport(t, err)
		_ = recordStep(ctx, db, t, step, "failed", "", t.exportResult.Error.Code, object{"skillStage": "生成文件"})
		return failure
	}
	if err := recordStep(ctx, db, t, step, "completed", "", "", object{"skillStage": "文件已生成"}); err != nil {
		return failExport(t, err)
	}
	fileType := exportTypes[t.exportPlan.Format]
	file, err := stageRenderedExport(ctx, db, storage, filename, fileType.mime, data)
	if err != nil {
		return failExport(t, err)
	}
	t.stagedExport = &exportArtifact{file, sha256.Sum256([]byte(body)), revision}
	return nil
}

var requestedFilename = regexp.MustCompile(`(?i)(?:文件名(?:称)?(?:\s*(?:用|叫|为|是|设为)\s*|\s*[:：]\s*|\s+)|命名为\s*|(?:file\s*name|name the file)\s*(?:is\s+|as\s+|[:：=]\s*))\s*(?:[「『“"']([^」』”"'\r\n]+)[」』”"']|([^\s，。；、,;]+))`)

func exportHeading(body string) string {
	source := []byte(body)
	root := reportMarkdown.Parser().Parse(text.NewReader(source))
	best := 7
	title := ""
	for node := root.FirstChild(); node != nil; node = node.NextSibling() {
		if h, ok := node.(*ast.Heading); ok && h.Level < best && len(h.Text(source)) > 0 {
			best, title = h.Level, string(h.Text(source))
		}
	}
	return title
}

func cleanExportName(value string) string {
	value = strings.Map(func(r rune) rune {
		if unicode.IsControl(r) || unicode.Is(unicode.Cf, r) || strings.ContainsRune(`<>:"/\|?*`, r) {
			return ' '
		}
		return r
	}, value)
	value = strings.Trim(strings.Join(strings.Fields(value), " "), " .")
	for _, typ := range exportTypes {
		if strings.HasSuffix(strings.ToLower(value), "."+typ.extension) {
			value = value[:len(value)-len(typ.extension)-1]
			break
		}
	}
	var name strings.Builder
	for _, r := range value {
		if name.Len()+len(string(r)) > 180 {
			break
		}
		name.WriteRune(r)
	}
	value = strings.Trim(name.String(), " .")
	base, _, _ := strings.Cut(strings.ToUpper(value), ".")
	if oneOf(base, "CON", "PRN", "AUX", "NUL") ||
		len(base) == 4 && (strings.HasPrefix(base, "COM") || strings.HasPrefix(base, "LPT")) && base[3] >= '0' && base[3] <= '9' {
		value = "_" + value
	}
	return value
}

func exportFilename(ctx context.Context, db database, t *turn, body string) (string, error) {
	var currentRequest, request, skillID, skillName string
	var retryingExport bool
	err := db.QueryRow(ctx, `SELECT current_user_message.content,source_user_message.content,
		COALESCE(source.skill->>'id',NULLIF(source.requested_skill_id,''),source.named_skill_id,''),
		COALESCE(source.skill->>'name',''),COALESCE(source.export_result->>'status','')='failed'
		FROM conversation_turns current_turn
		JOIN conversation_turns source ON source.conversation_id=current_turn.conversation_id
			AND (source.id=current_turn.id AND $3='' OR source.assistant_message_id=NULLIF($3,'')::uuid)
		JOIN conversation_messages current_user_message ON current_user_message.id=current_turn.user_message_id
		JOIN conversation_messages source_user_message ON source_user_message.id=source.user_message_id
		WHERE current_turn.conversation_id=$1 AND current_turn.id=$2`,
		t.conversationID, t.TurnID, t.exportPlan.SourceMessageID).Scan(&currentRequest, &request, &skillID, &skillName, &retryingExport)
	if err != nil {
		return "", err
	}
	request = skillCommandRequest(request, skillName, skillID)
	title := exportHeading(body)
	if t.exportPlan.Format == "xlsx" && !t.exportFromAnswer && t.exportPlan.SourceMessageID == "" {
		files, err := turnAttachments(ctx, db, t)
		if err != nil {
			return "", err
		}
		file, err := exportTableAttachment(files, t.exportPlan)
		if err != nil {
			return "", err
		}
		if file != nil {
			title = strings.TrimSuffix(file.name, path.Ext(file.name))
		} else {
			var spec struct{ Title string }
			if json.Unmarshal([]byte(t.exportPlan.workbook), &spec) == nil {
				title = spec.Title
			}
		}
	}
	if t.skillDraft != nil {
		title = t.skillDraft.Name
	}
	override := exportNameFromRequest(request)
	if t.exportPlan.SourceMessageID != "" {
		if currentName := exportNameFromRequest(currentRequest); currentName != "" || !retryingExport {
			override = currentName
		}
	}
	topic, _, _ := strings.Cut(request, "\n")
	for _, candidate := range []string{override, title, topic, "生成文档"} {
		if name := cleanExportName(candidate); name != "" {
			return name + "." + exportTypes[t.exportPlan.Format].extension, nil
		}
	}
	return "", exportInvalidContent
}

func exportNameFromRequest(request string) string {
	if match := requestedFilename.FindStringSubmatch(request); len(match) > 0 {
		return match[1] + match[2]
	}
	return ""
}

func stageRenderedExport(ctx context.Context, db *pgxpool.Pool, storage *objectStorage,
	filename, mime string, data []byte) (storedFile, error) {
	id := uuid.NewString()
	file := storedFile{ID: id, Name: filename, ContentType: mime, Size: int64(len(data)), key: "files/" + id}
	return file, stageExport(ctx, db, storage, file, data)
}

func retainStagedExport(ctx context.Context, tx pgx.Tx, id string) error {
	tag, err := tx.Exec(ctx, `UPDATE stored_objects SET cleanup_after=NULL
		WHERE id=$1 AND cleanup_after>clock_timestamp()`, id)
	if err == nil && tag.RowsAffected() != 1 {
		err = exportFailed
	}
	return err
}

func stageExport(ctx context.Context, db *pgxpool.Pool, storage *objectStorage, file storedFile, data []byte) error {
	if storage == nil {
		return storageUnavailable
	}
	ctx, cancel := context.WithTimeout(ctx, timeouts.Current().FileIO)
	defer cancel()
	if _, err := db.Exec(ctx, `INSERT INTO stored_objects (id,object_key,filename,content_type,size_bytes,cleanup_after)
		VALUES ($1,$2,$3,$4,$5,clock_timestamp()+interval '5 minutes')`, file.ID, file.key, file.Name, file.ContentType, file.Size); err != nil {
		return err
	}
	_, err := transaction(ctx, db, pgx.TxOptions{}, func(tx pgx.Tx) (bool, error) {
		var id string
		if err := tx.QueryRow(ctx, "SELECT id FROM stored_objects WHERE id=$1 FOR UPDATE", file.ID).Scan(&id); err != nil {
			return false, err
		}
		info, err := storage.PutObject(ctx, storage.bucket, file.key, bytes.NewReader(data), file.Size, "", "", minio.PutObjectOptions{ContentType: file.ContentType, DisableMultipart: true})
		if err != nil || info.Size != file.Size {
			return false, fileTransferFailure(ctx)
		}
		return true, nil
	})
	return err
}

func recheckExport(ctx context.Context, tx pgx.Tx, t *turn) error {
	var revision int64
	var live bool
	err := tx.QueryRow(ctx, `SELECT c.context_revision,t.lease_expires_at>clock_timestamp() FROM conversation_turns t
		JOIN conversations c ON c.id=t.conversation_id WHERE t.id=$1 AND c.id=$2 AND c.account_id=$3`, t.TurnID, t.conversationID, t.accountID).Scan(&revision, &live)
	if err != nil {
		return err
	}
	if !live {
		return generationInterrupted
	}
	if revision != t.stagedExport.Revision {
		return skillEvidenceChanged
	}
	body, _, err := exportBody(ctx, tx, t)
	if err != nil {
		return err
	}
	if sha256.Sum256([]byte(body)) != t.stagedExport.ContentHash {
		return skillEvidenceChanged
	}
	var reserved bool
	err = tx.QueryRow(ctx, "SELECT cleanup_after>clock_timestamp() FROM stored_objects WHERE id=$1 AND cleanup_after IS NOT NULL FOR UPDATE",
		t.stagedExport.File.ID).Scan(&reserved)
	if errors.Is(err, pgx.ErrNoRows) || err == nil && !reserved {
		return exportFailed
	}
	return err
}

func finishExport(ctx context.Context, tx pgx.Tx, t *turn, failure *apiError, payload object) error {
	if t.exportPlan == nil {
		return nil
	}
	if failure != nil {
		t.exportResult = &exportResult{t.exportPlan.Format, "failed", failure}
	} else if t.stagedExport != nil {
		file := t.stagedExport.File
		if err := retainStagedExport(ctx, tx, file.ID); err != nil {
			return err
		}
		tag, err := tx.Exec(ctx, `INSERT INTO conversation_files(object_id,conversation_id,message_id,generated,source_kind)
			SELECT $1,m.conversation_id,m.id,true,'generated' FROM conversation_messages m WHERE m.id=$2 AND m.conversation_id=$3 AND m.turn_id=$4 AND m.role='assistant'`,
			file.ID, t.AssistantID, t.conversationID, t.TurnID)
		if err != nil {
			return err
		}
		if tag.RowsAffected() != 1 {
			return errors.New("generated file has no matching assistant message")
		}
		if t.exportPlan.SourceMessageID != "" || t.exportPlan.Format == "xlsx" && !t.exportFromAnswer {
			content := exportFileReady
			if _, err := tx.Exec(ctx, "UPDATE conversation_messages SET content=$2 WHERE id=$1", t.AssistantID, content); err != nil {
				return err
			}
			payload["content"] = content
		}
		t.exportResult = &exportResult{Format: t.exportPlan.Format, Status: "completed"}
		payload["artifacts"] = []object{{"id": file.ID, "name": file.Name, "format": t.exportPlan.Format, "contentType": file.ContentType, "size": file.Size}}
	}
	if t.exportResult == nil {
		return nil
	}
	payload["export"] = t.exportResult
	var body *string
	if document := t.exportPlan.document; failure == nil && document != nil && oneOf(t.exportResult.Status, "completed", "failed") {
		body = &document.body
		content := "文档正文已生成。"
		if t.exportResult.Status == "completed" {
			content = exportDocumentReady
			if document.description != "" {
				content = document.description
			}
		} else if t.exportFromAnswer {
			content = document.body
		}
		if _, err := tx.Exec(ctx, "UPDATE conversation_messages SET content=$2 WHERE id=$1", t.AssistantID, content); err != nil {
			return err
		}
		payload["content"] = content
	}
	_, err := tx.Exec(ctx, "UPDATE conversation_turns SET export_result=$2,export_body=$3 WHERE id=$1", t.TurnID, t.exportResult, body)
	return err
}

type intentExport struct {
	Format  string            `json:"format"`
	Target  string            `json:"target"`
	Table   *exportTableRange `json:"table,omitempty"`
	Compose bool              `json:"compose,omitempty"`
}

func (export intentExport) valid(question intentQuestion) bool {
	if export.Format != "unspecified" && !slices.Contains(question.ExportFormats, export.Format) {
		return false
	}
	if export.Compose && (export.Format != "xlsx" || export.Target != "current" || export.Table != nil) {
		return false
	}
	if export.Table != nil && (export.Format != "xlsx" || export.Target != "current" || !export.Table.valid() || export.Table.Attachment > len(question.Attachments)) {
		return false
	}
	return export.Target == "current" || export.Target == "latest" && export.Format != "xlsx"
}

func exportFormatsForDeployment() []string {
	var formats []string
	for _, format := range []string{"markdown", "docx", "pdf", "xlsx"} {
		if exportFormatConfigured(format) {
			formats = append(formats, format)
		}
	}
	return formats
}

const exportFormatQuestionID = "export_format"

var (
	exportOutputFormatPattern      = regexp.MustCompile(`(?i)(?:(?:导出|保存|输出|整理|转换|生成|制作|写成|转|做|给我|交付)(?:成|为)?\s*(?:一份\s*)?|\b(?:export|save|convert|render|deliver)\s+(?:[^.!?\n]{0,70}?\s+)?(?:as|to|into)\s+(?:an?\s+)?)(pdf\b|docx\b|word\b|xlsx\b|excel\b|markdown\b|md\b)`)
	exportAlternativeFormatPattern = regexp.MustCompile(`(?i)^\s*(?:或(?:者)?|/|\bor\b)\s*(?:pdf|docx|word|xlsx|excel|markdown|md)\b`)
	exportHowToPattern             = regexp.MustCompile(`(?i)^(?:(?:请问|告诉我)\s*)?(?:如何|怎么|怎样|\bhow\s+(?:to|do|can|should)\b)`)
	latestExportRequestPattern     = regexp.MustCompile(`(?i)(?:上一条|上条|上面的|刚才那份|刚才的|你刚才(?:那份|的)?)[^。！？\n]{0,16}(?:回复|回答|方案|报告|简报)[^。！？\n]{0,12}(?:导出|保存|转成)|\b(?:export|convert|save)\s+(?:(?:your|the)\s+)?(?:last|previous)\s+(?:answer|reply|response|report)\b`)
	editableSpreadsheetPattern     = regexp.MustCompile(`(?i)(?:做成|整理成|汇总成|汇总为|制成|输出成|输出为|生成|制作|给我|交付|保存为)\s*(?:一份|一个|一张)?\s*可编辑的?(?:电子)?表格|\b(?:create|make|deliver|provide|as|into)\s+(?:an?\s+)?editable\s+spreadsheet\b`)
	declineExportPattern           = regexp.MustCompile(`(?i)(?:不要|不用|别|无需|不必|不再)(?:再)?(?:生成|导出|输出成|做成|保存为|转成)?\s*(?:文件|文档|pdf|word|docx|markdown|md|excel|xlsx)|(?:直接|只)(?:发|写|输出|回复)(?:在|到)?(?:对话框|聊天框|聊天里|页面里)|(?:输出到对话框|发到对话框)|\b(?:do not|don't|no need to|without)\s+(?:export|generate|create)\s+(?:a\s+)?(?:file|document|pdf|docx|word|markdown|excel|xlsx)\b|\b(?:reply|respond|output)\s+(?:directly\s+)?in\s+chat\b`)
	continuationRequestPattern     = regexp.MustCompile(`(?i)^(?:(?:请|帮我|麻烦)\s*)?(?:续写|接着写|继续写|往下写|再写\s*\d+|\b(?:continue|keep)\s+writing\b)`)
	documentReferencePattern       = regexp.MustCompile(`(?i)上一(?:版|份|稿|条)|上(?:一)?次|刚才|上面|前面|最开始|后面(?:的)?续写|原(?:稿|文)|(?:这|那|该)份|第[一二三四五六七八九十百零0-9]+[章节段]|\b(?:prior|previous|earlier|last|above)\b`)
	documentContinuationPattern    = regexp.MustCompile(`(?i)续写|接着写|继续写|往下写|扩写|加长|重写|改写|修改|修订|润色|补充|补(?:一|几)[章节段]|合并|整合|拼成|合成一个|合为一个|并成一个|形成一个|完整版|再写\s*\d+|继续(?:生成|补全|完善|展开)|\b(?:continue|keep)\s+writing\b|\b(?:expand|extend|rewrite|revise|polish|merge|combine)\b`)
)

func resolveExportRequest(question string, formats []string, intent *turnIntent) {
	if len(formats) == 0 || oneOf(intent.Web, "", "unknown") || intent.Export != nil && intent.Export.Format != "unspecified" {
		return
	}
	text := quotedText.ReplaceAllString(question, "")
	if declineExportPattern.MatchString(text) || exportHowToPattern.MatchString(strings.TrimSpace(text)) {
		return
	}
	var explicitFormat string
	lastMatchEnd := -1
	for _, match := range exportOutputFormatPattern.FindAllStringSubmatchIndex(text, -1) {
		format := strings.ToLower(text[match[2]:match[3]])
		switch format {
		case "word":
			format = "docx"
		case "excel":
			format = "xlsx"
		case "md":
			format = "markdown"
		}
		if explicitFormat != "" && format != explicitFormat {
			return
		}
		explicitFormat, lastMatchEnd = format, match[1]
	}
	if explicitFormat != "" {
		if !slices.Contains(formats, explicitFormat) || exportAlternativeFormatPattern.MatchString(text[lastMatchEnd:]) {
			return
		}
		target := "current"
		if intent.Export != nil {
			target = intent.Export.Target
		} else if explicitFormat != "xlsx" && latestExportRequestPattern.MatchString(text) && !documentContinuationPattern.MatchString(text) {
			target = "latest"
		}
		if explicitFormat != "xlsx" || target == "current" {
			intent.Export = &intentExport{Format: explicitFormat, Target: target,
				Compose: explicitFormat == "xlsx" && editableSpreadsheetPattern.MatchString(text)}
		}
		return
	}
	if slices.Contains(formats, "xlsx") &&
		(intent.Export == nil || intent.Export.Target == "current") && editableSpreadsheetPattern.MatchString(text) {
		intent.Export = &intentExport{Format: "xlsx", Target: "current", Compose: true}
	}
}

func shouldInheritPriorExport(question, requestedSkill, priorFormat string, intent turnIntent) bool {
	if priorFormat == "" {
		return false
	}
	if intent.Export != nil && (intent.Export.Format != "unspecified" || intent.Export.Target != "current") {
		return false
	}
	if requestedSkill == skills.TableTransformID || requestedSkill == skills.CreatorID {
		return false
	}
	if intent.Skill != nil && (intent.Skill.ID == skills.TableTransformID || intent.Skill.ID == skills.CreatorID) {
		return false
	}
	text := quotedText.ReplaceAllString(question, "")
	if declineExportPattern.MatchString(text) {
		return false
	}
	return continuationRequestPattern.MatchString(strings.TrimSpace(text)) ||
		documentReferencePattern.MatchString(text) && documentContinuationPattern.MatchString(text)
}

func admitExport(ctx context.Context, tx pgx.Tx, format string) error {
	if !exportFormatConfigured(format) {
		return exportUnavailable
	}
	setting, err := readFeature(ctx, tx, featureExports, true)
	if err != nil {
		return err
	}
	if !setting.Enabled {
		return exportUnavailable
	}
	if setting.Revision > 0 && oneOf(format, "docx", "pdf") {
		ready, err := featureRolesReady(ctx, tx, featureRendererRole)
		if err != nil {
			return err
		}
		if !ready {
			return exportUnavailable
		}
	}
	return nil
}

func availableExportFormats(ctx context.Context, db database) ([]string, error) {
	setting, err := readFeature(ctx, db, featureExports, false)
	if err != nil || !setting.Enabled {
		return []string{}, err
	}
	formats := exportFormatsForDeployment()
	if setting.Revision > 0 {
		renderer, err := featureRolesReady(ctx, db, featureRendererRole)
		if err != nil {
			return nil, err
		}
		if !renderer {
			formats = []string{"markdown", "xlsx"}
		}
	}
	return formats, nil
}

func clarifyExportFormat(intent *turnIntent, requestedSkill string, answers *clarificationContext, formats []string) bool {
	if len(formats) == 0 {
		return false
	}
	if intent.Export == nil && requestedSkill == skills.GenerateID {
		intent.Export = &intentExport{Format: "unspecified", Target: "current"}
	}
	if intent.Export == nil || intent.Export.Format != "unspecified" {
		return false
	}

	labels := map[string]string{"markdown": "Markdown", "docx": "Word", "pdf": "PDF", "xlsx": "Excel"}
	question := clarificationQuestion{ID: exportFormatQuestionID, Prompt: "你希望生成哪种文件格式？", Required: true}
	for _, format := range formats {
		if format != "xlsx" || intent.Export.Target != "latest" {
			question.Options = append(question.Options, clarificationOption{ID: format, Label: labels[format]})
		}
	}
	if answers != nil {
		for _, answer := range answers.Resolved {
			if answer.QuestionID != exportFormatQuestionID || answer.Skipped {
				continue
			}
			for _, option := range question.Options {
				if option.Label == answer.Selection {
					intent.Export.Format = option.ID
					return false
				}
			}
		}
	}
	questions := slices.DeleteFunc(slices.Clone(intent.Questions), func(q clarificationQuestion) bool {
		return q.ID == exportFormatQuestionID
	})
	intent.Questions = append([]clarificationQuestion{question}, questions[:min(len(questions), maxClarificationQuestions-1)]...)
	return true
}

func latestExportSource(ctx context.Context, db database, conversationID string, before int64) (string, error) {
	var id string
	err := db.QueryRow(ctx, `SELECT a.id FROM conversation_messages a JOIN conversation_turns t ON t.assistant_message_id=a.id
		WHERE a.conversation_id=$1 AND a.position<$2 AND t.status='completed' AND a.content<>'' AND t.clarification IS NULL
          AND COALESCE(t.export_plan->>'sourceMessageId','')='' AND COALESCE(t.skill->>'status','')<>'needs_input'
          AND (COALESCE(t.export_plan->>'format','')<>'xlsx' OR a.content<>'文件已生成。')
		ORDER BY a.position DESC LIMIT 1`, conversationID, before).Scan(&id)
	return id, err
}

func (h *turnHarness) pinExport(ctx context.Context, proposal *intentExport, before int64, files []turnAttachment) error {
	if proposal == nil {
		return nil
	}
	existing := h.turn.exportPlan
	if existing != nil {
		if existing.Format != "xlsx" || existing.SourceMessageID != "" || existing.Table != nil || existing.Compose ||
			proposal.Format != "xlsx" || proposal.Table == nil && !proposal.Compose {
			return nil
		}
	}
	if proposal.Format == "unspecified" {
		return exportFormatRequired
	}
	plan := &documentExport{Format: proposal.Format, Table: proposal.Table, Compose: proposal.Compose}
	if plan.Table != nil {
		file, err := exportTableAttachment(files, plan)
		if err != nil {
			return err
		}
		plan.TableFileID = file.id
	}
	if proposal.Target == "latest" {
		var err error
		plan.SourceMessageID, err = latestExportSource(ctx, h.db, h.turn.conversationID, before)
		if errors.Is(err, pgx.ErrNoRows) {
			return exportSourceUnavailable
		}
		if err != nil {
			return err
		}
	}
	err := pgx.BeginFunc(ctx, h.db, func(tx pgx.Tx) error {
		if existing == nil {
			if err := admitExport(ctx, tx, plan.Format); err != nil {
				return err
			}
		}
		tag, err := tx.Exec(ctx, `UPDATE conversation_turns SET export_plan=$2 WHERE id=$1 AND status='generating' AND (export_plan IS NULL OR (export_plan->>'format'='xlsx' AND NOT (export_plan ?| ARRAY['table','compose'])))`, h.turn.TurnID, plan)
		if err == nil && tag.RowsAffected() != 1 {
			return generationInterrupted
		}
		return err
	})
	if err != nil {
		return err
	}
	h.turn.exportPlan = plan
	return nil
}
