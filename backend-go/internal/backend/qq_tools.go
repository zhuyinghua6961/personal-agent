package backend

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"

	"personal-agent/backend-go/internal/im"
	"personal-agent/backend-go/internal/qqbot"
	"personal-agent/backend-go/internal/skills"
)

func qqStep(source im.Input, key, kind, provider, model, code, summary string, start time.Time) {
	if source.Trace == nil {
		return
	}
	status := "completed"
	if code != "" {
		status = "failed"
	}
	end := time.Now()
	source.Trace(im.Step{ID: key, Kind: kind, Status: status, ProviderID: provider, ModelID: model,
		ErrorCode: code, Summary: summary, StartedAt: start, FinishedAt: end, DurationMs: end.Sub(start).Milliseconds()})
}

func (s *Service) qqIntent(ctx context.Context, id string, config contextInput, source im.Input, links []intentLink, attachments []intentAttachment) turnIntent {
	if source.Text == "" {
		return turnIntent{}
	}
	models, err := s.runtime.list(ctx, id, config.Version)
	if err != nil {
		return turnIntent{}
	}
	req := intentQuestion{Question: source.Text, WebAllowed: source.ToolsAllowed,
		Links: links, HasAttachments: len(attachments) > 0, Attachments: attachments, Date: source.At.UTC().Format(time.DateOnly), ReferenceTime: source.At.UTC().Format(time.RFC3339), TimeZone: "UTC"}
	for index, model := range orderedCandidates(models, func(m modelSummary) int { return m.IntentPriority }) {
		start := time.Now()
		attempt, stop := context.WithTimeout(ctx, 8*time.Second)
		var result struct{ Text, ModelID string }
		err := s.runtime.postJSON(attempt, "/internal/v1/llm/intent", id, struct {
			contextInput
			intentQuestion
		}{contextInput{ModelID: model.ID, Version: config.Version, PromptVersion: config.PromptVersion}, req}, &result)
		stop()
		var plan turnIntent
		if err == nil {
			plan, err = parseTurnIntent(result.Text, req)
		}
		code := ""
		if err != nil {
			code = "QQ_INTENT_FAILED"
		}
		qqStep(source, fmt.Sprintf("intent:%d", index), "intent", model.ProviderID, model.ID, code, "", start)
		if err == nil {
			return plan
		}
		if index == 1 || ctx.Err() != nil {
			break
		}
	}
	return turnIntent{}
}

func qqExplicitSearch(text string) string {
	for _, prefix := range []string{"/搜索 ", "联网搜索 ", "帮我联网搜索", "联网搜索", "请搜索", "搜索一下"} {
		if value, ok := strings.CutPrefix(text, prefix); ok {
			value := strings.TrimSpace(value)
			if utf8.RuneCountInString(value) <= maxSearchTopic && !privateSearchText.MatchString(value) {
				return value
			}
		}
	}
	return ""
}

func (s *Service) qqToolEvidence(ctx context.Context, id string, config contextInput, source im.Input) []string {
	if source.Text == "" && len(source.Images) == 0 && len(source.Attachments) == 0 {
		return nil
	}
	ctx, cancel := context.WithTimeout(ctx, 55*time.Second)
	defer cancel()
	links, _ := linkCandidates(source.Text, nil)
	explicitQuery := qqExplicitSearch(source.Text)
	plan := turnIntent{}
	var docs []qqDocument
	var files []intentAttachment
	var evidence []string
	// External intent models receive only the current message, under the same
	// consent as the external tools. Explicit local commands work independently.
	if source.ToolsAllowed {
		docs, files, evidence = s.qqDocuments(ctx, id, source)
		for range source.Images {
			files = append(files, intentAttachment{ID: len(files) + 1, Name: "QQ 图片", Kind: "image"})
		}
		plan = s.qqIntent(ctx, id, config, source, links, files)
	}
	if explicitQuery != "" {
		plan.Web, plan.Topic, plan.Clarify = "search", explicitQuery, false
	}
	if plan.Web == "" && len(links) > 0 {
		plan.Web, plan.Links = "read", []int{1}
	}
	if value, ok := strings.CutPrefix(source.Text, "/计算 "); ok {
		args, _ := json.Marshal(object{"expression": strings.TrimSpace(value)})
		plan.Tools = []toolRequest{{Name: "calculator", Args: args}}
	}
	for index, call := range plan.Tools {
		start := time.Now()
		var output any
		var err error
		switch call.Name {
		case "calculator":
			output, err = calculateTool(call.Args)
		case "current_time", "date_add", "date_diff", "timezone_convert":
			output, err = dateTool(call.Name, call.Args, source.At, "UTC")
		default:
			_, output, err = executeTableTool(call, func(selected tableRange) ([]tableRow, error) { return qqLoadTable(docs, selected) })
		}
		code := ""
		if err == nil {
			data, _ := json.Marshal(output)
			if len(data) <= 16<<10 {
				evidence = append(evidence, "本地工具 "+call.Name+" "+string(data))
			} else {
				code = "QQ_TOOL_RESULT_TOO_LARGE"
				evidence = append(evidence, "本地工具结果超出消息预算，请缩小计算范围。")
			}
		} else {
			code = "QQ_TOOL_INPUT_INVALID"
		}
		qqStep(source, fmt.Sprintf("tool:%d", index), "tool", "", "", code, call.Name, start)
	}
	web := !plan.Clarify && (plan.searches() || plan.reads())
	if !source.ToolsAllowed {
		if web || len(source.Images) > 0 || len(source.Attachments) > 0 {
			qqStep(source, "tool:consent", "tool", "", "", "QQ_TOOL_CONSENT_REQUIRED", "", time.Now())
			evidence = append(evidence, "当前聊天已关闭外部工具。请用户发送 /工具同意 恢复。")
		}
		return evidence
	}
	var reads []string
	if web && plan.reads() {
		for _, link := range plan.Links {
			reads = append(reads, links[link-1].URL)
		}
	}
	if web && plan.searches() && plan.Topic != "" {
		start := time.Now()
		result := s.runtime.builtinTool(ctx, id, webSearch, builtinSearchInput{Query: plan.Topic, Count: 5})
		qqStep(source, "web:search", string(webSearch), builtinProvider, "", result.ErrorCode,
			fmt.Sprintf("%d 条结果", len(result.Sources)), start)
		if result.ErrorCode != "" {
			evidence = append(evidence, "网页搜索未成功，错误代码 "+result.ErrorCode+"。")
			result.Sources = nil
		}
		if result.ErrorCode == "" && len(result.Sources) == 0 {
			evidence = append(evidence, "网页搜索未返回结果。")
		}
		for _, result := range result.Sources[:min(len(result.Sources), 5)] {
			if address := searchEvidenceURL(result.URL); address != "" {
				evidence = append(evidence, qqWebEvidence(address, result))
				if len(reads) < 2 && strings.HasPrefix(plan.Web, "search_then_read") {
					reads = append(reads, address)
				}
			}
		}
	}
	for index, address := range reads[:min(len(reads), 3)] {
		start := time.Now()
		attempt, stop := context.WithTimeout(ctx, 12*time.Second)
		result := s.runtime.builtinTool(attempt, id, webFetch, builtinFetchInput{URL: address})
		stop()
		qqStep(source, fmt.Sprintf("web:fetch:%d", index), string(webFetch), builtinProvider, "", result.ErrorCode,
			fmt.Sprintf("%d 篇网页", len(result.Sources)), start)
		if result.ErrorCode != "" {
			evidence = append(evidence, "网页读取未成功，错误代码 "+result.ErrorCode+"。")
			continue
		}
		for _, result := range result.Sources {
			if normalizeWebURL(result.URL) == address && strings.TrimSpace(result.Text) != "" {
				evidence = append(evidence, qqWebEvidence(address, result))
			}
		}
	}
	for index, address := range source.Images {
		start := time.Now()
		data, mime, loadErr := s.qqImage(ctx, address)
		code, text := "OCR_SOURCE_UNAVAILABLE", ""
		if loadErr == nil {
			text, code = s.qqOCR(ctx, id, data, mime)
		}
		qqStep(source, fmt.Sprintf("ocr:%d", index), "ocr", builtinProvider, "", code, fmt.Sprintf("图片 %d", index+1), start)
		if text != "" {
			evidence = append(evidence, fmt.Sprintf("图片 %d OCR 文本\n%s", index+1, text))
		}
		if code != "" {
			evidence = append(evidence, fmt.Sprintf("图片 %d OCR 未完成，错误代码 %s。", index+1, code))
		}
		for _, requested := range plan.Vision {
			if loadErr == nil && requested.File == len(source.Attachments)+index+1 {
				if observation := s.qqVision(ctx, id, config, source, data, mime, index); observation != "" {
					evidence = append(evidence, fmt.Sprintf("图片 %d 视觉理解\n%s", index+1, observation))
				}
				break
			}
		}
	}
	return evidence
}

func qqWebEvidence(address string, result builtinSource) string {
	return fmt.Sprintf("网页 %s\n标题 %s\n%s", address, qqClip(result.Title, 200), qqClip(result.Text, 1500))
}

func qqClip(value string, max int) string {
	runes := []rune(value)
	return string(runes[:min(max, len(runes))])
}

func (s *Service) qqImage(ctx context.Context, address string) ([]byte, string, error) {
	if s.qqMediaReader != nil {
		return s.qqMediaReader(ctx, address, maxOCRImage)
	}
	return qqbot.ReadImage(ctx, address)
}

func (s *Service) qqOCR(ctx context.Context, id string, data []byte, mime string) (string, string) {
	attempt, stop := context.WithTimeout(ctx, 18*time.Second)
	defer stop()
	result := s.runtime.builtinTool(attempt, id, ocr, builtinImage{Image: data, MediaType: mime})
	if result.ErrorCode != "" {
		return "", result.ErrorCode
	}
	if len(result.Pages) != 1 || result.Pages[0].Index != 0 {
		return "", "BUILTIN_INVALID_RESPONSE"
	}
	code := ""
	if result.Pages[0].FinishReason == "length" {
		code = "OCR_OUTPUT_TRUNCATED"
	}
	return qqClip(strings.TrimSpace(result.Pages[0].Text), 2500), code
}

func (s *Service) qqVision(ctx context.Context, id string, config contextInput, source im.Input, image []byte, mime string, index int) string {
	models, err := s.runtime.list(ctx, id, config.Version)
	if err != nil {
		return ""
	}
	candidates := orderedCandidates(models, func(m modelSummary) int { return m.VisionPriority })
	if len(candidates) == 0 {
		if active, ok := findModelSummary(models, config.ModelID); ok && modelSupportsDirectVision(active) {
			candidates = []modelSummary{active}
		}
	}
	for attempt, model := range candidates {
		start := time.Now()
		var output struct{ Text string }
		call, stop := context.WithTimeout(ctx, 10*time.Second)
		err := s.runtime.postJSON(call, "/internal/v1/llm/vision", id, struct {
			contextInput
			Image     []byte `json:"image"`
			MediaType string `json:"mediaType"`
			Question  string `json:"question"`
		}{contextInput{model.ID, config.Version, config.PromptVersion}, image, mime, qqClip(source.Text, 1800)}, &output)
		stop()
		code := "VISION_UPSTREAM_ERROR"
		if err == nil && strings.TrimSpace(output.Text) != "" {
			code = ""
		}
		qqStep(source, fmt.Sprintf("vision:%d:%d", index, attempt), "vision", model.ProviderID, model.ID, code, "", start)
		if code == "" {
			return qqClip(output.Text, 2500)
		}
		if attempt == 1 || ctx.Err() != nil {
			break
		}
	}
	return ""
}

func (s *Service) qqSkill(ctx context.Context, source im.Input) string {
	if source.Owner == "" || !skillCallPrefix.MatchString(source.Text) {
		return ""
	}
	start := time.Now()
	catalog, err := accountSkillCatalog(ctx, s.db, source.Owner, false)
	if err != nil {
		qqStep(source, "skill", "skill", "", "", "QQ_SKILL_CATALOG_UNAVAILABLE", "", start)
		return ""
	}
	id, err := resolveNamedSkill(source.Text, catalog)
	if err != nil {
		qqStep(source, "skill", "skill", "", "", "QQ_SKILL_UNAVAILABLE", "", start)
		return "请求的技能当前不可用，请明确告知。"
	}
	for _, item := range catalog {
		if item.ID != id || item.State != skillEnabled {
			continue
		}
		instructions := item.Prompt
		switch {
		case id == skills.CreatorID || (item.Source != "builtin" && !item.Published):
			qqStep(source, "skill", "skill", "", "", "QQ_SKILL_REQUIRES_WEB", "", start)
			return "该技能需从网页工作区调用，请明确告知。"
		case item.Source != "builtin":
			err = s.db.QueryRow(ctx, `SELECT instructions FROM marketplace_skills
				WHERE id=$1 AND published_at IS NOT NULL AND version=$2`, id, item.Version).Scan(&instructions)
			if err != nil {
				qqStep(source, "skill", "skill", "", "", "QQ_SKILL_UNAVAILABLE", "", start)
				return "请求的技能当前不可用，请明确告知。"
			}
		}
		qqStep(source, "skill", "skill", "", "", "", id, start)
		return qqClip(instructions, 4000)
	}
	return ""
}
