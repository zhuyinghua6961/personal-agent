package backend

import (
	"context"
	"encoding/json"
	"errors"
	"maps"
	"reflect"
	"slices"
	"strconv"
)

func (h *turnHarness) replanMCP(ctx context.Context, plan mcpPlan, unsent []mcpInvocation) (mcpPlan, error) {
	var empty mcpPlan
	source := h.turn.TurnID
	if selection := h.turn.mcpSelection; selection != nil && selection.Reply != nil {
		source = selection.Reply.TurnID
	}
	var question string
	var revisions []mcpRevision
	if err := h.db.QueryRow(ctx, `SELECT u.content,t.mcp_snapshot FROM conversation_turns t
		JOIN conversation_messages u ON u.id=t.user_message_id
		JOIN conversations c ON c.id=t.conversation_id WHERE t.id=$1 AND c.id=$2 AND c.account_id=$3`,
		source, h.turn.conversationID, h.turn.accountID).Scan(&question, &revisions); err != nil {
		return empty, err
	}
	if prohibitsWeb(question) {
		return empty, nil
	}
	catalog := make(map[string]mcpInvocation)
	var completed []mcpInvocation
	for _, call := range plan.Calls {
		if !slices.ContainsFunc(unsent, func(item mcpInvocation) bool {
			return sameMCPRequest(item, call)
		}) {
			completed = append(completed, call)
		}
	}
	for _, call := range unsent {
		if !slices.Contains(revisions, call.Revision) {
			revisions = append(revisions, call.Revision)
		}
	}
	for _, revision := range revisions {
		connection, err := readMCPConnection(ctx, h.db, h.turn.accountID, revision.ID)
		if errors.Is(err, mcpMissing) {
			continue
		}
		if err != nil {
			return empty, err
		}
		if !mcpCurrent(connection, revision) {
			continue
		}
		for _, tool := range connection.Tools {
			if len(catalog) == 12 {
				break
			}
			if slices.Contains(connection.missingTools, tool.Name) {
				continue
			}
			alias := "mcp_" + strconv.Itoa(len(catalog)+1)
			catalog[alias] = mcpInvocation{Revision: revision, Name: connection.Name, Tool: tool}
		}
	}
	if len(catalog) == 0 || h.client == nil {
		return empty, nil
	}
	tools := make([]mcpIntentTool, 0, len(catalog))
	for _, alias := range slices.Sorted(maps.Keys(catalog)) {
		call := catalog[alias]
		tools = append(tools, mcpIntentTool{alias, call.Name, call.Tool.Title, call.Tool.Description, call.Tool.Input})
	}
	models, err := h.client.list(ctx, h.turn.requestID, h.turn.version)
	if err != nil {
		return empty, nil
	}
	intent, err := h.recognizeIntent(ctx, intentQuestion{mcpRefresh: true, Question: question, WebAllowed: true, MCP: tools}, models)
	if err != nil {
		return empty, nil
	}
	// Drop unchanged rejected requests and requests already handled in this turn.
	intent.MCP = slices.DeleteFunc(intent.MCP, func(request toolRequest) bool {
		call, valid := prepareMCPInvocation(catalog, request)
		return !valid || slices.ContainsFunc(completed, func(item mcpInvocation) bool { return sameMCPRequest(item, call) }) ||
			slices.ContainsFunc(unsent, func(item mcpInvocation) bool { return sameMCPRequest(item, call) })
	})
	intent.MCP = intent.MCP[:min(len(intent.MCP), len(unsent))]
	if len(intent.MCP) == 0 {
		return empty, nil
	}
	execution := *h.turn
	execution.mcpCatalog, execution.mcpMode = catalog, plan.Mode
	planner := *h
	planner.turn = &execution
	replacement, err := planner.planMCP(ctx, intent)
	if err == nil && execution.mcpPlan != nil {
		h.turn.mcpPlan, h.turn.directReply = execution.mcpPlan, execution.directReply
	}
	return replacement, err
}

func sameMCPRequest(a, b mcpInvocation) bool {
	if a.Revision != b.Revision || a.Tool.Name != b.Tool.Name {
		return false
	}
	var first, second map[string]any
	return json.Unmarshal(a.Args, &first) == nil && json.Unmarshal(b.Args, &second) == nil && reflect.DeepEqual(first, second)
}
