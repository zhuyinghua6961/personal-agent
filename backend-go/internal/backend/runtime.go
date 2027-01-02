package backend

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"

	"personal-agent/backend-go/internal/timeouts"
)

const runtimeBodyLimit = 128 * 1024
const internalContextBodyLimit = 16 << 20

var (
	llmInvalid            = invalid("请求格式无效")
	modelMissing          = problem(404, "MODEL_NOT_FOUND", "模型不可用")
	llmTooLarge           = problem(413, "PAYLOAD_TOO_LARGE", "请求体超过大小限制")
	upstreamError         = problem(502, "UPSTREAM_ERROR", "模型暂时不可用")
	upstreamTimeout       = problem(504, "UPSTREAM_TIMEOUT", "模型调用超时")
	inputTooShort         = problem(422, "INPUT_TOO_SHORT", "模型要求更长的输入，请补充问题细节，或切换模型。")
	contextTooLarge       = problem(422, "CONTEXT_LIMIT", "当前消息超出模型可用的上下文空间，请缩短消息或切换到上下文更长的模型。")
	summaryTooLarge       = problem(422, "CONTEXT_SUMMARY_LIMIT", "现有对话摘要超出模型可用的上下文空间，请切换到上下文更长的模型。")
	modelOutputInvalid    = problem(502, "MODEL_OUTPUT_INVALID", "模型输出不符合要求。")
	modelOutputIncomplete = problem(502, "MODEL_OUTPUT_INCOMPLETE", "模型输出未完成。")
	modelFormatRejected   = problem(502, "MODEL_FORMAT_REJECTED", "模型供应商未接受指定的输出格式。")
)

type runtimeClient struct {
	base, token string
	timeout     time.Duration
	client      http.Client
}

func newRuntimeClient() (*runtimeClient, error) {
	raw, token := os.Getenv("LLM_RUNTIME_URL"), os.Getenv("RUNTIME_SERVICE_TOKEN")
	if raw == "" && token == "" {
		return nil, nil
	}
	u, err := trustedURL(raw, "127.0.0.1", "localhost", "::1")
	if err != nil || u.RawQuery != "" || u.ForceQuery || (u.EscapedPath() != "" && u.EscapedPath() != "/") {
		return nil, fmt.Errorf("LLM_RUNTIME_URL must be an HTTPS origin or a local HTTP origin")
	}
	if !bearerToken.MatchString(token) {
		return nil, fmt.Errorf("RUNTIME_SERVICE_TOKEN must be a non-empty Bearer token")
	}
	if err := timeouts.Validate(); err != nil {
		return nil, err
	}
	settings := timeouts.Current()
	return &runtimeClient{strings.TrimRight(u.String(), "/"), token, settings.LLM,
		http.Client{Transport: settings.Transport(), CheckRedirect: noRedirect}}, nil
}

type message struct {
	Role    string `json:"role"`
	Content string `json:"content"`
}

type streamImage struct {
	Image     string `json:"image"`
	MediaType string `json:"mediaType"`
	Label     string `json:"label,omitempty"`
}

type modelSummary struct {
	BillingQuote     *publishedBillingQuote `json:"billingQuote,omitempty"`
	ID               string                 `json:"id"`
	Name             string                 `json:"name"`
	ProviderID       string                 `json:"providerId"`
	ProviderName     string                 `json:"providerName"`
	WebTools         bool                   `json:"webTools,omitempty"`
	WebToolsProtocol string                 `json:"webToolsProtocol,omitempty"`
	ChatEnabled      *bool                  `json:"chatEnabled,omitempty"`
	Vision           bool                   `json:"vision,omitempty"`
	VisionPriority   int                    `json:"visionPriority,omitempty"`
	OCRPriority      int                    `json:"ocrPriority,omitempty"`
	IntentPriority   int                    `json:"intentPriority,omitempty"`
	ContextWindow    int                    `json:"contextWindow,omitempty"`
	OutputReserve    int                    `json:"outputReserve,omitempty"`
	Tokenizer        string                 `json:"tokenizer,omitempty"`
	Thinking         *reasoningCapabilities `json:"thinking,omitempty"`
}

func (m modelSummary) chatAvailable() bool { return m.ChatEnabled == nil || *m.ChatEnabled }

type contextInput struct {
	ModelID       string  `json:"modelId"`
	Version       *string `json:"configVersionId,omitempty"`
	PromptVersion string  `json:"promptVersion,omitempty"`
}

type chatInput struct {
	agentFiles                  []turnAttachment
	agentMCPPlan                []toolRequest
	agentBudget                 modelBudget
	agentAnswerSkill            string
	agentPreferredSkill         string
	agentClarification          turnClarification
	agentClarificationAnswers   *clarificationContext
	agentEvidenceRevision       int64
	BillingPurpose              string `json:"billingPurpose,omitempty"`
	BillingAttempt              string `json:"billingAttempt,omitempty"`
	billingInput, billingOutput int
	exportWorkbook              bool
	exportRangeReview           bool
	exportDocument              bool
	webSubmissions              []webSubmission
	reusedAttachmentIDs         []string
	recalledMessageLinks        []string
	documentReadNotice          string
	quotedMessage               bool
	attachmentLinks             []attachmentLink
	attachmentLinkPriority      int
	deferredCompression         *deferredCompression
	sessionAttachmentIDs        []string
	turnMessages                []message
	projectSources              []projectSource
	ProjectInstructions         string `json:"projectInstructions,omitempty"`
	skillCoverage               object
	skillLocalOnly              bool
	skillNeedsInput             bool
	ConversationID              string `json:"conversationId,omitempty"`
	contextInput
	Preferences       *chatPreferences `json:"preferences,omitempty"`
	Messages          []message        `json:"messages"`
	Images            []streamImage    `json:"images,omitempty"`
	createSkill       bool
	SkillInstructions string               `json:"skillInstructions,omitempty"`
	ThinkingMode      string               `json:"thinkingMode,omitempty"`
	ThinkingEffort    string               `json:"thinkingEffort,omitempty"`
	AgentStep         *agentModelStep      `json:"agentStep,omitempty"`
	OutputContract    *modelOutputContract `json:"outputContract,omitempty"`
}

func (c *runtimeClient) call(ctx context.Context, path, id string, body any) (*http.Response, error) {
	var reader io.Reader
	method, contentType := "GET", ""
	if body != nil {
		if input, ok := body.(chatInput); ok && path == "/internal/v1/llm/stream" {
			if input.BillingAttempt != "" {
				input.BillingPurpose = "metered"
			} else if os.Getenv("BILLING_METERING_TOKEN") != "" && input.BillingPurpose == "" {
				input.BillingPurpose = "unmetered"
			}
			body = input
		}
		data, err := marshalJSON(body)
		if err != nil {
			return nil, err
		}
		method, contentType, reader = "POST", "application/json", bytes.NewReader(data)
	}
	return c.callWithBody(ctx, method, path, id, contentType, reader)
}

type runtimeDeadlineKey struct{}
type modelTurnKey struct{}
type imJobKey struct{}

func (c *runtimeClient) callWithBody(ctx context.Context, method, path, id, contentType string, body io.Reader) (*http.Response, error) {
	req, err := http.NewRequestWithContext(ctx, method, c.base+path, body)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+c.token)
	if deadline, ok := ctx.Value(runtimeDeadlineKey{}).(time.Time); ok {
		timeouts.SetDeadline(req, deadline)
	} else if deadline, ok := ctx.Deadline(); ok {
		timeouts.SetDeadline(req, deadline)
	}
	if contentType != "" {
		req.Header.Set("Content-Type", contentType)
	}
	if id != "" {
		req.Header.Set("X-Request-Id", id)
	}
	if turnID, ok := ctx.Value(modelTurnKey{}).(string); ok {
		req.Header.Set("X-Turn-Id", turnID)
	}
	if jobID, ok := ctx.Value(imJobKey{}).(string); ok {
		req.Header.Set("X-IM-Job-Id", jobID)
	}
	return c.client.Do(req)
}

func readRuntimeJSON(reader io.Reader, dest any) error {
	data, err := io.ReadAll(io.LimitReader(reader, (8<<20)+1))
	if err != nil {
		return err
	}
	if len(data) > 8<<20 {
		return upstreamError
	}
	return json.Unmarshal(data, dest)
}

func runtimeStatus(res *http.Response) error {
	if res.StatusCode == 200 {
		return nil
	}
	if res.StatusCode == 504 {
		return upstreamTimeout
	}
	if res.StatusCode == 404 || res.StatusCode == 422 || res.StatusCode == 502 {
		var payload struct{ Error apiError }
		if readRuntimeJSON(res.Body, &payload) == nil {
			return runtimeErrorCode(payload.Error.Code)
		}
	}
	return upstreamError
}

func runtimeErrorCode(code string) error {
	switch code {
	case "MODEL_NOT_FOUND":
		return modelMissing
	case "INPUT_TOO_SHORT":
		return inputTooShort
	case "CONTEXT_LIMIT":
		return contextTooLarge
	case "UPSTREAM_TIMEOUT":
		return upstreamTimeout
	case "MODEL_OUTPUT_INVALID":
		return modelOutputInvalid
	case "MODEL_OUTPUT_INCOMPLETE":
		return modelOutputIncomplete
	case "MODEL_FORMAT_REJECTED":
		return modelFormatRejected
	default:
		return upstreamError
	}
}

func (c *runtimeClient) postJSON(ctx context.Context, path, id string, input, output any) error {
	settings := timeouts.Current()
	limit := settings.Control
	switch path {
	case "/internal/v1/llm/vision", "/internal/v1/llm/intent", "/internal/v1/llm/ocr", "/internal/v1/llm/title":
		limit = settings.AuxLLM
	case "/internal/v1/llm/summary":
		limit = settings.Standard
	case "/internal/v1/llm/skill-analysis":
		limit = c.llmLimit()
	case "/internal/v1/model-config/capabilities":
		limit = settings.AuxLLM
	}
	return c.postJSONWithTimeout(ctx, path, id, input, output, limit)
}

func (c *runtimeClient) llmLimit() time.Duration {
	if c.timeout > 0 {
		return c.timeout
	}
	return timeouts.Current().LLM
}

func runtimeCallContext(parent context.Context, limit time.Duration) (context.Context, context.CancelFunc) {
	ctx, cancel, deadline := timeouts.Downstream(parent, limit)
	return context.WithValue(ctx, runtimeDeadlineKey{}, deadline), cancel
}

func logRuntimeFailure(ctx context.Context, id, path string, started time.Time, err error) error {
	mapped := mappedRuntimeError(ctx, err)
	source := "upstream_response"
	if errors.Is(ctx.Err(), context.DeadlineExceeded) {
		source = "caller_deadline"
	} else if errors.Is(mapped, upstreamTimeout) {
		source = "downstream_timeout"
	}
	deadline, _ := ctx.Value(runtimeDeadlineKey{}).(time.Time)
	log.Printf("runtime request_id=%s stage=%s deadline=%s elapsed_ms=%d source=%s code=%s",
		id, path, deadline.Format(time.RFC3339Nano), time.Since(started).Milliseconds(), source, errorCodeOf(mapped))
	return mapped
}

func (c *runtimeClient) postJSONWithTimeout(ctx context.Context, path, id string, input, output any, timeout time.Duration) error {
	started := time.Now()
	ctx, cancel := runtimeCallContext(ctx, timeout)
	defer cancel()
	res, err := c.call(ctx, path, id, input)
	if err == nil {
		defer res.Body.Close()
		err = runtimeStatus(res)
		if err == nil {
			err = readRuntimeJSON(res.Body, output)
		}
	}
	if err != nil {
		return logRuntimeFailure(ctx, id, path, started, err)
	}
	return nil
}

func mappedRuntimeError(ctx context.Context, err error) error {
	if errors.Is(ctx.Err(), context.DeadlineExceeded) {
		return upstreamTimeout
	}
	var network net.Error
	if errors.As(err, &network) && network.Timeout() {
		return upstreamTimeout
	}
	var known *apiError
	if errors.As(err, &known) {
		return known
	}
	return upstreamError
}

func (c *runtimeClient) list(ctx context.Context, requestID string, version *string) ([]modelSummary, error) {
	if c == nil {
		return nil, upstreamError
	}
	ctx, cancel := runtimeCallContext(ctx, timeouts.Current().Control)
	defer cancel()
	path := "/internal/v1/models"
	if version != nil {
		path += "?configVersionId=" + url.QueryEscape(*version)
	}
	res, err := c.call(ctx, path, requestID, nil)
	if err != nil {
		return nil, mappedRuntimeError(ctx, err)
	}
	defer res.Body.Close()
	if err := runtimeStatus(res); err != nil {
		return nil, mappedRuntimeError(ctx, err)
	}
	var payload struct{ Models []modelSummary }
	if err := readRuntimeJSON(res.Body, &payload); err != nil || payload.Models == nil {
		return nil, mappedRuntimeError(ctx, err)
	}
	for _, item := range payload.Models {
		if item.ID == "" || item.Name == "" || item.ProviderID == "" || item.ProviderName == "" {
			return nil, upstreamError
		}
	}
	return payload.Models, nil
}

type runtimeStream struct {
	io.ReadCloser
	cancel  context.CancelFunc
	ctx     context.Context
	id      string
	started time.Time
}

func (s runtimeStream) Close() error {
	defer s.cancel()
	return s.ReadCloser.Close()
}

func (s runtimeStream) Read(p []byte) (int, error) {
	n, err := s.ReadCloser.Read(p)
	if err != nil && err != io.EOF && s.ctx.Err() != nil {
		err = logRuntimeFailure(s.ctx, s.id, "/internal/v1/llm/stream", s.started, err)
	}
	return n, err
}

func (c *runtimeClient) stream(ctx context.Context, id string, input chatInput) (io.ReadCloser, error) {
	if c == nil {
		return nil, upstreamError
	}
	started := time.Now()
	ctx, cancel := runtimeCallContext(ctx, c.llmLimit())
	res, err := c.call(ctx, "/internal/v1/llm/stream", id, input)
	if err == nil {
		err = runtimeStatus(res)
		if err == nil && mediaType(res.Header.Get("Content-Type")) != "text/event-stream" {
			err = upstreamError
		}
	}
	if err != nil {
		mapped := logRuntimeFailure(ctx, id, "/internal/v1/llm/stream", started, err)
		cancel()
		if res != nil {
			res.Body.Close()
		}
		return nil, mapped
	}
	return runtimeStream{res.Body, cancel, ctx, id, started}, nil
}

func (s *Service) llmRoutes(handle func(string, string, endpoint)) {
	handle("GET", "/v1/models", func(r *request) error {
		if s.runtime == nil {
			return upstreamError
		}
		version, err := s.models.active(r.Context())
		if err != nil {
			return upstreamError
		}
		models, err := s.runtime.list(r.Context(), r.id, version)
		if err != nil {
			return err
		}
		quotes := map[string]publishedBillingQuote{}
		phase, err := newBillingPhase(r.Context(), s.db, r.account.ID, false)
		if err != nil {
			return err
		}
		if version != nil && phase == "live" {
			providers, err := modelVersion(r.Context(), s.db, *version)
			if err != nil {
				return err
			}
			for _, p := range providers {
				for _, m := range p.Models {
					if m.BillingPrice != nil {
						quotes[p.ID+"/"+m.ID] = publishedBillingQuote{*version, *m.BillingPrice}
					}
				}
			}
		}
		visible := make([]modelSummary, 0, len(models))
		visionAvailable := false
		for _, model := range models {
			if model.VisionPriority > 0 {
				visionAvailable = true
			}
			if quote, ok := quotes[model.ID]; ok {
				model.BillingQuote = &quote
			}
			if model.chatAvailable() {
				model.OCRPriority, model.IntentPriority, model.VisionPriority = 0, 0, 0
				visible = append(visible, model)
			}
		}
		configured, err := builtinCredentialStatus(r.Context(), s.db)
		if err != nil {
			return err
		}
		return r.json(200, object{"models": visible, "webAvailable": configured && s.models != nil, "visionAvailable": visionAvailable})
	})
	handle("POST", "/v1/chat/stream", s.streamChat)
}

func (s *Service) streamChat(r *request) error {
	body, err := r.body(runtimeBodyLimit, true, llmInvalid, llmTooLarge)
	if err != nil {
		if err == llmTooLarge {
			r.ResponseWriter.Header().Set("Connection", "close")
		}
		return err
	}
	input := chatInput{contextInput: contextInput{ModelID: textValue(body["modelId"])}}
	raw, ok := body["messages"].([]any)
	if len(body) != 2 || !modelIDPattern.MatchString(input.ModelID) || !ok || len(raw) < 1 || len(raw) > 50 {
		return llmInvalid
	}
	for _, entry := range raw {
		item, ok := entry.(map[string]any)
		role, content := textValue(item["role"]), textValue(item["content"])
		if !ok || len(item) != 2 || !oneOf(role, "user", "assistant") || trim(content) == "" {
			return llmInvalid
		}
		input.Messages = append(input.Messages, message{role, content})
	}
	if input.Messages[len(raw)-1].Role != "user" {
		return llmInvalid
	}
	if s.runtime == nil {
		return upstreamError
	}
	defer s.auth.monitorStream(r)()
	input.Version, err = s.models.active(r.Context())
	if err != nil {
		return upstreamError
	}
	input.PromptVersion, err = s.activePrompt(r.Context())
	if err != nil {
		return err
	}
	preferences, err := readProfilePreferences(r.Context(), s.db, r.account.ID)
	if err != nil {
		return err
	}
	input.Preferences, err = preferences.forChat()
	if err != nil {
		return err
	}
	budget, err := s.runtime.budget(r.Context(), r.id, input)
	if err != nil {
		return err
	}
	phase, err := newBillingPhase(r.Context(), s.db, r.account.ID, false)
	if err != nil {
		return err
	}
	if phase == "live" {
		price, _, _, err := billingModelPrice(r.Context(), s.db, input.Version, input.ModelID)
		if err != nil {
			return err
		}
		if price != nil && !price.free() {
			return problem(409, "BILLING_CONVERSATION_REQUIRED", "此计费模型请在会话中使用")
		}
	}
	if !budget.fits(input) {
		return contextTooLarge
	}
	if !budget.minimumMet(input.Messages) {
		return inputTooShort
	}
	stream, err := s.runtime.stream(r.Context(), r.id, input)
	if err != nil {
		return err
	}
	defer stream.Close()
	controller := r.startSSE()
	if controller.Flush() != nil {
		return nil
	}
	buf := make([]byte, 8192)
	for {
		n, err := stream.Read(buf)
		if n > 0 && r.writeSSE(controller, string(buf[:n])) != nil {
			return nil
		}
		if err != nil {
			if err != io.EOF && r.Context().Err() == nil {
				return http.ErrAbortHandler
			}
			return nil
		}
	}
}
