package backend

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"slices"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/minio/minio-go/v7"
	"personal-agent/backend-go/internal/skills"

	"personal-agent/backend-go/internal/timeouts"
)

var (
	invalidTransformConfirm = problem(400, "INVALID_TRANSFORM_CONFIRM", "表格转换确认参数无效。")
	staleTransformDraft     = problem(409, "TRANSFORM_DRAFT_CHANGED", "该表格映射草案已执行或已更新，请查看最新草案。")
	transformSourceMissing  = problem(422, "TRANSFORM_SOURCE_MISSING", "原表格或模板附件已被移除，请重新上传后再试。")
)

type transformConfirm struct {
	DraftID string `json:"draftId"`
}

type stagedTransformArtifact struct {
	File        storedFile
	DraftID     string
	AuditReport object
}

type stagedTransformDraft struct {
	id, rootTurnID, filename, summary, templateID string
	sourceIDs                                     []string
	inspect, spec                                 json.RawMessage
	dryRun                                        tableDryRunResponse
	public                                        object
}

func parseTransformConfirm(raw any, content string) (*transformConfirm, error) {
	data, err := marshalJSON(raw)
	if err != nil {
		return nil, invalidTransformConfirm
	}
	var confirm transformConfirm
	decoder := json.NewDecoder(strings.NewReader(string(data)))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&confirm) != nil || !uuidPattern.MatchString(confirm.DraftID) || content != "" {
		return nil, invalidTransformConfirm
	}
	confirm.DraftID = strings.ToLower(confirm.DraftID)
	return &confirm, nil
}

func sameTransformConfirm(a, b *transformConfirm) bool {
	if a == nil || b == nil {
		return a == b
	}
	return a.DraftID == b.DraftID
}

func validateTransformConfirm(ctx context.Context, tx pgx.Tx, conversationID, accountID string, submission *turnSubmission) error {
	if enabled, err := tableTransformEnabled(ctx, tx, true); err != nil {
		return err
	} else if !enabled {
		return tableWorkerUnavailable
	}
	draftID := submission.transformConfirm.DraftID
	var status, outputFilename, templateID string
	var sourceIDs []string
	err := tx.QueryRow(ctx, `SELECT d.status, d.output_filename, d.source_object_ids::text[], d.template_object_id::text
		FROM table_transform_drafts d JOIN conversation_turns t ON t.id=d.turn_id
		WHERE d.id=$1 AND d.conversation_id=$2 AND d.account_id=$3 AND t.status='completed'
		AND NOT t.skill_evidence_invalid AND NOT (`+agentAdoptedEvidenceRevoked+`)`,
		draftID, conversationID, accountID).Scan(&status, &outputFilename, &sourceIDs, &templateID)
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && status != "pending") {
		return staleTransformDraft
	}
	if err != nil {
		return err
	}
	var alreadyConfirmed bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM conversation_turns
		WHERE conversation_id=$1 AND transform_confirm IS NOT NULL
		AND transform_confirm->>'draftId'=$2 AND status <> 'failed')`, conversationID, draftID).Scan(&alreadyConfirmed); err != nil {
		return err
	}
	if alreadyConfirmed {
		return staleTransformDraft
	}

	needed := append(slices.Clone(sourceIDs), templateID)
	slices.Sort(needed)
	needed = slices.Compact(needed)
	var available int
	if err := tx.QueryRow(ctx, `SELECT count(*) FROM conversation_files
		WHERE conversation_id=$1 AND object_id=ANY($2::text[]::uuid[]) AND NOT generated`,
		conversationID, needed).Scan(&available); err != nil {
		return err
	}
	if available != len(needed) {
		return transformSourceMissing
	}
	submission.content = "确认生成成品表：" + outputFilename
	submission.resumeSkillID = skills.TableTransformID
	return nil
}

func transformTurnConfig(ctx context.Context, tx pgx.Tx, draftID string) (turnConfig, error) {
	var config turnConfig
	err := tx.QueryRow(ctx, `SELECT t.config_version_id, COALESCE(t.prompt_version,'')
		FROM table_transform_drafts d JOIN conversation_turns t ON t.id=d.turn_id WHERE d.id=$1`, draftID).
		Scan(&config.modelVersion, &config.promptVersion)
	return config, err
}

type tableMappingLLMReply struct {
	Clarify        bool                    `json:"clarify"`
	Questions      []clarificationQuestion `json:"questions,omitempty"`
	Summary        string                  `json:"summary,omitempty"`
	OutputFilename string                  `json:"outputFilename,omitempty"`
	MappingSpec    json.RawMessage         `json:"mappingSpec,omitempty"`
}

func parseJSONBlock(raw string, target any) error {
	raw = strings.TrimSpace(raw)
	if body, ok := strings.CutPrefix(raw, "```"); ok {
		if header, content, ok := strings.Cut(body, "\n"); ok && oneOf(strings.TrimSpace(strings.ToLower(header)), "", "json") {
			if content, ok := strings.CutSuffix(strings.TrimSpace(content), "```"); ok {
				raw = strings.TrimSpace(content)
			}
		}
	}
	return json.Unmarshal([]byte(raw), target)
}

func (h *turnHarness) callTableAnalysisLLM(ctx context.Context, config contextInput, budget modelBudget, operation string, payload object) (tableMappingLLMReply, error) {
	var reply tableMappingLLMReply
	data, err := marshalJSON(payload)
	if err != nil {
		return reply, err
	}
	if err := authorizeSkillDispatch(ctx, h.db, h.turn); err != nil {
		return reply, err
	}
	maxOut := min(4096, budget.OutputReserve)
	if maxOut < 256 {
		maxOut = budget.OutputReserve
	}
	req := skillAnalysisInput{
		summaryInput: summaryInput{config, string(data), maxOut},
		Operation:    operation,
	}
	callCtx, cancel := timeouts.Reserve(ctx, timeouts.Current().Standard)
	defer cancel()
	var resp struct{ Analysis string }
	if err := h.client.postJSON(callCtx, "/internal/v1/llm/skill-analysis", h.turn.requestID, req, &resp); err != nil {
		if ctx.Err() != nil {
			return reply, ctx.Err()
		}
		return reply, tableAnalysisError(err)
	}
	if err := parseJSONBlock(resp.Analysis, &reply); err != nil {
		return reply, tableMappingInvalidProblem()
	}
	return reply, nil
}

func tableMappingInvalidProblem() error {
	return problem(502, "TABLE_MAPPING_INVALID", "模型未能生成有效的字段映射方案，请重试或补充更明确的列对应关系。")
}

// Runtime local response validation rejects malformed table mapping output before Go receives text.
func tableAnalysisError(err error) error {
	if errors.Is(err, modelOutputInvalid) || errors.Is(err, modelOutputIncomplete) {
		return tableMappingInvalidProblem()
	}
	return err
}

func extractSpecFileIDs(rawSpec json.RawMessage) ([]string, string, error) {
	var parsed struct {
		Sources []struct {
			FileID string `json:"file_id"`
		} `json:"sources"`
		Target struct {
			TemplateFileID string `json:"template_file_id"`
		} `json:"target"`
	}
	if err := json.Unmarshal(rawSpec, &parsed); err != nil {
		return nil, "", err
	}
	if !uuidPattern.MatchString(parsed.Target.TemplateFileID) || len(parsed.Sources) == 0 {
		return nil, "", errors.New("missing source or template file_id")
	}
	seen := map[string]bool{}
	var sources []string
	for _, s := range parsed.Sources {
		if !uuidPattern.MatchString(s.FileID) {
			return nil, "", errors.New("invalid source file_id")
		}
		id := strings.ToLower(s.FileID)
		if !seen[id] {
			seen[id] = true
			sources = append(sources, id)
		}
	}
	return sources, strings.ToLower(parsed.Target.TemplateFileID), nil
}

func buildTransformDraftPayload(
	draftID, status, outputFilename, summary string,
	rawSpec json.RawMessage,
	filesByID map[string]tableWorkerFile,
	dryRun tableDryRunResponse,
) object {
	var parsed struct {
		Sources []struct {
			Alias  string `json:"alias"`
			FileID string `json:"file_id"`
			Sheet  string `json:"sheet"`
		} `json:"sources"`
		Pipeline []struct {
			Op           string         `json:"op"`
			Source       string         `json:"source"`
			Output       string         `json:"output"`
			Params       map[string]any `json:"params"`
			ExpectedRows *int           `json:"expected_output_rows"`
		} `json:"pipeline"`
		Target struct {
			TemplateFileID string `json:"template_file_id"`
			Regions        []struct {
				Sheet                  string   `json:"sheet"`
				WriteMode              string   `json:"write_mode"`
				StartRow               int      `json:"start_row"`
				SourceTable            string   `json:"source_table"`
				PreserveFormulaColumns []string `json:"preserve_formula_columns"`
				ColumnMappings         []struct {
					TargetCol    string `json:"target_col"`
					TargetHeader string `json:"target_header"`
					FromCol      string `json:"from_col"`
					ConstValue   any    `json:"const_value"`
					Required     bool   `json:"required"`
					TargetType   string `json:"target_type"`
					Scale        *int   `json:"scale"`
				} `json:"column_mappings"`
				CellMappings []struct {
					Cell       string `json:"cell"`
					ConstValue any    `json:"const_value"`
					FromTable  string `json:"from_table"`
					FromCol    string `json:"from_col"`
					Agg        string `json:"agg"`
					TargetType string `json:"target_type"`
					Scale      *int   `json:"scale"`
				} `json:"cell_mappings"`
			} `json:"regions"`
		} `json:"target"`
	}
	_ = json.Unmarshal(rawSpec, &parsed)

	sourcesOut := make([]object, 0, len(parsed.Sources))
	for _, s := range parsed.Sources {
		entry := object{
			"alias":    s.Alias,
			"fileName": filesByID[strings.ToLower(s.FileID)].Name,
			"sheet":    s.Sheet,
		}
		if ledger, ok := dryRun.SourceLedgers[s.Alias].(map[string]any); ok {
			entry["validRows"] = ledger["validRows"]
			entry["excludedSummaryRows"] = ledger["excludedSummaryRows"]
			entry["excludedHiddenRows"] = ledger["excludedHiddenRows"]
		}
		sourcesOut = append(sourcesOut, entry)
	}

	mappingsOut := make([]object, 0)
	formulaCols := make([]string, 0)
	for _, reg := range parsed.Target.Regions {
		for _, fc := range reg.PreserveFormulaColumns {
			formulaCols = append(formulaCols, reg.Sheet+"!"+fc)
		}
		for _, m := range reg.ColumnMappings {
			srcLabel := m.FromCol
			if srcLabel != "" {
				srcLabel = reg.SourceTable + "." + srcLabel
			}
			if srcLabel == "" && m.ConstValue != nil {
				srcLabel = fmt.Sprintf("固定值: %v", m.ConstValue)
			}
			mappingsOut = append(mappingsOut, object{
				"targetSheet":  reg.Sheet,
				"targetCol":    m.TargetCol,
				"targetHeader": m.TargetHeader,
				"source":       srcLabel,
				"targetType":   m.TargetType,
				"required":     m.Required,
				"scale":        m.Scale,
				"startRow":     reg.StartRow,
			})
		}
		for _, m := range reg.CellMappings {
			label := fmt.Sprintf("固定值 %v", m.ConstValue)
			if m.FromTable != "" {
				label = m.FromTable
				if m.FromCol != "" {
					label += "." + m.FromCol
				}
				if m.Agg != "" {
					label = m.Agg + "(" + label + ")"
				}
			}
			mappingsOut = append(mappingsOut, object{
				"targetSheet": reg.Sheet, "targetCol": m.Cell, "source": label, "targetType": m.TargetType, "scale": m.Scale,
			})
		}
	}

	opsOut := make([]string, 0, len(parsed.Pipeline))
	for _, op := range parsed.Pipeline {
		label := op.Op
		if op.Source != "" {
			label += " (" + op.Source + ")"
		}
		if op.Output != "" {
			label += " → " + op.Output
		}
		if op.ExpectedRows != nil {
			label += fmt.Sprintf("（预期 %d 行）", *op.ExpectedRows)
		}
		if len(op.Params) > 0 {
			params, _ := marshalJSON(op.Params)
			label += " " + string(params)
		}
		opsOut = append(opsOut, label)
	}

	return object{
		"draftId":         draftID,
		"status":          status,
		"outputFilename":  outputFilename,
		"summary":         summary,
		"templateName":    filesByID[strings.ToLower(parsed.Target.TemplateFileID)].Name,
		"sources":         sourcesOut,
		"mappings":        mappingsOut,
		"formulaColumns":  formulaCols,
		"operations":      opsOut,
		"preview":         dryRun.Preview,
		"warnings":        dryRun.Warnings,
		"preflightChecks": dryRun.PreflightChecks,
	}
}

func cleanTableOutputFilename(proposed, templateName string) string {
	candidate := strings.TrimSpace(proposed)
	if candidate == "" {
		base := strings.TrimSuffix(templateName, path.Ext(templateName))
		if base == "" {
			base = "转换结果"
		}
		candidate = base + "_已转换"
	}
	cleaned := cleanExportName(candidate)
	if cleaned == "" {
		cleaned = "表格转换结果"
	}
	return cleaned + ".xlsx"
}

func (h *turnHarness) runTableTransformPlan(
	ctx context.Context,
	storage *objectStorage,
	budget modelBudget,
	input *chatInput,
	question message,
	files []turnAttachment,
	definition pinnedSkill,
	activation string,
	answers *clarificationContext,
	prior turnClarification,
	continuing bool,
) error {
	if enabled, err := tableTransformEnabled(ctx, h.db, false); err != nil {
		return err
	} else if !enabled {
		return tableWorkerUnavailable
	}
	revision, _ := ctx.Value(skillRevisionKey{}).(int64)

	var prevSpec json.RawMessage
	// A reply can revise the immediately preceding draft. New attachments start a new mapping.
	if len(files) == 0 && continuing {
		var inheritedIDs []string
		err := h.db.QueryRow(ctx, `SELECT d.mapping_spec,
			ARRAY(SELECT DISTINCT unnest(d.source_object_ids || d.template_object_id)::text)
			FROM table_transform_drafts d JOIN conversation_turns t ON t.id=d.turn_id
			WHERE d.conversation_id=$1 AND d.account_id=$2 AND d.status IN ('pending','failed')
			AND t.status='completed' AND NOT t.skill_evidence_invalid
			AND (SELECT p.id FROM conversation_turns p WHERE p.conversation_id=$1 AND p.id<>$3
				ORDER BY p.queued_at DESC,p.id DESC LIMIT 1) IN (d.turn_id,d.result_turn_id)`,
			h.turn.conversationID, h.turn.accountID, h.turn.TurnID).Scan(&prevSpec, &inheritedIDs)
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return err
		}
		if len(inheritedIDs) > 0 {
			files, err = conversationAttachments(ctx, h.db, h.turn.conversationID, h.turn.TurnID, inheritedIDs)
			if err != nil {
				return err
			}
			if len(files) != len(inheritedIDs) {
				return transformSourceMissing
			}
		}
	}

	var tabularFiles []tableWorkerFile
	var allIDs []string
	hasXLSX := false
	for _, f := range files {
		kind := documentKind(f.name, f.mime)
		if isTabularKind(kind) {
			tabularFiles = append(tabularFiles, tableWorkerFile{
				FileID: strings.ToLower(f.id), Name: f.name, Kind: kind, Key: f.key,
			})
			allIDs = append(allIDs, f.id)
			if kind == "xlsx" {
				hasXLSX = true
			}
		}
	}

	metadata := object{
		"id": definition.ID, "version": definition.Version, "name": definition.Name,
		"activation": activation, "status": "running",
	}
	if err := h.saveSkill(ctx, metadata, allIDs, revision); err != nil {
		return err
	}

	if len(tabularFiles) < 2 || !hasXLSX {
		metadata["status"] = "needs_input"
		if err := h.saveSkill(ctx, metadata, allIDs, revision); err != nil {
			return err
		}
		h.turn.directReply = "请至少上传 **1 份源数据表**（`.xlsx` / `.xls` / `.csv`）和 **1 份目标 `.xlsx` 模板**，并简要说明需要转换或汇总的口径，我会先探查结构并给出可确认的字段映射草案。"
		stage := executionStep{key: "harness", kind: "harness"}
		return h.finish(ctx, stage, `{"skill":"table-transform","terminal":"needs_input"}`, false)
	}

	filesByID := make(map[string]tableWorkerFile, len(tabularFiles))
	for _, f := range tabularFiles {
		filesByID[f.FileID] = f
	}

	// Step 1: Deterministic structural inspection via table-worker.
	inspectStep := executionStep{key: "skill:table-inspect", kind: "skill"}
	if err := recordStep(ctx, h.db, h.turn, inspectStep, "running", "", "", object{"skillStage": "探查表格结构"}); err != nil {
		return err
	}
	settings := timeouts.Current()
	inspectCtx, stopInspect := timeouts.Reserve(ctx, settings.LLM, settings.Standard)
	inspected, err := callTableWorkerInspect(inspectCtx, storage, tabularFiles)
	stopInspect()
	if err != nil {
		_ = recordStep(ctx, h.db, h.turn, inspectStep, "failed", "", errorCodeOf(err), object{"skillStage": "探查表格结构"})
		return err
	}
	if err := recordStep(ctx, h.db, h.turn, inspectStep, "completed", "", "", object{
		"skillStage":    "探查表格结构",
		"resultSummary": fmt.Sprintf("已探查 %d 份表格文件", len(inspected.Files)),
	}); err != nil {
		return err
	}

	// Step 2: LLM semantic mapping generation.
	mapStep := executionStep{key: "skill:table-mapping", kind: "skill"}
	if err := recordStep(ctx, h.db, h.turn, mapStep, "running", "", "", object{"skillStage": "生成字段映射方案"}); err != nil {
		return err
	}
	mappingInput := object{
		"request":        question.Content,
		"inspectedFiles": inspected.Files,
	}
	if answers != nil {
		mappingInput["clarifications"] = answers
	}
	if h.agentSkillContext != nil {
		mappingInput["agentEvidence"] = h.agentSkillContext
	}
	if len(prevSpec) > 0 {
		mappingInput["previousMappingSpec"] = json.RawMessage(prevSpec)
	}
	reply, err := h.callTableAnalysisLLM(ctx, input.contextInput, budget, "table_mapping", mappingInput)
	if err != nil {
		_ = recordStep(ctx, h.db, h.turn, mapStep, "failed", "", errorCodeOf(err), object{"skillStage": "生成字段映射方案"})
		return err
	}
	if reply.Clarify && len(reply.Questions) > 0 && validClarificationQuestions(reply.Questions) {
		_ = recordStep(ctx, h.db, h.turn, mapStep, "completed", "", "", object{
			"skillStage":    "生成字段映射方案",
			"resultSummary": "需要补充业务口径后继续",
		})
		next := nextClarification(h.turn.TurnID, prior, answers, turnIntent{Clarify: true, Questions: reply.Questions}, "missing_details", files)
		if next != nil {
			h.turn.clarification = next
			metadata["status"] = "needs_input"
			if err := h.saveSkill(ctx, metadata, allIDs, revision); err != nil {
				return err
			}
			stage := executionStep{key: "harness", kind: "harness"}
			return h.finish(ctx, stage, `{"skill":"table-transform","terminal":"clarify"}`, false)
		}
	}
	if len(reply.MappingSpec) == 0 {
		_ = recordStep(ctx, h.db, h.turn, mapStep, "failed", "", "TABLE_MAPPING_INVALID", object{"skillStage": "生成字段映射方案"})
		return problem(502, "TABLE_MAPPING_INVALID", "未能生成完整的映射规约，请明确指定源表、目标模板及关键列对应关系。")
	}
	if err := recordStep(ctx, h.db, h.turn, mapStep, "completed", "", "", object{"skillStage": "生成字段映射方案"}); err != nil {
		return err
	}

	// Step 3: Deterministic dry-run + up to 2 automatic repair rounds.
	dryStep := executionStep{key: "skill:table-dry-run", kind: "skill"}
	if err := recordStep(ctx, h.db, h.turn, dryStep, "running", "", "", object{"skillStage": "试算与预校验"}); err != nil {
		return err
	}
	currentSpec := reply.MappingSpec
	currentSummary := strings.TrimSpace(reply.Summary)
	currentFilename := reply.OutputFilename
	var dryRun tableDryRunResponse
	var lastErr error

	for attempt := 0; attempt < 3; attempt++ {
		if err := ctx.Err(); err != nil {
			return err
		}
		sourceIDs, templateID, extractErr := extractSpecFileIDs(currentSpec)
		if extractErr == nil {
			if _, ok := filesByID[templateID]; !ok {
				extractErr = fmt.Errorf("template_file_id %s not found in attached files", templateID)
			}
			for _, sid := range sourceIDs {
				if _, ok := filesByID[sid]; !ok {
					extractErr = fmt.Errorf("source file_id %s not found in attached files", sid)
					break
				}
			}
		}
		if extractErr == nil {
			dryRun, lastErr = callTableWorkerDryRun(ctx, storage, tabularFiles, currentSpec)
			if lastErr == nil && dryRun.Status == "PASS" {
				break
			}
		} else {
			lastErr = extractErr
		}
		if attempt == 2 {
			break
		}
		repairStep := executionStep{key: fmt.Sprintf("skill:table-repair:%d", attempt+1), kind: "skill"}
		_ = recordStep(ctx, h.db, h.turn, repairStep, "running", "", "", object{"skillStage": fmt.Sprintf("自动修正映射 (%d/2)", attempt+1)})
		repairPayload := object{
			"request":        question.Content,
			"inspectedFiles": inspected.Files,
			"previousSpec":   json.RawMessage(currentSpec),
			"dryRunError":    fmt.Sprint(lastErr),
			"schemaErrors":   dryRun.SchemaErrors,
			"preflight":      dryRun.PreflightChecks,
		}
		if answers != nil {
			repairPayload["clarifications"] = answers
		}
		if h.agentSkillContext != nil {
			repairPayload["agentEvidence"] = h.agentSkillContext
		}
		repaired, repairErr := h.callTableAnalysisLLM(ctx, input.contextInput, budget, "table_repair", repairPayload)
		if repairErr == nil && repaired.Clarify && validClarificationQuestions(repaired.Questions) {
			next := nextClarification(h.turn.TurnID, prior, answers, turnIntent{Clarify: true, Questions: repaired.Questions}, "missing_details", files)
			if next != nil {
				_ = recordStep(ctx, h.db, h.turn, repairStep, "completed", "", "", object{"skillStage": "需要补充业务口径"})
				h.turn.clarification = next
				metadata["status"] = "needs_input"
				if err := h.saveSkill(ctx, metadata, allIDs, revision); err != nil {
					return err
				}
				return h.finish(ctx, executionStep{key: "harness", kind: "harness"}, `{"skill":"table-transform","terminal":"clarify"}`, false)
			}
		}
		if repairErr != nil || len(repaired.MappingSpec) == 0 {
			code := "TABLE_REPAIR_FAILED"
			if repairErr != nil {
				code = errorCodeOf(repairErr)
			}
			_ = recordStep(ctx, h.db, h.turn, repairStep, "failed", "", code, object{"skillStage": fmt.Sprintf("自动修正映射 (%d/2)", attempt+1)})
			if errors.Is(repairErr, upstreamTimeout) || errors.Is(repairErr, upstreamError) {
				return repairErr
			}
			break
		}
		currentSpec = repaired.MappingSpec
		if strings.TrimSpace(repaired.Summary) != "" {
			currentSummary = strings.TrimSpace(repaired.Summary)
		}
		if strings.TrimSpace(repaired.OutputFilename) != "" {
			currentFilename = repaired.OutputFilename
		}
		_ = recordStep(ctx, h.db, h.turn, repairStep, "completed", "", "", object{"skillStage": fmt.Sprintf("自动修正映射 (%d/2)", attempt+1)})
	}

	if lastErr != nil || dryRun.Status != "PASS" {
		if errors.Is(lastErr, tableWorkerTimeout) || errors.Is(lastErr, tableWorkerQueueTimeout) || errors.Is(lastErr, fileIOTimeout) {
			_ = recordStep(ctx, h.db, h.turn, dryStep, "failed", "", errorCodeOf(lastErr), object{"skillStage": "试算与预校验"})
			return lastErr
		}
		_ = recordStep(ctx, h.db, h.turn, dryStep, "failed", "", "TABLE_DRY_RUN_FAILED", object{"skillStage": "试算与预校验"})
		metadata["status"] = "needs_input"
		_ = h.saveSkill(ctx, metadata, allIDs, revision)
		var detail strings.Builder
		detail.WriteString("映射试算未通过预校验，已暂停生成。请根据以下检查结果补充或调整口径：\n")
		if lastErr != nil {
			detail.WriteString("- 错误详情：" + lastErr.Error() + "\n")
		}
		for _, se := range dryRun.SchemaErrors[:min(5, len(dryRun.SchemaErrors))] {
			raw, _ := marshalJSON(se)
			detail.WriteString("- 数据契约异常：" + string(raw) + "\n")
		}
		for _, chk := range dryRun.PreflightChecks {
			if textValue(chk["status"]) != "PASS" {
				raw, _ := marshalJSON(chk)
				detail.WriteString("- 预对账不平：" + string(raw) + "\n")
			}
		}
		h.turn.directReply = detail.String()
		stage := executionStep{key: "harness", kind: "harness"}
		return h.finish(ctx, stage, `{"skill":"table-transform","terminal":"dry_run_failed"}`, false)
	}

	sourceIDs, templateID, err := extractSpecFileIDs(currentSpec)
	if err != nil {
		return problem(422, "TABLE_MAPPING_INVALID", err.Error())
	}
	outputFilename := cleanTableOutputFilename(currentFilename, filesByID[templateID].Name)
	draftID := uuid.NewString()
	rootTurnID := h.turn.TurnID
	if prior.RootTurnID != "" {
		rootTurnID = prior.RootTurnID
	}
	inspectJSON, err := marshalJSON(inspected.Files)
	if err != nil {
		return err
	}

	if err := recordStep(ctx, h.db, h.turn, dryStep, "completed", "", "", object{
		"skillStage":    "试算与预校验",
		"resultSummary": "预校验通过，等待人工确认",
	}); err != nil {
		return err
	}

	draftPayload := buildTransformDraftPayload(draftID, "pending", outputFilename, currentSummary, currentSpec, filesByID, dryRun)
	h.turn.stagedTransformDraft = &stagedTransformDraft{
		id: draftID, rootTurnID: rootTurnID, filename: outputFilename, summary: currentSummary,
		templateID: templateID, sourceIDs: sourceIDs, inspect: inspectJSON, spec: currentSpec,
		dryRun: dryRun, public: draftPayload,
	}

	if currentSummary == "" {
		currentSummary = fmt.Sprintf("已完成源表与模板「%s」的结构探查、字段映射和试算预检。", filesByID[templateID].Name)
	}
	h.turn.directReply = currentSummary + "\n\n请在下方卡片核对字段映射与前 10 行试算结果，确认无误后点击 **「确认生成成品表」**；如需修改规则或口径，直接回复说明即可重新试算。"
	stage := executionStep{key: "harness", kind: "harness"}
	return h.finish(ctx, stage, `{"skill":"table-transform","terminal":"draft_ready"}`, false)
}

func runTableTransformExecute(ctx context.Context, db *pgxpool.Pool, storage *objectStorage, t *turn) error {
	if tableWorkerSocket() == "" {
		return tableWorkerUnavailable
	}
	draftID := t.transformConfirm.DraftID

	var status, outputFilename, templateID, skillVersion string
	var sourceIDs []string
	var rawSpec json.RawMessage
	err := db.QueryRow(ctx, `SELECT d.status, d.output_filename, d.source_object_ids::text[], d.template_object_id::text,
		d.mapping_spec, COALESCE(t.skill->>'version','')
		FROM table_transform_drafts d JOIN conversation_turns t ON t.id=d.turn_id
		WHERE d.id=$1 AND d.conversation_id=$2 AND d.account_id=$3 AND t.status='completed'
		AND NOT t.skill_evidence_invalid AND NOT (`+agentAdoptedEvidenceRevoked+`)`,
		draftID, t.conversationID, t.accountID).Scan(&status, &outputFilename, &sourceIDs, &templateID, &rawSpec, &skillVersion)
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && status != "pending") {
		return staleTransformDraft
	}
	if err != nil {
		return err
	}

	var revision int64
	if err := db.QueryRow(ctx, "SELECT context_revision FROM conversations WHERE id=$1", t.conversationID).Scan(&revision); err != nil {
		return err
	}

	needed := append(slices.Clone(sourceIDs), templateID)
	slices.Sort(needed)
	needed = slices.Compact(needed)
	files, err := queryRows(ctx, db, `SELECT f.object_id::text, o.object_key, o.filename, o.content_type
		FROM conversation_files f JOIN stored_objects o ON o.id=f.object_id
		WHERE f.conversation_id=$1 AND f.object_id=ANY($2::text[]::uuid[]) AND NOT f.generated`,
		func(row rowScanner) (tableWorkerFile, error) {
			var id, key, name, mimeType string
			err := row.Scan(&id, &key, &name, &mimeType)
			return tableWorkerFile{FileID: strings.ToLower(id), Key: key, Name: name, Kind: documentKind(name, mimeType)}, err
		}, t.conversationID, needed)
	if err != nil {
		return err
	}
	if len(files) != len(needed) {
		return transformSourceMissing
	}

	def, _ := skills.Find(skills.TableTransformID)
	if skillVersion == "" {
		skillVersion = def.Version
	}
	metadata := object{
		"id": def.ID, "version": skillVersion, "name": def.Name,
		"activation": "confirm", "status": "running", "executedDraftId": draftID,
	}
	h := turnHarness{turnExecution: turnExecution{db: db, turn: t}}
	if err := h.saveSkill(ctx, metadata, needed, revision); err != nil {
		return err
	}

	workCtx, cancel := timeouts.Reserve(ctx, timeouts.Current().FileIO)
	defer cancel()

	execStep := executionStep{key: "skill:table-execute", kind: "skill"}
	if err := recordStep(ctx, db, t, execStep, "running", "", "", object{"skillStage": "确定性转换与模板写入"}); err != nil {
		return err
	}
	auditReport, tmpFile, size, err := callTableWorkerExecute(workCtx, storage, files, rawSpec)
	if tmpFile != nil {
		defer func() {
			name := tmpFile.Name()
			_ = tmpFile.Close()
			_ = os.Remove(name)
		}()
	}
	if err != nil {
		_ = recordStep(ctx, db, t, execStep, "failed", "", errorCodeOf(err), object{"skillStage": "确定性转换与模板写入"})
		return err
	}
	if err := recordStep(ctx, db, t, execStep, "completed", "", "", object{"skillStage": "确定性转换与模板写入"}); err != nil {
		return err
	}

	verifyStep := executionStep{key: "skill:table-verify", kind: "skill"}
	if err := recordStep(ctx, db, t, verifyStep, "running", "", "", object{"skillStage": "公式重算与四层对账校验"}); err != nil {
		return err
	}
	if !tableAuditPassed(auditReport) {
		_ = recordStep(ctx, db, t, verifyStep, "failed", "", tableVerifyFailed.Code, object{
			"skillStage":    "公式重算与四层对账校验",
			"resultSummary": "校验门禁未通过，已阻断文件输出",
		})
		t.failedTransformAudit = auditReport
		return problem(422, tableVerifyFailed.Code, formatAuditFailureMessage(auditReport))
	}
	if err := recordStep(ctx, db, t, verifyStep, "completed", "", "", object{
		"skillStage":    "公式重算与四层对账校验",
		"resultSummary": "L1/L2/L3/L4 校验全部通过",
	}); err != nil {
		return err
	}

	// Stage verified .xlsx file into MinIO from temp file stream.
	fileType := exportTypes["xlsx"]
	fileID := uuid.NewString()
	file := storedFile{
		ID: fileID, Name: outputFilename, ContentType: fileType.mime, Size: size, key: "files/" + fileID,
	}
	uploadStep := executionStep{key: "skill:table-upload", kind: "skill"}
	if err := recordStep(ctx, db, t, uploadStep, "running", "", "", object{"skillStage": "保存已核验成品"}); err != nil {
		return err
	}
	if err := stageTransformFile(ctx, db, storage, file, tmpFile); err != nil {
		_ = recordStep(ctx, db, t, uploadStep, "failed", "", errorCodeOf(err), object{"skillStage": "保存已核验成品"})
		return err
	}
	if err := recordStep(ctx, db, t, uploadStep, "completed", "", "", object{"skillStage": "保存已核验成品"}); err != nil {
		return err
	}

	t.stagedTransform = &stagedTransformArtifact{
		File:        file,
		DraftID:     draftID,
		AuditReport: auditReport,
	}
	t.directReply = formatAuditSuccessMarkdown(outputFilename, auditReport)
	return nil
}

func stageTransformFile(ctx context.Context, db *pgxpool.Pool, storage *objectStorage, file storedFile, f *os.File) error {
	if storage == nil {
		return storageUnavailable
	}
	uploadCtx, cancel := context.WithTimeout(ctx, timeouts.Current().FileIO)
	defer cancel()
	if _, err := db.Exec(uploadCtx, `INSERT INTO stored_objects (id,object_key,filename,content_type,size_bytes,cleanup_after)
		VALUES ($1,$2,$3,$4,$5,clock_timestamp()+interval '10 minutes')`,
		file.ID, file.key, file.Name, file.ContentType, file.Size); err != nil {
		return err
	}
	_, err := transaction(uploadCtx, db, pgx.TxOptions{}, func(tx pgx.Tx) (struct{}, error) {
		var zero struct{}
		if err := tx.QueryRow(uploadCtx, "SELECT id FROM stored_objects WHERE id=$1 FOR UPDATE", file.ID).Scan(&file.ID); err != nil {
			return zero, err
		}
		if _, err := f.Seek(0, io.SeekStart); err != nil {
			return zero, exportFailed
		}
		opts := minio.PutObjectOptions{ContentType: file.ContentType, DisableMultipart: file.Size <= 5<<20}
		if _, err := storage.Client.PutObject(uploadCtx, storage.bucket, file.key, f, file.Size, opts); err != nil {
			return zero, fileTransferFailure(uploadCtx)
		}
		return zero, nil
	})
	return err
}

func finishTableTransform(ctx context.Context, tx pgx.Tx, t *turn, failure *apiError, payload object) error {
	if failure != nil {
		if failure.Code == tableVerifyFailed.Code && t.transformConfirm != nil && t.failedTransformAudit != nil {
			_, err := tx.Exec(ctx, `UPDATE table_transform_drafts SET status='failed', result_turn_id=$2, audit_report=$3
				WHERE id=$1 AND status='pending'`, t.transformConfirm.DraftID, t.TurnID, t.failedTransformAudit)
			payload["failedDraftId"] = t.transformConfirm.DraftID
			return err
		}
		return nil
	}
	if draft := t.stagedTransformDraft; draft != nil {
		if t.agentDeadline != nil {
			if err := recordAgentTableAnswer(ctx, tx, t); err != nil {
				return err
			}
		}
		var superseded string
		err := tx.QueryRow(ctx, `WITH changed AS (
			UPDATE table_transform_drafts SET status='superseded'
			WHERE conversation_id=$1 AND account_id=$2 AND status='pending'
			RETURNING id,created_at
		) SELECT id::text FROM changed ORDER BY created_at DESC LIMIT 1`, t.conversationID, t.accountID).Scan(&superseded)
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return err
		}
		if superseded != "" {
			payload["supersededDraftId"] = superseded
		}
		if _, err := tx.Exec(ctx, `INSERT INTO table_transform_drafts
			(id,conversation_id,account_id,turn_id,root_turn_id,status,output_filename,summary,source_object_ids,template_object_id,inspect_summary,mapping_spec,preview,warnings,preflight_checks)
			VALUES ($1,$2,$3,$4,$5,'pending',$6,$7,$8::text[]::uuid[],$9::uuid,$10,$11,$12,$13,$14)`,
			draft.id, t.conversationID, t.accountID, t.TurnID, draft.rootTurnID, draft.filename, draft.summary,
			draft.sourceIDs, draft.templateID, draft.inspect, draft.spec, draft.dryRun.Preview, draft.dryRun.Warnings, draft.dryRun.PreflightChecks); err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `UPDATE conversation_turns SET skill=jsonb_set(skill,'{transformDraft}',$2::jsonb) WHERE id=$1`, t.TurnID, draft.public)
		return err
	}
	if t.stagedTransform == nil {
		return nil
	}
	staged := t.stagedTransform
	file := staged.File
	tag, err := tx.Exec(ctx, "UPDATE stored_objects SET cleanup_after=NULL WHERE id=$1 AND cleanup_after>clock_timestamp()", file.ID)
	if err != nil {
		return err
	}
	if tag.RowsAffected() != 1 {
		return fmt.Errorf("staged transform workbook %s expired before publication", file.ID)
	}
	tag, err = tx.Exec(ctx, `INSERT INTO conversation_files(object_id,conversation_id,message_id,generated,source_kind)
		SELECT $1,m.conversation_id,m.id,true,'generated' FROM conversation_messages m
		WHERE m.id=$2 AND m.conversation_id=$3 AND m.turn_id=$4 AND m.role='assistant'`,
		file.ID, t.AssistantID, t.conversationID, t.TurnID)
	if err != nil {
		return err
	}
	if tag.RowsAffected() != 1 {
		return errors.New("generated transform file has no matching assistant message")
	}
	tag, err = tx.Exec(ctx, `UPDATE table_transform_drafts
		SET status='executed', result_turn_id=$2, result_object_id=$3, audit_report=$4, executed_at=clock_timestamp()
		WHERE id=$1 AND status='pending'`, staged.DraftID, t.TurnID, file.ID, staged.AuditReport)
	if err != nil {
		return err
	}
	if tag.RowsAffected() != 1 {
		return staleTransformDraft
	}
	res := &exportResult{Format: "xlsx", Status: "completed"}
	if _, err := tx.Exec(ctx, "UPDATE conversation_turns SET export_result=$2 WHERE id=$1", t.TurnID, res); err != nil {
		return err
	}
	payload["export"] = res
	payload["artifacts"] = []object{{
		"id": file.ID, "name": file.Name, "format": "xlsx", "contentType": file.ContentType, "size": file.Size,
	}}
	payload["executedDraftId"] = staged.DraftID
	return nil
}

func tableAuditPassed(report object) bool {
	gates, ok := report["gates"].(map[string]any)
	if !ok || textValue(report["status"]) != "PASS" {
		return false
	}
	for _, name := range []string{"L1_schema", "L2_formulas", "L3_reconciliation", "L4_written_values"} {
		gate, ok := gates[name].(map[string]any)
		if !ok || textValue(gate["status"]) != "PASS" {
			return false
		}
	}
	return true
}

func errorCodeOf(err error) string {
	var issue *apiError
	if errors.As(err, &issue) {
		return issue.Code
	}
	return "TABLE_TRANSFORM_FAILED"
}

func formatAuditFailureMessage(report object) string {
	var b strings.Builder
	b.WriteString("数据核验未通过，已阻断成品输出：")
	gates, _ := report["gates"].(map[string]any)
	if l1, ok := gates["L1_schema"].(map[string]any); ok && textValue(l1["status"]) != "PASS" {
		b.WriteString(fmt.Sprintf(" [L1 数据契约错误 %v 处]", l1["errorCount"]))
	}
	if l2, ok := gates["L2_formulas"].(map[string]any); ok && textValue(l2["status"]) != "PASS" {
		if textValue(l2["error"]) == "LIBREOFFICE_UNAVAILABLE" {
			b.WriteString(" [L2 公式重算服务未就绪]")
		} else {
			b.WriteString(fmt.Sprintf(" [L2 公式错误 %v 处，缺少重算值 %v 处]", l2["newErrorCount"], l2["uncachedFormulaCount"]))
		}
	}
	if l3, ok := gates["L3_reconciliation"].(map[string]any); ok && textValue(l3["status"]) != "PASS" {
		b.WriteString(" [L3 金额/指标对账不平]")
	}
	if l4, ok := gates["L4_written_values"].(map[string]any); ok && textValue(l4["status"]) != "PASS" {
		b.WriteString(" [L4 成品行数或单元格内容与既定映射不一致]")
	}
	return b.String()
}

func formatAuditSuccessMarkdown(filename string, report object) string {
	var b strings.Builder
	b.WriteString(fmt.Sprintf("已完成表格转换并生成 **%s**，全部确定性校验均已通过：\n\n", filename))

	if ledgers, ok := report["sourceLedgers"].(map[string]any); ok && len(ledgers) > 0 {
		b.WriteString("### 数据处理台账\n")
		for alias, raw := range ledgers {
			l, _ := raw.(map[string]any)
			b.WriteString(fmt.Sprintf("- 源表 `%s`（%s）：有效明细 **%v** 行（原始 %v 行，过滤空行 %v 行、隐藏行 %v 行）\n",
				alias, textValue(l["sheet"]), l["validRows"], l["rawRows"], l["excludedBlankRows"], l["excludedHiddenRows"]))
		}
		b.WriteString("\n")
	}

	gates, _ := report["gates"].(map[string]any)
	if l3, ok := gates["L3_reconciliation"].(map[string]any); ok {
		if checks, ok := l3["checks"].([]any); ok {
			var rows strings.Builder
			for _, raw := range checks {
				c, _ := raw.(map[string]any)
				if textValue(c["kind"]) != "sum" {
					continue
				}
				recalc := textValue(c["recalculatedTotalValue"])
				if recalc == "" {
					recalc = "—"
				}
				rows.WriteString(fmt.Sprintf("| %s | %s | %s | %s | %s | PASS |\n",
					textValue(c["name"]), textValue(c["sourceSum"]), textValue(c["targetSum"]), recalc, textValue(c["delta"])))
			}
			if rows.Len() > 0 {
				b.WriteString("### 金额与指标守恒对账\n\n")
				b.WriteString("| 核对项 | 源表合计 | 目标写入合计 | 重算汇总值 | 差额 | 结果 |\n")
				b.WriteString("| --- | ---: | ---: | ---: | ---: | --- |\n")
				b.WriteString(rows.String())
				b.WriteString("\n")
			}
		}
	}

	if l2, ok := gates["L2_formulas"].(map[string]any); ok {
		b.WriteString(fmt.Sprintf("### 公式与结构核验\n- 公式总数：%v，错误数：**%v**（重算引擎：`%s`）\n",
			l2["formulaCount"], l2["newErrorCount"], textValue(l2["engine"])))
	}
	if l4, ok := gates["L4_written_values"].(map[string]any); ok {
		if regions, ok := l4["regions"].([]any); ok {
			b.WriteString(fmt.Sprintf("- 已逐项回读 **%d** 个目标区域，核对写入值、空白和行数。\n", len(regions)))
		}
	}
	return b.String()
}
