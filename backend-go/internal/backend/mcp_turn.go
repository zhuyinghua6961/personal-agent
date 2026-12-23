package backend

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/modelcontextprotocol/go-sdk/mcp"
	"personal-agent/backend-go/internal/timeouts"
)

type mcpSelection struct {
	Mode  string    `json:"mode"`
	IDs   []string  `json:"ids,omitempty"`
	Reply *mcpReply `json:"reply,omitempty"`
}
type mcpReply struct {
	TurnID   string `json:"turnId"`
	Decision string `json:"decision"`
}

const mcpAllowConversation = "allow_conversation"

type mcpRevision struct {
	ID       string `json:"id"`
	Version  int64  `json:"version"`
	Template int64  `json:"template"`
}
type mcpIntentTool struct {
	ID          string          `json:"id"`
	Source      string          `json:"source"`
	Name        string          `json:"name"`
	Description string          `json:"description,omitempty"`
	Input       json.RawMessage `json:"schema"`
}
type mcpInvocation struct {
	Revision mcpRevision
	Name     string
	Tool     mcpTool
	Args     json.RawMessage
}
type mcpPlan struct {
	Mode        string
	Calls       []mcpInvocation
	Attachments bool
}

func parseMCPSelection(input object) (*mcpSelection, error) {
	var selection mcpSelection
	mode, hasMode := input["mcpMode"]
	rawIDs, hasIDs := input["mcpConnectionIds"]
	if raw, hasReply := input["mcpConfirmationReply"]; hasReply {
		parts, ok := raw.(map[string]any)
		if !ok || hasMode || hasIDs || len(parts) != 2 {
			return nil, mcpInvalid
		}
		id, decision := textValue(parts["turnId"]), textValue(parts["decision"])
		if !uuidPattern.MatchString(id) || !oneOf(decision, "allow", mcpAllowConversation, "skip") {
			return nil, mcpInvalid
		}
		selection.Reply = &mcpReply{id, decision}
		return &selection, nil
	}
	if !hasMode && !hasIDs {
		return nil, nil
	}
	selection.Mode = textValue(mode)
	if !oneOf(selection.Mode, "off", "auto", "manual") || hasIDs != (selection.Mode == "manual") {
		return nil, mcpInvalid
	}
	if hasIDs {
		values, ok := rawIDs.([]any)
		if !ok || len(values) < 1 || len(values) > 3 {
			return nil, mcpInvalid
		}
		for _, value := range values {
			id := strings.ToLower(textValue(value))
			if !uuidPattern.MatchString(id) || slices.Contains(selection.IDs, id) {
				return nil, mcpInvalid
			}
			selection.IDs = append(selection.IDs, id)
		}
		slices.Sort(selection.IDs)
	}
	return &selection, nil
}

func sameMCPSelection(a, b *mcpSelection) bool {
	if a == nil || b == nil {
		return a == b
	}
	if a.Reply != nil || b.Reply != nil {
		return a.Reply != nil && b.Reply != nil && *a.Reply == *b.Reply
	}
	return a.Mode == b.Mode && slices.Equal(a.IDs, b.IDs)
}

func snapshotMCP(ctx context.Context, tx pgx.Tx, account, conversation string, submission turnSubmission) ([]mcpRevision, error) {
	if submission.clarificationReply != nil {
		var revisions []mcpRevision
		err := tx.QueryRow(ctx, "SELECT mcp_snapshot FROM conversation_turns WHERE id=$1 AND conversation_id=$2", submission.clarificationReply.TurnID, conversation).Scan(&revisions)
		return revisions, err
	}
	selection := submission.mcpSelection
	if selection == nil || selection.Mode == "off" || selection.Reply != nil {
		return nil, nil
	}
	if _, err := mcpCipher(); err != nil {
		if selection.Mode == "manual" {
			return nil, err
		}
		return nil, nil
	}
	query := mcpConnectionsSQL + " AND c.enabled"
	args := []any{account}
	if selection.Mode == "auto" {
		query += " AND c.automatic"
	} else {
		query += " AND c.id=ANY($2::text[]::uuid[])"
		args = append(args, selection.IDs)
	}
	connections, err := queryRows(ctx, tx, query+" ORDER BY c.id", scanMCPConnection, args...)
	if err != nil {
		return nil, err
	}
	revisions := []mcpRevision{}
	total := 0
	for _, c := range connections {
		if c.Enabled {
			revisions = append(revisions, mcpRevision{c.ID, c.Revision, c.TemplateRevision})
			total += len(c.Tools)
		}
	}
	if selection.Mode == "manual" && (len(revisions) != len(selection.IDs) || total > 12) {
		return nil, mcpChanged
	}
	return revisions, nil
}

func (e turnExecution) mcpCatalog(ctx context.Context, question string, clarification *clarificationContext) ([]mcpIntentTool, error) {
	e.turn.mcpCatalog = nil
	e.turn.mcpMode = ""
	e.turn.mcpConnectionChanged, e.turn.mcpNeedsSource = false, false
	if e.turn.dispatchKind != "interactive" || !clarificationAllowsWeb(clarification) || noWeb.MatchString(quotedText.ReplaceAllString(question, "")) {
		return nil, nil
	}
	var mode string
	if e.turn.mcpSelection != nil {
		mode = e.turn.mcpSelection.Mode
	}
	if mode == "" && e.turn.clarificationReply != nil {
		if err := e.db.QueryRow(ctx, `SELECT coalesce(root.mcp_selection->>'mode','') FROM conversation_turns source
            JOIN conversation_turns root ON root.id::text=source.clarification->>'rootTurnId'
            WHERE source.id=$1 AND source.conversation_id=$2 AND root.conversation_id=$2`, e.turn.clarificationReply.TurnID, e.turn.conversationID).Scan(&mode); err != nil {
			return nil, err
		}
	}
	e.turn.mcpMode = mode
	query := strings.ToLower(question)
	if clarification != nil {
		for _, answer := range clarification.Resolved {
			query += " " + strings.ToLower(answer.Selection+" "+answer.Text)
		}
		for _, note := range clarification.Notes {
			query += " " + strings.ToLower(note)
		}
	}
	type choice struct {
		tool  mcpInvocation
		score int
	}
	var choices []choice
	for _, revision := range e.turn.mcpSnapshot {
		c, err := readMCPConnection(ctx, e.db, e.turn.accountID, revision.ID)
		if err != nil && !errors.Is(err, mcpMissing) {
			return nil, err
		}
		if !c.Enabled || c.Revision != revision.Version || c.TemplateRevision != revision.Template {
			e.turn.mcpConnectionChanged = true
			continue
		}
		for _, tool := range c.Tools {
			if slices.Contains(c.missingTools, tool.Name) {
				continue
			}
			score := 0
			for _, term := range strings.FieldsFunc(strings.ToLower(c.Name+" "+tool.Title+" "+tool.Name+" "+tool.Description), func(r rune) bool {
				return !(r >= 'a' && r <= 'z' || r >= '0' && r <= '9' || r > 127)
			}) {
				if len([]rune(term)) >= 2 && strings.Contains(query, term) {
					score++
				}
			}
			choices = append(choices, choice{mcpInvocation{Revision: revision, Name: c.Name, Tool: tool}, score})
		}
	}
	if len(choices) > 12 {
		slices.SortStableFunc(choices, func(a, b choice) int { return b.score - a.score })
		if choices[11].score == choices[12].score {
			cut := 12
			for cut > 0 && choices[cut-1].score == choices[12].score {
				cut--
			}
			choices = choices[:cut]
			e.turn.mcpNeedsSource = true
		} else {
			choices = choices[:12]
		}
	}
	var out []mcpIntentTool
	e.turn.mcpCatalog = map[string]mcpInvocation{}
	for i, c := range choices {
		id := "mcp_" + strconv.Itoa(i+1)
		e.turn.mcpCatalog[id] = c.tool
		out = append(out, mcpIntentTool{id, c.tool.Name, c.tool.Tool.Title, c.tool.Tool.Description, c.tool.Tool.Input})
	}
	return out, nil
}

func mcpPlanScope(account, conversation, turn string) string {
	return "mcp-plan\x00" + account + "\x00" + conversation + "\x00" + turn
}

func readMCPPlan(ctx context.Context, db database, account, conversation, turnID string, queued bool) (mcpPlan, error) {
	var plan mcpPlan
	var sealed []byte
	var decision *string
	var expires time.Time
	err := db.QueryRow(ctx, `SELECT p.plan,p.decision,p.expires_at FROM mcp_confirmations p JOIN conversation_turns t ON t.id=p.turn_id
		JOIN conversations c ON c.id=t.conversation_id WHERE c.id=$1 AND c.account_id=$2 AND t.id=$3 AND t.status='completed'`, conversation, account, turnID).Scan(&sealed, &decision, &expires)
	if errors.Is(err, pgx.ErrNoRows) {
		return plan, mcpStale
	}
	if err != nil {
		return plan, err
	}
	if len(sealed) == 0 || !expires.After(time.Now()) || (queued && decision == nil) || (!queued && decision != nil) {
		return plan, mcpStale
	}
	data, err := openMCPSecret(mcpPlanScope(account, conversation, turnID), sealed)
	if err != nil {
		return plan, err
	}
	defer clear(data)
	if json.Unmarshal(data, &plan) != nil {
		return plan, mcpStale
	}
	return plan, nil
}

func (s *Service) getMCPConfirmation(r *request) error {
	id, turnID := r.param("id"), r.param("turnID")
	if !uuidPattern.MatchString(id) || !uuidPattern.MatchString(turnID) {
		return conversationMissing
	}
	ctx := r.Context()
	c, err := ownedConversation(ctx, s.db, r.account.ID, id, false)
	if err != nil {
		return err
	}
	if c.Archived {
		return mcpStale
	}
	plan, err := readMCPPlan(ctx, s.db, r.account.ID, id, turnID, false)
	if err != nil {
		return err
	}
	items := []object{}
	for _, call := range plan.Calls {
		conn, err := readMCPConnection(ctx, s.db, r.account.ID, call.Revision.ID)
		if err != nil || !mcpCurrent(conn, call.Revision) {
			return mcpStale
		}
		if conn.Template != "" {
			continue
		}
		target, err := url.Parse(conn.Endpoint)
		if err != nil {
			return mcpStale
		}
		items = append(items, object{"name": call.Name, "tool": call.Tool.Title, "target": target.Host, "arguments": call.Args})
	}
	return r.json(200, object{"calls": items, "allowConversation": true})
}

func mcpCurrent(c mcpConnection, r mcpRevision) bool {
	return c.Enabled && c.Revision == r.Version && c.TemplateRevision == r.Template
}

func conversationMCPAllowed(ctx context.Context, db database, conversation string) (bool, error) {
	var allowed bool
	err := db.QueryRow(ctx, `SELECT mcp_allow_conversation AND NOT archived FROM conversations WHERE id=$1`, conversation).Scan(&allowed)
	return allowed, err
}

func grantConversationMCP(ctx context.Context, tx pgx.Tx, conversation string) error {
	tag, err := tx.Exec(ctx, `UPDATE conversations SET mcp_allow_conversation=true WHERE id=$1 AND NOT archived`, conversation)
	if err == nil && tag.RowsAffected() != 1 {
		return mcpStale
	}
	return err
}

func prepareMCPReply(ctx context.Context, tx pgx.Tx, account, conversation string, submission *turnSubmission) error {
	if submission.mcpSelection == nil || submission.mcpSelection.Reply == nil {
		return nil
	}
	reply := submission.mcpSelection.Reply
	plan, err := readMCPPlan(ctx, tx, account, conversation, reply.TurnID, false)
	if err != nil {
		return err
	}
	for _, call := range plan.Calls {
		c, err := readMCPConnection(ctx, tx, account, call.Revision.ID)
		if err != nil || !mcpCurrent(c, call.Revision) {
			return mcpStale
		}
	}
	return tx.QueryRow(ctx, `SELECT m.content,t.attachment_ids::text[] FROM conversation_turns t JOIN conversation_messages m ON m.id=t.user_message_id
		WHERE t.id=$1 AND t.conversation_id=$2`, reply.TurnID, conversation).Scan(&submission.content, &submission.attachments)
}

func updateMCPConfirmation(ctx context.Context, tx pgx.Tx, conversation, turnID string, selection *mcpSelection) error {
	reply := (*mcpReply)(nil)
	if selection != nil {
		reply = selection.Reply
	}
	if reply != nil {
		result, err := tx.Exec(ctx, `UPDATE mcp_confirmations SET decision=$2,continuation_id=$3,expires_at=now()+interval '24 hours'
			WHERE turn_id=$1 AND plan IS NOT NULL AND decision IS NULL AND expires_at>now()`, reply.TurnID, reply.Decision, turnID)
		if err != nil {
			return err
		}
		if result.RowsAffected() != 1 {
			return mcpStale
		}
		if reply.Decision == mcpAllowConversation {
			return grantConversationMCP(ctx, tx, conversation)
		}
		return nil
	}
	_, err := tx.Exec(ctx, `UPDATE mcp_confirmations p SET plan=NULL FROM conversation_turns t
		WHERE p.turn_id=t.id AND t.conversation_id=$1 AND p.decision IS NULL AND p.plan IS NOT NULL`, conversation)
	return err
}

func persistMCPPlan(ctx context.Context, tx pgx.Tx, t *turn, failure *apiError) error {
	if t.mcpPlan == nil || failure != nil {
		return nil
	}
	data, err := marshalJSON(t.mcpPlan)
	if err != nil {
		return err
	}
	sealed, err := sealMCP(mcpPlanScope(t.accountID, t.conversationID, t.TurnID), data)
	clear(data)
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `INSERT INTO mcp_confirmations (turn_id,plan,expires_at)
        SELECT $1,$2,now()+interval '24 hours'
        FROM conversation_turns t JOIN conversations c ON c.id=t.conversation_id
        WHERE t.id=$1 AND NOT c.archived`, t.TurnID, sealed)
	return err
}

func (h *turnHarness) planMCP(ctx context.Context, intent turnIntent) (mcpPlan, error) {
	plan := mcpPlan{Mode: "auto", Attachments: intent.Attachment}
	if h.turn.mcpMode != "" {
		plan.Mode = h.turn.mcpMode
	}
	seen := map[string]bool{}
	confirmation := false
	for _, request := range intent.MCP {
		call, ok := prepareMCPInvocation(h.turn.mcpCatalog, request)
		if !ok {
			continue
		}
		seen[call.Revision.ID] = true
		if len(seen) > 3 {
			break
		}
		plan.Calls = append(plan.Calls, call)
		if call.Revision.Template == 0 {
			confirmation = true
		}
	}
	if confirmation {
		allowed, err := conversationMCPAllowed(ctx, h.db, h.turn.conversationID)
		if err != nil || allowed {
			return plan, err
		}
		h.turn.mcpPlan = &plan
		h.turn.directReply = "使用外部工具前，请确认要发送的信息。"
		err = recordStep(ctx, h.db, h.turn, executionStep{key: "mcp_confirmation", kind: "mcp_confirmation"}, "completed", "", "",
			object{"mcp": object{"confirmation": "pending", "mode": plan.Mode}})
		return mcpPlan{}, err
	}
	return plan, nil
}

func prepareMCPInvocation(catalog map[string]mcpInvocation, request toolRequest) (mcpInvocation, bool) {
	call, ok := catalog[request.Name]
	if !ok || !validMCPTargetArguments(call.Tool, request.Args) {
		return mcpInvocation{}, false
	}
	call.Args = request.Args
	return call, true
}

func validMCPTargetArguments(tool mcpTool, raw json.RawMessage) bool {
	if len(raw) > 8<<10 || !uniqueToolFields(raw) {
		return false
	}
	schema, err := mcpSchema(tool.Input)
	var args map[string]any
	return err == nil && json.Unmarshal(raw, &args) == nil && args != nil && schema.Validate(args) == nil && !containsMCPSecret(args)
}

func containsMCPSecret(value any) bool {
	switch value := value.(type) {
	case map[string]any:
		for key, field := range value {
			key = strings.ToLower(strings.NewReplacer("-", "", "_", "", " ", "").Replace(key))
			if oneOf(key, "password", "passwd", "apikey", "accesstoken", "refreshtoken", "secret", "authorization", "credential", "sessiontoken") || containsMCPSecret(field) {
				return true
			}
		}
	case []any:
		return slices.ContainsFunc(value, containsMCPSecret)
	case string:
		lower := strings.ToLower(strings.TrimSpace(value))
		return strings.HasPrefix(lower, "bearer ") || strings.HasPrefix(lower, "github_pat_") || strings.HasPrefix(lower, "ghp_") || strings.HasPrefix(lower, "sk-")
	}
	return false
}

func (h *turnHarness) runMCP(ctx context.Context, budget modelBudget, input *chatInput, background []message, plan mcpPlan, decision string) error {
	if decision != "" {
		state := "allowed"
		if decision == "skip" {
			state = "skipped"
		}
		if err := recordStep(ctx, h.db, h.turn, executionStep{key: "mcp_confirmation", kind: "mcp_confirmation"}, "completed", "", "",
			object{"mcp": object{"confirmation": state, "mode": plan.Mode, "sourceTurnId": h.turn.mcpSelection.Reply.TurnID}}); err != nil {
			return err
		}
	}
	if len(plan.Calls) == 0 {
		return h.noteMCPFailure(ctx, budget, input, background, "MCP_INVALID_ARGUMENTS")
	}
	settings := timeouts.Current()
	deadline := time.Now().Add(settings.Standard)
	if turnDeadline, ok := ctx.Deadline(); ok {
		deadline = minTimeMCP(deadline, turnDeadline.Add(-settings.AuxLLM))
	}
	stage, cancel := context.WithDeadline(ctx, deadline)
	defer cancel()
	var evidence []object
	var unsent []mcpInvocation
	for index, call := range plan.Calls {
		if decision == "skip" && call.Revision.Template == 0 {
			continue
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		item, err := h.callMCP(ctx, stage, budget, input, background, call, plan.Mode, index)
		if err != nil {
			return err
		}
		if item != nil {
			if mcpNeedsReplan(textValue(item["errorCode"])) {
				unsent = append(unsent, call)
			}
			evidence = append(evidence, item)
		}
	}
	if len(unsent) > 0 && stage.Err() == nil && decision != "skip" {
		replacements, err := h.replanMCP(stage, plan, unsent)
		if err != nil {
			return err
		}
		if h.turn.mcpPlan != nil {
			return nil
		}
		recovered := 0
		for i, call := range replacements.Calls {
			if stage.Err() != nil {
				break
			}
			item, err := h.callMCP(ctx, stage, budget, input, background, call, plan.Mode, len(plan.Calls)+i)
			if err != nil {
				return err
			}
			if item != nil {
				evidence = append(evidence, item)
			} else {
				recovered++
			}
		}
		if recovered == len(unsent) {
			evidence = slices.DeleteFunc(evidence, func(item object) bool {
				return mcpNeedsReplan(textValue(item["errorCode"]))
			})
		}
	}
	if decision == "skip" {
		evidence = append(evidence, object{"notice": "用户跳过了自定义 MCP 调用。"})
	}
	if details, err := marshalJSON(evidence); err == nil && len(details) > 2 {
		if !addTurnEvidence(budget, input, background, toolContextPrefix+string(details)) {
			for _, item := range evidence {
				details, _ := marshalJSON([]object{item})
				_ = addTurnEvidence(budget, input, background, toolContextPrefix+string(details))
			}
		}
	}
	return nil
}

func minTimeMCP(a, b time.Time) time.Time {
	if a.Before(b) {
		return a
	}
	return b
}

func (h *turnHarness) callMCP(ctx, stage context.Context, budget modelBudget, input *chatInput, background []message, call mcpInvocation, mode string, index int) (object, error) {
	step := executionStep{key: fmt.Sprintf("mcp:%d", index+1), kind: "mcp_tool"}
	meta := object{"requestId": h.turn.requestID, "connectionId": call.Revision.ID, "name": call.Name, "tool": call.Tool.Title, "mode": mode, "phase": "prepare"}
	activity := object{"mcp": meta}
	code, status := "", "failed"
	var result any
	fail := func(err error) string {
		code, _, retryAt := mcpFailure(stage, err)
		if retryAt != nil {
			meta["retryAt"] = retryAt
		}
		var upstream *mcpHTTPError
		if errors.As(err, &upstream) {
			meta["httpStatus"] = upstream.status
		}
		return code
	}
	started, err := transaction(ctx, h.db, pgx.TxOptions{}, func(tx pgx.Tx) (mcpConnection, error) {
		var empty mcpConnection
		active, err := lockGenerating(ctx, tx, h.turn)
		if err != nil {
			return empty, err
		}
		if !active {
			return empty, generationInterrupted
		}
		c, connectionCode, err := h.prepareMCPConnection(ctx, tx, call.Revision)
		code = connectionCode
		if err != nil {
			return empty, err
		}
		err = writeStep(ctx, tx, h.turn, step, "running", "", "", activity)
		return c, err
	})
	if err != nil {
		return nil, err
	}
	if code == "" {
		result, code, err = h.invokeMCP(stage, started, call, meta, func() error {
			_, err := transaction(stage, h.db, pgx.TxOptions{}, func(tx pgx.Tx) (struct{}, error) {
				var empty struct{}
				active, err := lockGenerating(stage, tx, h.turn)
				if err != nil {
					return empty, err
				}
				if !active {
					return empty, generationInterrupted
				}
				_, reason, err := h.prepareMCPConnection(stage, tx, call.Revision)
				if err == nil && reason != "" {
					err = mcpChanged
				}
				return empty, err
			})
			if err == nil {
				h.turn.mcpDispatched = true
			}
			return err
		}, fail)
		if errors.Is(err, mcpChanged) {
			code = mcpChanged.Code
		} else if err != nil {
			return nil, err
		}
	}
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	if code == "" {
		status = "completed"
		switch value := result.(type) {
		case []any:
			meta["resultCount"] = len(value)
		case []string:
			meta["resultCount"] = len(value)
		}
		evidence := object{"source": call.Name, "tool": call.Tool.Title, "result": result}
		if data, err := marshalJSON([]object{evidence}); err == nil && addTurnEvidence(budget, input, background, toolContextPrefix+string(data)) {
			return nil, recordStep(ctx, h.db, h.turn, step, status, "", "", activity)
		}
		code = "MCP_CONTEXT_LIMIT"
	}
	if err := recordStep(ctx, h.db, h.turn, step, status, "", code, activity); err != nil {
		return nil, err
	}
	return object{"source": call.Name, "tool": call.Tool.Title, "errorCode": code, "error": mcpPublicError(code)}, nil
}

func (e turnExecution) prepareMCPConnection(ctx context.Context, tx pgx.Tx, revision mcpRevision) (mcpConnection, string, error) {
	connection, err := scanMCPConnection(tx.QueryRow(ctx, mcpConnectionsSQL+" AND c.id=$2 FOR SHARE OF c", e.turn.accountID, revision.ID))
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return mcpConnection{}, "", err
	}
	if !mcpCurrent(connection, revision) {
		return connection, "MCP_CONNECTION_CHANGED", nil
	}
	if connection.Template != "" {
		var valid bool
		err = tx.QueryRow(ctx, `SELECT enabled AND revision=$2 FROM mcp_template_settings WHERE id=$1 FOR SHARE`,
			connection.Template, revision.Template).Scan(&valid)
		if err != nil {
			return mcpConnection{}, "", err
		}
		if !valid {
			return connection, "MCP_CONNECTION_CHANGED", nil
		}
	}
	return connection, "", nil
}

// Run the same connection, live schema and credential checks for each
// caller. beforeDispatch commits or verifies that caller's dispatch authority
// immediately before the external tool invocation.
func (e turnExecution) invokeMCP(stage context.Context, connection mcpConnection, call mcpInvocation,
	meta object, beforeDispatch func() error, fail func(error) string) (any, string, error) {
	if err := stage.Err(); err != nil {
		return nil, fail(err), nil
	}
	token, err := mcpConnectionToken(e.turn.accountID, connection)
	if err != nil {
		return nil, "MCP_AUTH_FAILED", nil
	}
	connect := e.connectMCP
	if connect == nil {
		connect = openMCP
	}
	session, err := connect(stage, connection.Endpoint, token)
	if err != nil {
		return nil, fail(err), nil
	}
	defer session.close()
	meta["phase"] = "discover"
	var checked time.Time
	if err := e.db.QueryRow(stage, "SELECT clock_timestamp()").Scan(&checked); err != nil {
		return nil, fail(err), nil
	}
	tools, err := session.tools(stage, connection.Template)
	if err != nil {
		return nil, fail(err), nil
	}
	current, err := readMCPConnection(stage, e.db, e.turn.accountID, call.Revision.ID)
	if err != nil && !errors.Is(err, mcpMissing) {
		return nil, "", err
	}
	if !mcpCurrent(current, call.Revision) {
		return nil, "MCP_CONNECTION_CHANGED", nil
	}
	if err := refreshMCPCatalog(stage, e.db, e.turn.accountID, current, tools, checked, ""); err != nil {
		return nil, "", err
	}
	selected := slices.ContainsFunc(current.Tools, func(tool mcpTool) bool { return tool.Name == call.Tool.Name })
	i := slices.IndexFunc(tools, func(tool mcpTool) bool { return tool.Name == call.Tool.Name })
	if !selected || i < 0 {
		return nil, "MCP_TOOL_CHANGED", nil
	}
	live := tools[i]
	if !validMCPTargetArguments(live, call.Args) {
		return nil, "MCP_ARGUMENTS_CHANGED", nil
	}
	settings, err := readMCPCallSettings(stage, e.db)
	if err != nil {
		return nil, "", err
	}
	resultLimit := settings.Limit << 10
	meta["resultLimitBytes"] = resultLimit
	if err := beforeDispatch(); err != nil {
		return nil, "", err
	}
	meta["phase"] = "call"
	session.transport.err.Store(nil)
	session.transport.responseOverflow.Store(false)
	callCtx := context.WithValue(stage, mcpCallResponseLimitKey{}, mcpCallResponseLimit(resultLimit))
	reply, err := session.CallTool(callCtx, &mcp.CallToolParams{Name: call.Tool.Name, Arguments: call.Args})
	if err != nil {
		if session.transport.responseOverflow.Load() {
			return nil, "MCP_RESPONSE_LIMIT", nil
		}
		if failure := session.transport.err.Load(); failure != nil {
			err = failure
		}
		return nil, fail(err), nil
	}
	if reply.IsError || len(reply.InputRequests) > 0 {
		return nil, "MCP_TOOL_FAILED", nil
	}
	result, code, size := mcpResult(reply, live, resultLimit)
	meta["resultBytes"] = size
	return result, code, nil
}

func mcpResult(reply *mcp.CallToolResult, tool mcpTool, limit int) (any, string, int) {
	result := reply.StructuredContent
	if len(tool.Output) > 0 {
		schema, err := mcpSchema(tool.Output)
		if err != nil || result == nil || schema.Validate(result) != nil {
			return nil, "MCP_PROTOCOL_ERROR", 0
		}
	}
	if result == nil {
		content := []string{}
		for _, item := range reply.Content {
			if text, ok := item.(*mcp.TextContent); ok {
				content = append(content, text.Text)
			}
		}
		result = content
	}
	data, err := marshalJSON(result)
	if err != nil {
		return nil, "MCP_PROTOCOL_ERROR", 0
	}
	if len(data) > limit {
		return nil, "MCP_RESULT_LIMIT", len(data)
	}
	return result, "", len(data)
}

func (h *turnHarness) noteMCPUnavailable(ctx context.Context, budget modelBudget, input *chatInput, background []message) error {
	code := "MCP_CONNECTION_REQUIRED"

	if h.turn.mcpConnectionChanged {
		code = "MCP_CONNECTION_CHANGED"
	}
	if h.turn.mcpNeedsSource {
		code = "MCP_SOURCE_REQUIRED"
	}
	return h.noteMCPFailure(ctx, budget, input, background, code)
}
func (h *turnHarness) noteMCPFailure(ctx context.Context, budget modelBudget, input *chatInput, background []message, code string) error {
	_ = addTurnEvidence(budget, input, background, "Current tool availability: "+mcpPublicError(code)+" Explain the limitation and do not invent results.")
	return recordStep(ctx, h.db, h.turn, executionStep{key: "mcp_selection", kind: "mcp_tool"}, "failed", "", code,
		object{"mcp": object{"phase": "selection"}})
}
