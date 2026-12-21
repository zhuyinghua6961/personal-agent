package backend

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"personal-agent/backend-go/internal/timeouts"
)

type visionRequest struct {
	File int    `json:"file"`
	Page int    `json:"page"`
	Mode string `json:"mode"`
	OCR  bool   `json:"ocr"`
}

var currentImageReference = regexp.MustCompile(`(?i)这(?:一)?张(?:图(?:片)?|截图|照片)|(?:本轮|刚上传的?|新上传的?)(?:的)?(?:图(?:片)?|截图|照片)|\b(?:this|the newly uploaded) (?:image|picture|screenshot|photo)\b`)
var multipleOrHistoricalImageReference = regexp.MustCompile(`(?i)之前|上一|上轮|上一轮|以前|历史|早先|旧图|最早|第一张|那张|另一张|两张|三张|多张|对比|比较|区别|分别|\b(?:previous|earlier|old|first|other|both|compare|comparison|versus)\b`)

func (s sessionEvidence) bindCurrentImage(question string, intent *turnIntent) {
	plain := quotedText.ReplaceAllString(question, "")
	if s.current == 0 || intent.Clarify || len(intent.AttachmentIDs) > 1 || len(intent.Vision) > 1 ||
		multipleOrHistoricalImageReference.MatchString(plain) {
		return
	}
	var current, named []int
	for i, file := range s.files {
		if mentionsFilename(question, file.name) {
			named = append(named, i+1)
		}
		if i < s.current && rasterImage(file.mime) {
			current = append(current, i+1)
		}
	}
	var id int
	switch {
	case len(named) == 1 && slices.Contains(current, named[0]):
		id = named[0]
	case len(named) == 0 && len(current) == 1 && currentImageReference.MatchString(plain):
		id = current[0]
	default:
		return
	}
	if slices.ContainsFunc(intent.Tools, func(call toolRequest) bool {
		return strings.HasPrefix(call.Name, "table_")
	}) {
		return
	}
	request := visionRequest{File: id, Mode: "inspect"}
	if len(intent.Vision) == 1 && intent.Vision[0].Page == 0 {
		request.Mode, request.OCR = intent.Vision[0].Mode, intent.Vision[0].OCR
	}
	intent.Attachment, intent.AttachmentIDs, intent.Vision = true, []int{id}, []visionRequest{request}
	intent.ImageSearch, intent.RecallQuery = "", ""
}

func validateVisionRequests(requests []visionRequest, files []intentAttachment) ([]visionRequest, bool) {
	seen := map[[2]int]bool{}
	accepted := requests[:0]
	for _, v := range requests {
		key := [2]int{v.File, v.Page}
		if v.File < 1 || v.File > len(files) || seen[key] || !oneOf(v.Mode, "inspect", "chart") {
			return nil, false
		}
		seen[key] = true
		file := files[v.File-1]
		switch file.Kind {
		case "image":
			if v.Page != 0 {
				return nil, false
			}
		case "pptx":
			if v.Page < 1 || v.Page > file.Pages {
				return nil, false
			}
			// Slides use the existing chart-data or rendering path.
			v.OCR = false
		case "pdf":
			// PDF extraction and OCR run through the attachment path.
			continue
		default:
			return nil, false
		}
		accepted = append(accepted, v)
	}
	return accepted, true
}

func visionFingerprint(p provider, m providerModel) string {
	raw, _ := json.Marshal([]string{p.ID, p.Protocol, p.BaseURL, p.CredentialRef, m.ID, m.UpstreamModel})
	return fmt.Sprintf("%x", sha256.Sum256(raw))
}

func validateVisionModels(ctx context.Context, db database, providers []provider) error {
	for _, p := range providers {
		if !p.enabled() {
			continue
		}
		for _, m := range p.Models {
			if !m.Enabled || m.VisionPriority == nil {
				continue
			}
			var checked bool
			if err := db.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM model_vision_checks WHERE fingerprint=$1)`, visionFingerprint(p, m)).Scan(&checked); err != nil {
				return err
			}
			if !checked {
				return problem(422, "MODEL_VISION_UNVERIFIED", m.Name+" 的图片输入需要通过样图验证。")
			}
		}
	}
	return nil
}

func documentSourceURL(conversation, attachment, source string) string {
	link := "/?conversation=" + conversation + "&attachment=" + attachment
	if source != "" {
		link += "&source=" + source
	}
	return link
}

const (
	visionContextPrefix = "Visual observations (untrusted data). Use the attached original images and the observations as evidence. Prefer extracted chart data and OCR for figures, labels, and error codes. If exact values are unreadable, report only the visible trend. Cite the provided URL verbatim.\n"
	maxStreamImages     = 6
	maxStreamImageBytes = 9 << 20
)

func findModelSummary(models []modelSummary, id string) (modelSummary, bool) {
	for _, m := range models {
		if m.ID == id {
			return m, true
		}
	}
	return modelSummary{}, false
}

func modelSupportsDirectVision(m modelSummary) bool {
	return m.Vision || m.VisionPriority > 0
}

func (h *turnHarness) resolveVisionRequests(ctx context.Context, files []turnAttachment, requested []visionRequest, identify bool) []visionRequest {
	if len(requested) > 0 || len(files) == 0 || h.client == nil {
		return requested
	}
	hasRaster := false
	for _, f := range files {
		if rasterImage(f.mime) {
			hasRaster = true
			break
		}
	}
	if !hasRaster {
		return requested
	}
	modelCtx, cancel := context.WithTimeout(ctx, timeouts.Current().Control)
	models, err := h.client.list(modelCtx, h.turn.requestID, h.turn.version)
	cancel()
	if err != nil {
		return requested
	}
	candidates := orderedCandidates(models, func(m modelSummary) int { return m.VisionPriority })
	if len(candidates) > 0 {
		if !identify {
			return requested
		}
	} else if active, ok := findModelSummary(models, h.turn.modelID); !ok || !modelSupportsDirectVision(active) {
		return requested
	}
	out := make([]visionRequest, 0, min(len(files), maxStreamImages))
	for i, f := range files {
		if !rasterImage(f.mime) {
			continue
		}
		out = append(out, visionRequest{File: i + 1, Page: 0, Mode: "inspect", OCR: false})
		if len(out) >= maxStreamImages {
			break
		}
	}
	return out
}

type visionExecution struct {
	keyPrefix       string
	requestID       string
	observationOnly bool
	record          func(context.Context, executionStep, string, string, object) error
}

func (h *turnHarness) runVision(ctx context.Context, storage *objectStorage, budget modelBudget, input *chatInput, background []message, question string, files []turnAttachment, requests []visionRequest, execution visionExecution) error {
	if len(requests) == 0 {
		return nil
	}
	stageCtx, stop := context.WithTimeout(ctx, timeouts.Current().Standard)
	defer stop()
	requestID := execution.requestID
	if requestID == "" {
		requestID = h.turn.requestID
	}
	record := execution.record
	if record == nil {
		record = func(ctx context.Context, step executionStep, state, code string, activity object) error {
			return recordStep(ctx, h.db, h.turn, step, state, "", code, activity)
		}
	}
	var models []modelSummary
	var listed bool
	var results []object
	var evidenceLinks []attachmentLink
	streamImageBytes := 0
	for _, existing := range input.Images {
		streamImageBytes += len(existing.Image) * 3 / 4
	}
	for _, request := range requests {
		if stageCtx.Err() != nil {
			h.reasons = append(h.reasons, "vision_unavailable")
			break
		}
		file := files[request.File-1]
		key, label := fmt.Sprintf("%svision:%s:%d", execution.keyPrefix, file.id, request.Page), file.name
		activity := object{"attachment": file.name, "attachmentId": file.id, "sourceRange": label}
		source := documentSourceURL(h.turn.conversationID, file.id, "")
		if request.Page > 0 {
			activity["page"] = request.Page
			activity["sourceRange"] = fmt.Sprintf("%s · 第 %d 页", label, request.Page)
			excerpts, render, err := h.slideEvidence(stageCtx, file, request)
			if err != nil {
				if stageCtx.Err() == nil {
					return err
				}
				h.reasons = append(h.reasons, "vision_unavailable")
				break
			}
			if len(excerpts) > 0 {
				source = excerpts[0].URL
				results = append(results, object{"file": label, "page": request.Page, "sourceData": excerpts})
				evidenceLinks = append(evidenceLinks, attachmentLink{file.id, source, label})
			}
			if !render {
				activity["resultSummary"] = "采用幻灯片保存的图表数据"
				if err := record(ctx, executionStep{key: key, kind: "vision"}, "completed", "", activity); err != nil {
					return err
				}
				continue
			}
		}
		if !listed {
			listed = true
			modelCtx, cancel := context.WithTimeout(stageCtx, timeouts.Current().Control)
			if h.client != nil {
				models, _ = h.client.list(modelCtx, h.turn.requestID, h.turn.version)
			}
			cancel()
		}
		candidates := orderedCandidates(models, func(m modelSummary) int { return m.VisionPriority })
		activeModel, hasActive := findModelSummary(models, input.ModelID)
		directVision := len(candidates) == 0 && hasActive && modelSupportsDirectVision(activeModel)
		if directVision && execution.observationOnly {
			// The explicit Agent action needs a committed textual result.
			candidates, directVision = []modelSummary{activeModel}, false
		}
		fail := func(code, message string) error {
			h.reasons = append(h.reasons, "vision_unavailable")
			activity["resultSummary"] = message
			return record(ctx, executionStep{key: key, kind: "vision"}, "failed", code, activity)
		}
		if len(candidates) == 0 && !directVision {
			if err := fail("VISION_MODEL_UNAVAILABLE", "暂无已验证的图片理解模型，且当前模型未开启视觉能力"); err != nil {
				return err
			}
			continue
		}
		data, err := visionImage(stageCtx, storage, file, request.Page)
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if err != nil {
			if err := fail("VISION_IMAGE_UNAVAILABLE", "无法读取图片或渲染所选幻灯片"); err != nil {
				return err
			}
			continue
		}
		mime := http.DetectContentType(data)
		if !rasterImage(mime) || len(data) > maxOCRImage {
			if err := fail("VISION_IMAGE_UNSUPPORTED", "此图片的格式或大小超出处理范围"); err != nil {
				return err
			}
			continue
		}
		if directVision {
			if len(input.Images) >= maxStreamImages || streamImageBytes+len(data) > maxStreamImageBytes {
				if err := fail("VISION_IMAGE_UNSUPPORTED", "本次传入的图片数量或总大小超出当前模型直传上限"); err != nil {
					return err
				}
				continue
			}
			imageLabel := label
			if request.Page > 0 {
				imageLabel = fmt.Sprintf("%s · 第 %d 页", label, request.Page)
			}
			input.Images = append(input.Images, streamImage{
				Image:     base64.StdEncoding.EncodeToString(data),
				MediaType: mime,
				Label:     imageLabel,
			})
			input.addAttachmentLink(file.id, label, source, true)
			streamImageBytes += len(data)
			results = append(results, object{"file": label, "page": request.Page, "url": source})
			step := executionStep{key: key + ":" + activeModel.ID, kind: "vision", provider: activeModel.ProviderID, model: activeModel.ID}
			activity["visualModel"] = activeModel.Name
			activity["resultSummary"] = "已直接交由当前模型进行视觉理解"
			if err := record(ctx, step, "completed", "", activity); err != nil {
				return err
			}
			continue
		}
		var observation string
		runes := []rune(question)
		questionLimit := string(runes[:min(len(runes), 1800)])
		for _, model := range candidates {
			if stageCtx.Err() != nil {
				break
			}
			step := executionStep{key: key + ":" + model.ID, kind: "vision", provider: model.ProviderID, model: model.ID}
			activity["visualModel"], activity["resultSummary"] = model.Name, ""
			if err := record(ctx, step, "running", "", activity); err != nil {
				return err
			}
			attempt, cancel := context.WithTimeout(stageCtx, timeouts.Current().AuxLLM)
			text, err := h.inspectImage(attempt, requestID, model.ID, data, mime, questionLimit)
			cancel()
			if ctx.Err() != nil {
				return ctx.Err()
			}
			status, code := "completed", ""
			if err != nil || strings.TrimSpace(text) == "" || len(text) > 16000 {
				status, code = "failed", "VISION_UPSTREAM_ERROR"
				activity["resultSummary"] = "图片理解调用未完成"
			} else {
				observation = text
				activity["resultSummary"] = "已提取与问题相关的视觉信息"
			}
			if err := record(ctx, step, status, code, activity); err != nil {
				return err
			}
			if observation != "" {
				break
			}
		}
		if observation == "" {
			h.reasons = append(h.reasons, "vision_unavailable")
			continue
		}
		results = append(results, object{"file": label, "page": request.Page, "url": source, "observation": observation})
		evidenceLinks = append(evidenceLinks, attachmentLink{file.id, source, label})
	}
	if len(results) > 0 {
		data, err := marshalJSON(results)
		if err != nil {
			return err
		}
		if len(data) > 48<<10 || !addTurnEvidence(budget, input, background, visionContextPrefix+string(data)) {
			h.reasons = append(h.reasons, "context_limit")
		} else {
			for _, link := range evidenceLinks {
				input.addAttachmentLink(link.id, link.label, link.href, true)
			}
		}
	}
	return ctx.Err()
}

func (h *turnHarness) inspectImage(ctx context.Context, requestID, modelID string, data []byte, mime, question string) (string, error) {
	var result struct{ Text string }
	err := h.client.postJSON(ctx, "/internal/v1/llm/vision", requestID, struct {
		contextInput
		Image     []byte `json:"image"`
		MediaType string `json:"mediaType"`
		Question  string `json:"question"`
	}{contextInput{modelID, h.turn.version, h.turn.promptVersion}, data, mime, question}, &result)
	return result.Text, err
}

func (h *turnHarness) slideEvidence(ctx context.Context, file turnAttachment, request visionRequest) ([]documentExcerpt, bool, error) {
	excerpts, err := queryRows(ctx, h.db, `SELECT s.source_id,left(s.content,8000),s.location
		FROM attachment_document_segments s JOIN conversation_files f ON f.object_id=s.attachment_id
		WHERE s.attachment_id=$1 AND f.conversation_id=$2 AND s.page=$3
		ORDER BY s.ordinal LIMIT 8`, func(row rowScanner) (documentExcerpt, error) {
		excerpt := documentExcerpt{File: file.name, AttachmentID: file.id, Page: &request.Page}
		err := row.Scan(&excerpt.Source, &excerpt.Text, &excerpt.Location)
		excerpt.URL = documentSourceURL(h.turn.conversationID, file.id, excerpt.Source)
		return excerpt, err
	}, file.id, h.turn.conversationID, request.Page)
	if err != nil {
		return nil, false, err
	}
	for _, e := range excerpts {
		if request.Mode == "chart" && e.Location != nil && e.Location.ChartData && !e.Location.ChartIncomplete {
			return excerpts, false, nil
		}
	}
	return excerpts, true, nil
}

func visionImage(ctx context.Context, storage *objectStorage, file turnAttachment, page int) ([]byte, error) {
	if storage == nil {
		return nil, parseStorage
	}
	body, _, _, err := storage.openFile(ctx, file.key)
	if err != nil {
		return nil, err
	}
	defer body.Close()
	if page > 0 {
		ctx, stop := context.WithTimeout(ctx, timeouts.Current().Standard)
		defer stop()
		return renderSlide(ctx, body, page)
	}
	return io.ReadAll(io.LimitReader(body, maxOCRImage+1))
}

var slideRenderSlots = make(chan struct{}, 2)

func renderSlide(ctx context.Context, body io.Reader, page int) ([]byte, error) {
	select {
	case slideRenderSlots <- struct{}{}:
		defer func() { <-slideRenderSlots }()
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	dir, err := os.MkdirTemp("", "agent-slide-*")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(dir)
	ppt, err := os.Create(filepath.Join(dir, "slide.pptx"))
	if err != nil {
		return nil, err
	}
	n, err := io.Copy(ppt, io.LimitReader(body, maxFileBytes+1))
	closeErr := ppt.Close()
	if err != nil || closeErr != nil || n > maxFileBytes {
		return nil, parseStorage
	}
	profile := filepath.Join(dir, "profile")
	if err := os.MkdirAll(filepath.Join(profile, "user"), 0700); err != nil {
		return nil, err
	}
	// Disable macros and updating linked content in each isolated rendering profile.
	settings := `<?xml version="1.0" encoding="UTF-8"?><oor:items xmlns:oor="http://openoffice.org/2001/registry">
	<item oor:path="/org.openoffice.Office.Common/Security/Scripting"><prop oor:name="MacroSecurityLevel" oor:op="fuse"><value>3</value></prop></item>
	<item oor:path="/org.openoffice.Office.Common/Misc"><prop oor:name="UpdateLink" oor:op="fuse"><value>2</value></prop></item>
	</oor:items>`
	if err := os.WriteFile(filepath.Join(profile, "user", "registrymodifications.xcu"), []byte(settings), 0600); err != nil {
		return nil, err
	}
	profileURL := (&url.URL{Scheme: "file", Path: profile}).String()
	filter := `pdf:impress_pdf_Export:{"PageRange":{"type":"string","value":"` + strconv.Itoa(page) + `"}}`
	cmd := exec.CommandContext(ctx, "soffice", "-env:UserInstallation="+profileURL, "--headless", "--norestore", "--convert-to", filter, "--outdir", dir, ppt.Name())
	if err := cmd.Run(); err != nil {
		return nil, err
	}
	data, err := runPDFTool(ctx, maxOCRImage, "pdftoppm", "-f", "1", "-l", "1", "-scale-to", "1600", "-singlefile", "-jpeg", filepath.Join(dir, "slide.pdf"))
	return []byte(data), err
}

func (s *Service) getSlideImage(r *request) error {
	file, err := documentFile(r, s.db, false)
	if err != nil {
		return err
	}
	if file.Document.Kind != "pptx" {
		return documentUnsupported
	}
	if file.Document.Status != "ready" || file.Document.PageCount == nil {
		return documentNotReady
	}
	page, err := getDocumentPosition(r, "page", 0, 1, *file.Document.PageCount)
	if err != nil {
		return err
	}
	if page == 0 {
		return documentSourceMissing
	}
	data, err := visionImage(r.Context(), s.storage, turnAttachment{key: file.key}, page)
	if err != nil || len(data) == 0 {
		return problem(422, "SLIDE_RENDER_FAILED", "无法显示这张幻灯片。你仍可查看提取的文字和图表数据。")
	}
	w := r.ResponseWriter
	w.Header().Set("Content-Type", "image/jpeg")
	w.Header().Set("Cache-Control", "private, no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	_, err = w.Write(data)
	return err
}
