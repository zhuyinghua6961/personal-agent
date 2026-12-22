package backend

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/modelcontextprotocol/go-sdk/mcp"
	"personal-agent/backend-go/internal/skills"
	"personal-agent/backend-go/internal/timeouts"
)

const desktopBodyLimit = 2 << 20

var desktopToolName = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,64}$`)
var desktopCallID = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,200}$`)
var desktopDuplicate = problem(409, "DESKTOP_STEP_ALREADY_STARTED", "此执行步骤已提交。请在本机核对记录后再重试。")
var desktopScopeChanged = problem(409, "DESKTOP_SCOPE_CHANGED", "本轮绑定的账号、模型或执行尝试已变化。")

type desktopScope struct {
	AccountID string `json:"accountId"`
	SessionID string `json:"sessionId"`
	TurnID    string `json:"turnId"`
	AttemptID string `json:"attemptId"`
	StepID    string `json:"stepId"`
	ModelID   string `json:"modelId"`
}

type desktopModelTools struct {
	Instructions string              `json:"instructions"`
	Definitions  []desktopDefinition `json:"definitions"`
	Rounds       []desktopRound      `json:"rounds"`
}

type desktopDefinition struct {
	Name        string          `json:"name"`
	Description string          `json:"description"`
	Schema      json.RawMessage `json:"schema"`
}

type desktopRound struct {
	Text    string        `json:"text"`
	Calls   []desktopCall `json:"calls"`
	Results []string      `json:"results"`
}

type desktopCall struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Arguments string `json:"arguments"`
}

func (t desktopModelTools) valid() bool {
	if len(t.Instructions) > 80000 || t.Definitions == nil || len(t.Definitions) > 40 || t.Rounds == nil || len(t.Rounds) > 16 {
		return false
	}
	names := map[string]bool{}
	for _, tool := range t.Definitions {
		if !desktopToolName.MatchString(tool.Name) || len(tool.Description) > 2048 || names[tool.Name] {
			return false
		}
		if _, err := mcpSchema(tool.Schema); err != nil {
			return false
		}
		names[tool.Name] = true
	}
	for _, round := range t.Rounds {
		if len(round.Text) > 131072 || len(round.Calls) == 0 || len(round.Calls) > 16 || len(round.Results) != len(round.Calls) {
			return false
		}
		ids := map[string]bool{}
		for i, call := range round.Calls {
			if !desktopCallID.MatchString(call.ID) || !desktopToolName.MatchString(call.Name) || ids[call.ID] ||
				len(call.Arguments) > 131072 || len(round.Results[i]) > 131072 {
				return false
			}
			ids[call.ID] = true
		}
	}
	return true
}

type desktopConfig struct {
	contextInput
	deadline time.Time
}

func (s *Service) claimDesktopStep(r *request, scope desktopScope, operation string) (desktopConfig, error) {
	config := desktopConfig{contextInput: contextInput{ModelID: scope.ModelID}}
	if r.account.ID != scope.AccountID {
		return config, desktopScopeChanged
	}
	if !uuidPattern.MatchString(scope.SessionID) || !uuidPattern.MatchString(scope.TurnID) ||
		!uuidPattern.MatchString(scope.AttemptID) || !uuidPattern.MatchString(scope.StepID) || !modelIDPattern.MatchString(scope.ModelID) {
		return config, llmInvalid
	}
	ctx := r.Context()
	var exists bool
	if err := s.db.QueryRow(ctx, "SELECT EXISTS(SELECT 1 FROM desktop_attempts WHERE id=$1)", scope.AttemptID).Scan(&exists); err != nil {
		return config, err
	}
	var version *string
	var prompt string
	if !exists {
		var err error
		version, err = s.models.active(ctx)
		if err != nil {
			return config, err
		}
		prompt, err = s.activePrompt(ctx)
		if err != nil {
			return config, err
		}
	}
	return transaction(ctx, s.db, pgx.TxOptions{}, func(tx pgx.Tx) (desktopConfig, error) {
		if !exists {
			if _, err := tx.Exec(ctx, `INSERT INTO desktop_attempts
				(id,account_id,session_id,turn_id,model_id,model_version,prompt_version)
				VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`,
				scope.AttemptID, scope.AccountID, scope.SessionID, scope.TurnID, scope.ModelID, version, prompt); err != nil {
				return config, err
			}
		}
		var account, session, turn, model string
		var created time.Time
		err := tx.QueryRow(ctx, `SELECT account_id,session_id,turn_id,model_id,model_version,prompt_version,created_at
			FROM desktop_attempts WHERE id=$1`, scope.AttemptID).
			Scan(&account, &session, &turn, &model, &config.Version, &config.PromptVersion, &created)
		if err != nil {
			return config, err
		}
		if account != scope.AccountID || session != scope.SessionID || turn != scope.TurnID || model != scope.ModelID {
			return config, desktopScopeChanged
		}
		config.deadline = created.Add(timeouts.Current().Turn)
		if !time.Now().Before(config.deadline) {
			return config, problem(504, "DESKTOP_TURN_TIMEOUT", "本轮超过执行时限。可从已记录步骤继续。")
		}
		tag, err := tx.Exec(ctx, `INSERT INTO desktop_steps (id,attempt_id,operation) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
			scope.StepID, scope.AttemptID, operation)
		if err == nil && tag.RowsAffected() == 0 {
			err = desktopDuplicate
		}
		return config, err
	})
}

func (s *Service) desktopModel(r *request) error {
	if s.runtime == nil {
		return upstreamError
	}
	if _, err := r.body(desktopBodyLimit, true, llmInvalid, llmTooLarge); err != nil {
		return err
	}
	var body struct {
		desktopScope
		Messages []message         `json:"messages"`
		Tools    desktopModelTools `json:"tools"`
	}
	if json.Unmarshal(r.rawBody, &body) != nil || !body.Tools.valid() ||
		len(body.Messages) < 1 || len(body.Messages) > 100 || body.Messages[len(body.Messages)-1].Role != "user" {
		return llmInvalid
	}
	for _, m := range body.Messages {
		if !oneOf(m.Role, "user", "assistant") || strings.TrimSpace(m.Content) == "" {
			return llmInvalid
		}
	}
	defer s.auth.monitorStream(r)()
	config, err := s.claimDesktopStep(r, body.desktopScope, "model")
	if err != nil {
		return err
	}
	ctx, cancel := context.WithDeadline(r.Context(), config.deadline)
	defer cancel()
	ctx, cancelStage := context.WithTimeout(ctx, s.runtime.llmLimit())
	defer cancelStage()
	preferences, err := readProfilePreferences(ctx, s.db, r.account.ID)
	if err != nil {
		return err
	}
	pref, err := preferences.forChat()
	if err != nil {
		return err
	}
	input := chatInput{contextInput: config.contextInput, ConversationID: body.SessionID, Preferences: pref,
		Messages: body.Messages, DesktopTools: &body.Tools}
	budget, err := s.runtime.budget(ctx, r.id, input)
	if err != nil {
		return err
	}
	tokenCount, shortened := fitDesktopPrompt(budget, &input)
	if tokenCount > budget.inputLimit() {
		return contextTooLarge
	}
	if !budget.minimumMet(input.Messages) {
		return inputTooShort
	}
	deadline, _ := ctx.Deadline()
	err = pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		phase, err := newBillingPhase(ctx, tx, r.account.ID, false)
		if err != nil {
			return err
		}
		return registerMeteredRequest(ctx, tx, "desktop", body.StepID, r.account.ID, body.ModelID, phase, nil, config.Version, &deadline)
	})
	if err != nil {
		return err
	}
	outcome, reason := "failed", "MODEL_NOT_DELIVERED"
	defer func() {
		receipt, stop := context.WithTimeout(context.WithoutCancel(ctx), timeouts.Current().Control)
		defer stop()
		err := pgx.BeginFunc(receipt, s.db, func(tx pgx.Tx) error {
			return markBillingDelivery(receipt, tx, "desktop", body.StepID, outcome, reason)
		})
		if err != nil {
			log.Printf("desktop model receipt request_id=%s step_id=%s code=%s", r.id, body.StepID, errorCodeOf(err))
		}
	}()
	input.BillingAttempt, err = reserveMeteredRequest(ctx, s.db, "desktop", body.StepID,
		min(budget.inputLimit(), (5*tokenCount+3)/4), budget.OutputReserve, deadline)
	if err != nil {
		reason = errorCodeOf(err)
		return err
	}
	stream, err := s.runtime.stream(ctx, r.id, input)
	if err != nil {
		reason = errorCodeOf(err)
		return err
	}
	defer stream.Close()
	outcome, reason = forwardDesktopModel(r, stream, shortened)
	return nil
}

// Estimate the provider input, counting tool results as message text instead of
// charging for the extra escaping used by the desktop-to-Go envelope.
func fitDesktopPrompt(budget modelBudget, input *chatInput) (int, []string) {
	tools := input.DesktopTools
	count := func(value string) int {
		if budget.codec != nil && len(value) > webTokenizationChunkBytes {
			return budget.countLongWebEvidence(value)
		}
		return budget.count(value)
	}
	definitions, _ := json.Marshal(tools.Definitions)
	total := budget.inputTokens(input.Messages) + count(string(definitions)) + count(tools.Instructions) + 128
	for _, round := range tools.Rounds {
		total += count(round.Text) + 4
		for i, call := range round.Calls {
			total += 16 + count(call.ID) + count(call.Name) + count(call.Arguments) + count(round.Results[i])
		}
	}
	for total > budget.inputLimit() && len(input.Messages) > 1 {
		total -= budget.messageTokens(input.Messages[0])
		input.Messages = input.Messages[1:]
		if input.Messages[0].Role == "assistant" {
			total -= budget.messageTokens(input.Messages[0])
			input.Messages = input.Messages[1:]
		}
	}
	var shortened []string
	for _, round := range tools.Rounds {
		for i, result := range round.Results {
			if total <= budget.inputLimit() {
				return total, shortened
			}
			original := count(result)
			for limit := len([]rune(result)) / 2; original > 80 && limit > 16; limit /= 2 {
				clipped := qqClip(result, limit) + "\n[Tool result shortened to fit this model.]"
				reduced := count(clipped)
				if reduced < original {
					total -= original - reduced
					round.Results[i] = clipped
					original = reduced
				}
				if total <= budget.inputLimit() {
					break
				}
			}
			if round.Results[i] != result {
				shortened = append(shortened, round.Calls[i].ID)
			}
		}
	}
	return total, shortened
}

func forwardDesktopModel(r *request, stream io.Reader, shortened []string) (string, string) {
	controller := r.startSSE()
	if controller.Flush() != nil {
		return "failed", "MODEL_NOT_DELIVERED"
	}
	if len(shortened) > 0 {
		data, _ := json.Marshal(object{"shortenedToolResults": shortened})
		if r.writeSSE(controller, "event: context\ndata: "+string(data)+"\n\n") != nil {
			return "failed", "MODEL_NOT_DELIVERED"
		}
	}
	scanner := bufio.NewScanner(stream)
	scanner.Buffer(make([]byte, 8192), desktopBodyLimit)
	var event, data string
	visible := false
	for scanner.Scan() {
		line := scanner.Text()
		switch {
		case strings.HasPrefix(line, "event: "):
			event = strings.TrimPrefix(line, "event: ")
		case strings.HasPrefix(line, "data: "):
			data = strings.TrimPrefix(line, "data: ")
		case line == "" && event != "" && data != "":
			if r.writeSSE(controller, "event: "+event+"\ndata: "+data+"\n\n") != nil {
				return "failed", "MODEL_NOT_DELIVERED"
			}
			if event == "delta" && !visible {
				var chunk struct{ Text string }
				visible = json.Unmarshal([]byte(data), &chunk) == nil && strings.TrimSpace(chunk.Text) != ""
			}
			if event == "done" {
				var terminal struct{ Calls []desktopCall }
				if json.Unmarshal([]byte(data), &terminal) == nil && (visible || len(terminal.Calls) > 0) {
					return "delivered", ""
				}
				return "failed", "EMPTY_ANSWER"
			}
			event, data = "", ""
		}
		if r.Context().Err() != nil {
			break
		}
	}
	if errors.Is(r.Context().Err(), context.Canceled) && visible {
		return "user_cancelled_visible", "MODEL_CANCELLED"
	}
	return "failed", "MODEL_NOT_DELIVERED"
}

func (s *Service) desktopCapabilities(r *request) error {
	configured, err := builtinCredentialStatus(r.Context(), s.db)
	if err != nil {
		return err
	}
	return r.json(http.StatusOK, object{"accountId": r.account.ID, "webAvailable": configured && s.runtime != nil,
		"turnTimeoutMs": timeouts.Current().Turn.Milliseconds()})
}

func (s *Service) desktopTool(r *request) error {
	if _, err := r.body(64<<10, true, llmInvalid, llmTooLarge); err != nil {
		return err
	}
	var body struct {
		desktopScope
		Kind         string          `json:"kind"`
		Value        string          `json:"value"`
		ConnectionID string          `json:"connectionId"`
		Revision     int64           `json:"revision"`
		Tool         string          `json:"tool"`
		Arguments    json.RawMessage `json:"arguments"`
	}
	if json.Unmarshal(r.rawBody, &body) != nil || !oneOf(body.Kind, "web_search", "web_fetch", "skill", "mcp") {
		return llmInvalid
	}
	defer s.auth.monitorStream(r)()
	config, err := s.claimDesktopStep(r, body.desktopScope, body.Kind)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithDeadline(r.Context(), config.deadline)
	defer cancel()
	ctx, cancelStage := context.WithTimeout(ctx, timeouts.Current().Standard)
	defer cancelStage()
	switch body.Kind {
	case "skill":
		item, err := s.desktopSkill(ctx, r.account.ID, body.Value)
		if err != nil {
			return err
		}
		return r.json(200, object{"result": item})
	case "mcp":
		result, code, err := s.desktopMCP(ctx, r.account.ID, body.ConnectionID, body.Revision, body.Tool, body.Arguments)
		if err != nil {
			return err
		}
		if code != "" {
			return r.json(200, object{"code": code, "message": mcpPublicError(code)})
		}
		return r.json(200, object{"result": result})
	}
	configured, err := builtinCredentialStatus(ctx, s.db)
	if err != nil {
		return err
	}
	if !configured || s.runtime == nil {
		return problem(503, "WEB_UNAVAILABLE", "当前服务器未启用联网工具。")
	}
	var result builtinResult
	if body.Kind == "web_search" {
		if !validText(body.Value, 500) {
			return llmInvalid
		}
		result = s.runtime.builtinTool(ctx, r.id, webSearch, builtinSearchInput{Query: body.Value, Count: 5})
	} else {
		address := normalizeWebURL(body.Value)
		if address == "" {
			return llmInvalid
		}
		result = s.runtime.builtinTool(ctx, r.id, webFetch, builtinFetchInput{URL: address})
	}
	sources := make([]builtinSource, 0, len(result.Sources))
	for _, source := range result.Sources[:min(len(result.Sources), 5)] {
		if address := searchEvidenceURL(source.URL); address != "" {
			source.URL, source.Title, source.Text = address, qqClip(source.Title, 256), qqClip(source.Text, 6000)
			sources = append(sources, source)
		}
	}
	return r.json(200, object{"result": sources, "code": result.ErrorCode})
}

func (s *Service) desktopSkill(ctx context.Context, account, id string) (pinnedSkill, error) {
	catalog, err := accountSkillCatalog(ctx, s.db, account, false)
	if err != nil {
		return pinnedSkill{}, err
	}
	for _, item := range catalog {
		if item.ID != id {
			continue
		}
		if err := skillStateError(item.State); err != nil {
			return pinnedSkill{}, err
		}
		// Table transformation and skill creation require their own cloud workflows.
		if item.ID == skills.TableTransformID || item.ID == skills.CreatorID {
			return pinnedSkill{}, problem(409, "SKILL_DESKTOP_UNAVAILABLE", "此技能依赖云端专用流程。")
		}
		if item.Source != "builtin" {
			err = s.db.QueryRow(ctx, "SELECT instructions FROM marketplace_skills WHERE id=$1", item.ID).Scan(&item.Prompt)
		}
		return pinnedSkill{item.Definition, item.Prompt}, err
	}
	return pinnedSkill{}, skillNotInstalled
}

func (s *Service) desktopMCP(ctx context.Context, account, connection string, revision int64, name string, args json.RawMessage) (any, string, error) {
	if !uuidPattern.MatchString(connection) || revision <= 0 || !validText(name, 128) || len(args) > 16<<10 {
		return nil, "", mcpInvalid
	}
	var arguments map[string]any
	if json.Unmarshal(args, &arguments) != nil || arguments == nil || containsMCPSecret(arguments) {
		return nil, "", mcpInvalid
	}
	c, err := readMCPConnection(ctx, s.db, account, connection)
	if err != nil {
		return nil, "", err
	}
	if !c.Enabled || c.Revision != revision {
		return nil, "", mcpChanged
	}
	var tool mcpTool
	for _, candidate := range c.Tools {
		if candidate.Name == name {
			tool = candidate
			break
		}
	}
	schema, err := mcpSchema(tool.Input)
	if err != nil || schema.Validate(arguments) != nil {
		return nil, "MCP_INVALID_ARGUMENTS", nil
	}
	var token string
	if len(c.secret) > 0 {
		plain, err := openMCPSecret(mcpSecretScope(account, c.ID, c.Endpoint), c.secret)
		if err != nil {
			return nil, "MCP_AUTH_FAILED", nil
		}
		token = string(plain)
		clear(plain)
	}
	session, err := openMCP(ctx, c.Endpoint, token)
	if err != nil {
		code, _, _ := mcpFailure(ctx, err)
		return nil, code, nil
	}
	defer session.close()
	tools, err := session.tools(ctx, c.Template)
	if err != nil {
		code, _, _ := mcpFailure(ctx, err)
		return nil, code, nil
	}
	found := false
	for _, item := range tools {
		found = found || item.Name == name && sameMCPSchema(item.Input, tool.Input) && sameMCPSchema(item.Output, tool.Output)
	}
	if !found {
		return nil, "MCP_TOOL_CHANGED", nil
	}
	current, err := readMCPConnection(ctx, s.db, account, connection)
	if err != nil {
		return nil, "", err
	}
	if !mcpCurrent(current, mcpRevision{c.ID, c.Revision, c.TemplateRevision}) {
		return nil, "", mcpChanged
	}
	session.transport.err.Store(nil)
	reply, err := session.CallTool(ctx, &mcp.CallToolParams{Name: name, Arguments: args})
	if err != nil {
		if failure := session.transport.err.Load(); failure != nil {
			err = failure
		}
		code, _, _ := mcpFailure(ctx, err)
		return nil, code, nil
	}
	if reply.IsError || len(reply.InputRequests) > 0 {
		return nil, "MCP_TOOL_FAILED", nil
	}
	result, code := mcpResult(reply, tool)
	return result, code, nil
}
