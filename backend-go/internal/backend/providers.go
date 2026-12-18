package backend

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"
	"golang.org/x/net/idna"
)

var (
	modelInvalid          = invalid("模型配置或请求字段无效")
	providerRejected      = problem(400, "MODEL_PROVIDER_URL_REJECTED", "供应商地址不符合出站访问策略")
	credentialRequired    = problem(400, "MODEL_CREDENTIAL_REQUIRED", "启用的供应商需要有效的 API Key")
	credentialUnavailable = problem(502, "MODEL_CREDENTIAL_UNAVAILABLE", "密钥存储暂时不可用")
	stableIDPattern       = regexp.MustCompile(`^[a-zA-Z0-9._-]{1,128}$`)
	credentialKeyPattern  = regexp.MustCompile(`^[\x21-\x7e]+$`)
	envReference          = regexp.MustCompile(`^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$`)
)

type providerModel struct {
	BillingPrice         *billingPrice          `json:"billingPrice,omitempty"`
	ID                   string                 `json:"id"`
	Name                 string                 `json:"name"`
	UpstreamModel        string                 `json:"upstreamModel"`
	Enabled              bool                   `json:"enabled"`
	ContextWindow        *int                   `json:"contextWindow,omitempty"`
	OutputReserve        *int                   `json:"outputReserve,omitempty"`
	DefaultOutputReserve *int                   `json:"defaultOutputReserve,omitempty"`
	Tokenizer            string                 `json:"tokenizer,omitempty"`
	WebTools             *bool                  `json:"webTools,omitempty"`
	WebThinking          *bool                  `json:"webThinking,omitempty"`
	ChatEnabled          *bool                  `json:"chatEnabled,omitempty"`
	Vision               *bool                  `json:"vision,omitempty"`
	VisionPriority       *int                   `json:"visionPriority,omitempty"`
	OCRPriority          *int                   `json:"ocrPriority,omitempty"`
	IntentPriority       *int                   `json:"intentPriority,omitempty"`
	Embedding            *bool                  `json:"embedding,omitempty"`
	Rerank               *bool                  `json:"rerank,omitempty"`
	ASR                  *bool                  `json:"asr,omitempty"`
	Reasoning            *reasoningCapabilities `json:"reasoning,omitempty"`
	ReasoningEfforts     []string               `json:"reasoningEfforts,omitempty"`
	inputMinimum
}

type inputMinimum struct {
	MinimumInputTokens *int   `json:"minimumInputTokens,omitempty"`
	MinimumInputScope  string `json:"minimumInputScope,omitempty"`
}

type provider struct {
	ID            string          `json:"id"`
	Name          string          `json:"name"`
	Protocol      string          `json:"protocol"`
	BaseURL       string          `json:"baseUrl"`
	IncludeUsage  *bool           `json:"includeUsage,omitempty"`
	WebTools      string          `json:"webTools,omitempty"`
	Enabled       *bool           `json:"enabled,omitempty"`
	Models        []providerModel `json:"models"`
	CredentialRef string          `json:"credentialRef,omitempty"`
	inputMinimum
}

func (p provider) enabled() bool {
	if p.Enabled != nil && !*p.Enabled {
		return false
	}
	for _, m := range p.Models {
		if m.Enabled {
			return true
		}
	}
	return false
}

func (p provider) public() object {
	body := object{"id": p.ID, "name": p.Name, "protocol": p.Protocol, "baseUrl": p.BaseURL,
		"models": p.Models, "hasApiKey": p.CredentialRef != ""}
	if p.IncludeUsage != nil {
		body["includeUsage"] = *p.IncludeUsage
	}
	if p.WebTools != "" {
		body["webTools"] = p.WebTools
	}
	if p.Enabled != nil {
		body["enabled"] = *p.Enabled
	}
	if p.MinimumInputTokens != nil {
		body["minimumInputTokens"] = *p.MinimumInputTokens
	}
	if p.MinimumInputScope != "" {
		body["minimumInputScope"] = p.MinimumInputScope
	}
	return body
}

func publicProviders(providers []provider) []object {
	out := make([]object, 0, len(providers))
	for _, p := range providers {
		out = append(out, p.public())
	}
	return out
}

func modelText(value any, size int) string {
	s := textValue(value)
	if textLength(s) > size {
		return ""
	}
	for _, c := range s {
		if c < 32 || c == 127 {
			return ""
		}
	}
	return trim(s)
}

func validCredentialKey(value string) bool {
	return len(value) <= 8192 && credentialKeyPattern.MatchString(value)
}

func modelVersionID(value any) string {
	s := textValue(value)
	if uuidPattern.MatchString(s) && strings.ToLower(s) == s {
		return s
	}
	return ""
}

func normalizeProviderURL(raw string) (string, error) {
	u, err := url.Parse(raw)
	if err != nil || u.Hostname() == "" || u.User != nil || strings.ContainsAny(raw, "?#") ||
		!oneOf(u.Scheme, "http", "https") || strings.Contains(raw, "\\") {
		return "", modelInvalid
	}
	host := strings.ToLower(u.Hostname())
	port := u.Port()
	if !strings.Contains(host, ":") {
		host, err = idna.Lookup.ToASCII(host)
		if err != nil {
			return "", modelInvalid
		}
	} else {
		host = "[" + host + "]"
	}
	if (u.Scheme == "https" && port == "443") || (u.Scheme == "http" && port == "80") {
		port = ""
	}
	u.Host = host
	if port != "" {
		u.Host = net.JoinHostPort(strings.Trim(host, "[]"), port)
	}
	return strings.TrimRight(u.String(), "/"), nil
}

func parseProviders(value any, fromYAML bool) ([]provider, []string, error) {
	raw, ok := value.([]any)
	if !ok || len(raw) > 100 {
		return nil, nil, modelInvalid
	}
	out := make([]provider, 0, len(raw))
	keys := make([]string, 0, len(raw))
	seen := map[string]bool{}
	fields := []string{"id", "name", "protocol", "baseUrl", "models", "includeUsage", "enabled", "minimumInputTokens", "minimumInputScope", "webTools"}
	if fromYAML {
		fields = append(fields, "apiKey")
	}
	for _, item := range raw {
		body, ok := item.(map[string]any)
		id, name, protocol := textValue(body["id"]), modelText(body["name"], 200), textValue(body["protocol"])
		if !ok || !allowedFields(body, fields...) || !stableIDPattern.MatchString(id) || seen[id] || name == "" || !oneOf(protocol, "openai-compatible", "openai-responses") {
			return nil, nil, modelInvalid
		}
		seen[id] = true
		base, err := normalizeProviderURL(modelText(body["baseUrl"], 2048))
		if err != nil {
			return nil, nil, err
		}
		var usage *bool
		if value, found := body["includeUsage"]; found {
			b, ok := value.(bool)
			if !ok {
				return nil, nil, modelInvalid
			}
			usage = &b
		}
		var enabled *bool
		if value, found := body["enabled"]; found {
			b, ok := value.(bool)
			if !ok {
				return nil, nil, modelInvalid
			}
			enabled = &b
		}
		models, err := parseProviderModels(body["models"])
		if err != nil {
			return nil, nil, err
		}
		var key string
		if value, found := body["apiKey"]; found {
			key = textValue(value)
			if variable := envReference.FindStringSubmatch(key); variable != nil {
				key = os.Getenv(variable[1])
			} else if strings.HasPrefix(key, "${") {
				return nil, nil, modelInvalid
			}
			if !validCredentialKey(key) {
				return nil, nil, modelInvalid
			}
		}
		minimum, err := parseInputMinimum(body)
		if err != nil {
			return nil, nil, err
		}
		for _, model := range models {
			if protocol == "openai-responses" && model.OutputReserve != nil && *model.OutputReserve < 16 {
				return nil, nil, modelInvalid
			}
			tokens := model.MinimumInputTokens
			if tokens == nil {
				tokens = minimum.MinimumInputTokens
			}
			if model.ContextWindow != nil {
				reserve := min(2048, *model.ContextWindow/4)
				if model.OutputReserve != nil {
					reserve = *model.OutputReserve
				}
				if reserve >= *model.ContextWindow || (tokens != nil && *tokens > *model.ContextWindow-reserve) {
					return nil, nil, modelInvalid
				}
			}
		}
		web, webOK := optionalBudgetChoice(body, "webTools", "deepseek", "openai")
		if !webOK {
			return nil, nil, modelInvalid
		}
		out = append(out, provider{ID: id, Name: name, Protocol: protocol, BaseURL: base, IncludeUsage: usage, WebTools: web, Enabled: enabled, Models: models, inputMinimum: minimum})
		keys = append(keys, key)
	}
	return out, keys, nil
}

func parseProviderModels(value any) ([]providerModel, error) {
	raw, ok := value.([]any)
	if !ok || len(raw) > 200 {
		return nil, modelInvalid
	}
	out := make([]providerModel, 0, len(raw))
	seen := map[string]bool{}
	for _, item := range raw {
		body, ok := item.(map[string]any)
		id, name, upstream := textValue(body["id"]), modelText(body["name"], 200), modelText(body["upstreamModel"], 200)
		enabled, hasEnabled := body["enabled"].(bool)
		if !ok || !allowedFields(body, "id", "name", "upstreamModel", "enabled", "contextWindow", "outputReserve", "defaultOutputReserve", "tokenizer", "minimumInputTokens", "minimumInputScope", "webTools", "webThinking", "chatEnabled", "vision", "ocrPriority", "intentPriority", "visionPriority", "embedding", "rerank", "asr", "thinking", "reasoning", "reasoningEfforts", "billingPrice") ||
			!hasEnabled || !stableIDPattern.MatchString(id) || seen[id] || name == "" || upstream == "" {
			return nil, modelInvalid
		}
		seen[id] = true
		window, windowOK := optionalBudgetInt(body, "contextWindow", 512, 10_000_000)
		reserve, reserveOK := optionalBudgetInt(body, "outputReserve", 1, 100_000)
		defaultReserve, defaultReserveOK := optionalBudgetInt(body, "defaultOutputReserve", 1, 100_000)
		efforts, effortsOK := parseReasoningEfforts(body)
		tokenizer, tokenOK := optionalBudgetChoice(body, "tokenizer", "o200k_base", "cl100k_base", "utf8")
		minimum, err := parseInputMinimum(body)
		if err != nil || !windowOK || !reserveOK || !defaultReserveOK || !tokenOK || !effortsOK {
			return nil, modelInvalid
		}
		flags := make(map[string]*bool)
		for _, key := range []string{"webTools", "webThinking", "chatEnabled", "vision", "embedding", "rerank", "asr"} {
			if raw, found := body[key]; found {
				flag, ok := raw.(bool)
				if !ok {
					return nil, modelInvalid
				}
				flags[key] = &flag
			}
		}
		ocr, ocrOK := optionalBudgetInt(body, "ocrPriority", 1, 1000)
		intent, intentOK := optionalBudgetInt(body, "intentPriority", 1, 1000)
		vision, visionOK := optionalBudgetInt(body, "visionPriority", 1, 1000)
		if !ocrOK || !intentOK || !visionOK {
			return nil, modelInvalid
		}
		var price *billingPrice
		if raw, found := body["billingPrice"]; found {
			fields, ok := raw.(map[string]any)
			if !ok || !allowedFields(fields, "currency", "usageFormat", "input", "output", "cacheRead", "cacheWrite") {
				return nil, modelInvalid
			}
			price = &billingPrice{textValue(fields["currency"]), textValue(fields["usageFormat"]), textValue(fields["input"]),
				textValue(fields["cacheRead"]), textValue(fields["cacheWrite"]), textValue(fields["output"])}
			if _, ok := price.amounts(); !ok || price.Currency != billingCurrency() {
				return nil, modelInvalid
			}
		}
		out = append(out, providerModel{BillingPrice: price, ID: id, Name: name, UpstreamModel: upstream, Enabled: enabled,
			ContextWindow: window, OutputReserve: reserve, DefaultOutputReserve: defaultReserve, ReasoningEfforts: efforts,
			Tokenizer: tokenizer, WebTools: flags["webTools"], WebThinking: flags["webThinking"], ChatEnabled: flags["chatEnabled"],
			Vision: flags["vision"], OCRPriority: ocr, IntentPriority: intent, VisionPriority: vision, Embedding: flags["embedding"], Rerank: flags["rerank"], ASR: flags["asr"], inputMinimum: minimum})
	}
	return out, nil
}

func parseReasoningEfforts(body object) ([]string, bool) {
	value, found := body["reasoningEfforts"]
	if !found {
		return nil, true
	}
	raw, ok := value.([]any)
	if !ok || len(raw) == 0 || len(raw) > 7 {
		return nil, false
	}
	efforts := make([]string, 0, len(raw))
	for _, entry := range raw {
		effort, ok := entry.(string)
		if !ok || !validThinkingEffort(effort) || slices.Contains(efforts, effort) {
			return nil, false
		}
		efforts = append(efforts, effort)
	}
	return efforts, true
}

func optionalBudgetInt(body object, key string, lower, upper int) (*int, bool) {
	value, found := body[key]
	if !found {
		return nil, true
	}
	n, ok := value.(float64)
	if i, isInt := value.(int); isInt {
		n, ok = float64(i), true
	}
	if !ok || n < float64(lower) || n > float64(upper) || n != float64(int(n)) {
		return nil, false
	}
	i := int(n)
	return &i, true
}

func optionalBudgetChoice(body object, key string, allowed ...string) (string, bool) {
	value, found := body[key]
	if !found {
		return "", true
	}
	s, ok := value.(string)
	return s, ok && oneOf(s, allowed...)
}

func parseInputMinimum(body object) (inputMinimum, error) {
	tokens, tokensOK := optionalBudgetInt(body, "minimumInputTokens", 0, 100_000)
	scope, scopeOK := optionalBudgetChoice(body, "minimumInputScope", "all", "non-system", "upstream")
	if !tokensOK || !scopeOK {
		return inputMinimum{}, modelInvalid
	}
	return inputMinimum{tokens, scope}, nil
}

type binding struct {
	ProviderID string `json:"providerId"`
	Origin     string `json:"origin"`
}

func (p provider) binding() binding {
	u, err := url.Parse(p.BaseURL)
	if err != nil {
		return binding{ProviderID: p.ID}
	}
	return binding{p.ID, u.Scheme + "://" + u.Host}
}

type credentialStore struct {
	dir, command, module string
}

func configuredCredentials() (credentialStore, error) {
	c := credentialStore{os.Getenv("MODEL_CONFIG_DEV_SECRET_DIR"), os.Getenv("MODEL_CONFIG_SECRET_COMMAND"),
		os.Getenv("MODEL_CONFIG_SECRET_MODULE")}
	if c.dir != "" {
		if os.Getenv("NODE_ENV") == "production" || c.command != "" || c.module != "" || !filepath.IsAbs(c.dir) {
			return c, fmt.Errorf("invalid model development credential directory")
		}
		if err := os.MkdirAll(c.dir, 0700); err != nil {
			return c, err
		}
		return c, os.Chmod(c.dir, 0700)
	}
	if !filepath.IsAbs(c.command) || (c.module != "" && !filepath.IsAbs(c.module)) {
		return c, fmt.Errorf("configure a model credential store for the backend")
	}
	return c, nil
}

type credentialInput struct {
	binding
	Operation string `json:"operation,omitempty"`
	APIKey    string `json:"apiKey,omitempty"`
	Reference string `json:"reference,omitempty"`
}

type credentialOutput struct {
	Reference string
	Exists    *bool
	APIKey    string
}

func (c credentialStore) call(ctx context.Context, input credentialInput) (credentialOutput, error) {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	data, err := marshalJSON(input)
	if err != nil {
		return credentialOutput{}, credentialUnavailable
	}
	cmd := exec.CommandContext(ctx, c.command)
	cmd.Stdin = bytes.NewReader(data)
	raw, err := cmd.Output()
	var result credentialOutput
	if err != nil || json.Unmarshal(raw, &result) != nil {
		return result, credentialUnavailable
	}
	return result, nil
}

func (c credentialStore) write(ctx context.Context, b binding, key string) (string, error) {
	if c.dir == "" {
		out, err := c.call(ctx, credentialInput{binding: b, Operation: "write", APIKey: key})
		if err != nil || out.Reference == "" {
			return "", credentialUnavailable
		}
		return out.Reference, nil
	}
	id := uuid.NewString()
	path := filepath.Join(c.dir, id)
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return "", credentialUnavailable
	}
	writeErr := json.NewEncoder(f).Encode(credentialInput{binding: b, APIKey: key})
	closeErr := f.Close()
	if writeErr != nil || closeErr != nil {
		_ = os.Remove(path)
		return "", credentialUnavailable
	}
	return "dev:" + id, nil
}

func (c credentialStore) exists(ctx context.Context, b binding, ref string) (bool, error) {
	if c.dir == "" {
		out, err := c.call(ctx, credentialInput{binding: b, Operation: "exists", Reference: ref})
		if err != nil || out.Exists == nil {
			return false, credentialUnavailable
		}
		return *out.Exists, nil
	}
	key, err := c.resolve(ctx, b, ref)
	return key != "", err
}

func (c credentialStore) resolve(ctx context.Context, b binding, ref string) (string, error) {
	if c.dir == "" {
		out, err := c.call(ctx, credentialInput{binding: b, Operation: "resolve", Reference: ref})
		return out.APIKey, err
	}
	id, ok := strings.CutPrefix(ref, "dev:")
	if !ok || modelVersionID(id) == "" {
		return "", nil
	}
	raw, err := os.ReadFile(filepath.Join(c.dir, id))
	if os.IsNotExist(err) {
		return "", nil
	}
	var data credentialInput
	if err != nil || json.Unmarshal(raw, &data) != nil {
		return "", credentialUnavailable
	}
	if data.binding != b {
		return "", nil
	}
	return data.APIKey, nil
}
