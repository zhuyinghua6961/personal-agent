package backend

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"personal-agent/backend-go/internal/timeouts"
)

type localDeviceKey struct{}

const localDeviceHeader = "X-Personal-Agent-Local-Device"
const localAccountHeader = "X-Personal-Agent-Local-Account"
const localResultHeader = "X-Personal-Agent-Local-Result"
const localReceiptLimit = 512 << 10

var localToolClosed = problem(409, "LOCAL_TOOL_CLOSED", "本机操作已结束或过期。")

type localWorkspace struct {
	Instructions    string `json:"instructions"`
	Files           bool   `json:"files"`
	Commands        bool   `json:"commands"`
	ProjectCommands bool   `json:"projectCommands,omitempty"`
	DateCommand     bool   `json:"dateCommand,omitempty"`
	BrowserRead     bool   `json:"browserRead,omitempty"`
	Bound           *bool  `json:"bound,omitempty"`
}

func (w *localWorkspace) isBound() bool {
	if w == nil {
		return false
	}
	if w.Bound != nil {
		return *w.Bound
	}
	return w.Files || w.Commands
}

func localDevice(ctx context.Context) string {
	id, _ := ctx.Value(localDeviceKey{}).(string)
	return id
}

func onLocalDevice(next endpoint) endpoint {
	return func(r *request) error {
		device := r.Request.Header.Get(localDeviceHeader)
		if device != "" {
			if expected := r.Request.Header.Get(localAccountHeader); expected != "" && expected != r.account.ID {
				return problem(409, "LOCAL_ACCOUNT_CHANGED", "请切回本地会话的原账号。")
			}
			if !uuidPattern.MatchString(device) {
				return conversationInvalid
			}
			r.Request = r.WithContext(context.WithValue(r.Context(), localDeviceKey{}, device))
		}
		return next(r)
	}
}

func (w *localWorkspace) allows(name string) bool {
	if w == nil {
		return false
	}
	if name == localBrowserTool {
		return w.BrowserRead
	}
	if name == "local_command" {
		return w.Commands
	}
	return w.Files && oneOf(name, "local_list", "local_search", "local_read", "local_create", "local_modify", "local_overwrite", "local_delete")
}

func isLocalTool(name string) bool {
	return (&localWorkspace{Files: true, Commands: true, BrowserRead: true}).allows(name)
}

func (w *localWorkspace) allowsCall(tool toolRequest) bool {
	if !w.allows(tool.Name) {
		return false
	}
	if tool.Name != "local_command" {
		return true
	}
	var cmd struct {
		Tool string `json:"tool"`
	}
	if json.Unmarshal(tool.Args, &cmd) != nil {
		return false
	}
	if cmd.Tool == "date" {
		var date struct {
			Tool  string `json:"tool"`
			Input string `json:"input"`
		}
		return w.DateCommand && decodeToolArgs(tool.Args, &date) == nil && date.Input == "."
	}
	if oneOf(cmd.Tool, "read", "count", "uppercase", "match", "wait", "git_status", "git_diff", "rg") {
		return true
	}
	return w.ProjectCommands && oneOf(cmd.Tool, "npm_test", "npm_build", "npm_script", "node_script", "mcp_list", "mcp_call")
}

type localToolRequest struct {
	CallID    string          `json:"callId"`
	TurnID    string          `json:"turnId"`
	Name      string          `json:"name"`
	Arguments json.RawMessage `json:"arguments"`
	ExpiresAt time.Time       `json:"expiresAt"`
}

type localToolReceipt struct {
	CallID string          `json:"callId"`
	Status string          `json:"status"`
	Code   string          `json:"code,omitempty"`
	Result json.RawMessage `json:"result,omitempty"`
	Trace  json.RawMessage `json:"trace,omitempty"`
}

func pendingLocalCalls(ctx context.Context, db database, conversationID string) ([]localToolRequest, error) {
	return queryRows(ctx, db, `SELECT c.call_id,c.turn_id,c.tool,c.arguments,c.expires_at
		FROM agent_local_tool_calls c JOIN conversation_turns t ON t.id=c.turn_id
		WHERE t.conversation_id=$1 AND t.status='generating' AND c.receipt IS NULL
		AND c.expires_at>clock_timestamp() ORDER BY c.expires_at,c.call_id`, func(row rowScanner) (localToolRequest, error) {
		var call localToolRequest
		err := row.Scan(&call.CallID, &call.TurnID, &call.Name, &call.Arguments, &call.ExpiresAt)
		return call, err
	}, conversationID)
}

func (s *Service) submitLocalToolReceipt(r *request, conversationID, turnID string) error {
	ctx := r.Context()
	if localDevice(ctx) == "" {
		return conversationMissing
	}
	body, err := r.body(localReceiptLimit, true, conversationInvalid, conversationTooLarge)
	if err != nil {
		return err
	}
	var receipt localToolReceipt
	if !allowedFields(body, "callId", "status", "code", "result", "trace") ||
		json.Unmarshal(r.rawBody, &receipt) != nil || !uuidPattern.MatchString(receipt.CallID) ||
		!oneOf(receipt.Status, "succeeded", "failed", "denied", "cancelled", "expired", "interrupted") ||
		receipt.Code != "" && !validText(receipt.Code, 128) || len(receipt.Result) > 32<<10 {
		return conversationInvalid
	}
	_, err = transaction(ctx, s.db, pgx.TxOptions{}, func(tx pgx.Tx) (struct{}, error) {
		var empty struct{}
		var acceptsReceipt, same bool
		var tool string
		var browserClaimed bool
		var received *bool
		err := tx.QueryRow(ctx, `SELECT (t.status='generating' AND c.expires_at>clock_timestamp()) OR (t.status='failed' AND c.tool<>$7),
			c.receipt IS NOT NULL,c.receipt=$5::jsonb,c.tool,c.browser_claimed_at IS NOT NULL
			FROM agent_local_tool_calls c JOIN conversation_turns t ON t.id=c.turn_id
			JOIN conversations v ON v.id=t.conversation_id
			WHERE c.call_id=$1 AND t.id=$2 AND v.id=$3 AND v.account_id=$4 AND v.local_device_id=$6::uuid
			FOR UPDATE OF t,c`, receipt.CallID, turnID, conversationID, r.account.ID, receipt, localDevice(ctx), localBrowserTool).Scan(&acceptsReceipt, &same, &received, &tool, &browserClaimed)
		if errors.Is(err, pgx.ErrNoRows) {
			return empty, conversationMissing
		}
		if err != nil {
			return empty, err
		}
		if same && received != nil && *received {
			return empty, nil
		}
		if tool == localBrowserTool && receipt.Status == "succeeded" {
			if !browserClaimed {
				return empty, localToolClosed
			}
			if _, valid := readBrowserReceipt(receipt.Result); !valid {
				return empty, conversationInvalid
			}
		}
		// A late receipt after failure is still audit evidence for work the
		// desktop may already have performed. It never reopens the turn.
		if !acceptsReceipt || same {
			return empty, localToolClosed
		}
		_, err = tx.Exec(ctx, `UPDATE agent_local_tool_calls SET receipt=$2 WHERE call_id=$1`, receipt.CallID, receipt)
		return empty, err
	})
	if err != nil {
		return err
	}
	return r.json(http.StatusAccepted, object{"callId": receipt.CallID})
}

func (e agentDecisionRun) executeLocalTool(ctx context.Context, callID string, tool toolRequest, until time.Time) (toolResult, error) {
	result := toolResult{Name: tool.Name, Status: "failed"}
	if !e.turn.localWorkspace.allowsCall(tool) || e.attempt != nil {
		result.Error = "LOCAL_TOOL_UNAVAILABLE"
		return result, nil
	}
	if deadline, exists := ctx.Deadline(); exists {
		until = minTimeMCP(until, deadline.Add(-timeouts.Current().Control))
	}
	if !time.Now().Before(until) {
		result.Error = "LOCAL_TOOL_TIMEOUT"
		return result, nil
	}
	_, err := transaction(ctx, e.db, pgx.TxOptions{}, func(tx pgx.Tx) (struct{}, error) {
		var empty struct{}
		if err := e.lock(ctx, tx); err != nil {
			return empty, err
		}
		tag, err := tx.Exec(ctx, `INSERT INTO agent_local_tool_calls (call_id,turn_id,tool,arguments,expires_at)
			VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`, callID, e.turn.TurnID, tool.Name, tool.Args, until)
		if err != nil || tag.RowsAffected() == 0 {
			return empty, err
		}
		payload := e.turn.event()
		payload["callId"] = callID
		return empty, appendEvent(ctx, tx, e.turn.accountID, "turn.local_tool", payload)
	})
	if err != nil {
		return result, err
	}
	return e.awaitLocalTool(ctx, callID, tool.Name)
}

func (e agentDecisionRun) awaitLocalTool(ctx context.Context, callID, name string) (toolResult, error) {
	result := toolResult{Name: name, Status: "failed"}
	for {
		var receipt *localToolReceipt
		var pending bool
		if err := e.db.QueryRow(ctx, `SELECT receipt,expires_at>clock_timestamp() FROM agent_local_tool_calls WHERE call_id=$1`, callID).Scan(&receipt, &pending); err != nil {
			return result, err
		}
		if receipt != nil {
			result.Status, result.Result, result.Error = receipt.Status, receipt.Result, receipt.Code
			return result, nil
		}
		if !pending {
			result.Error = "LOCAL_TOOL_TIMEOUT"
			return result, nil
		}
		if !pause(ctx, conversationEventPollInterval) {
			return result, context.Cause(ctx)
		}
	}
}

func validTextOrEmptyLocal(text string) bool {
	return !strings.ContainsRune(text, 0) && textLength(text) <= 20000
}

func sameLocalWorkspace(a, b *localWorkspace) bool {
	if a == nil || b == nil {
		return a == b
	}
	sameBound := (a.Bound == nil && b.Bound == nil) || (a.Bound != nil && b.Bound != nil && *a.Bound == *b.Bound)
	return a.Instructions == b.Instructions && a.Files == b.Files && a.Commands == b.Commands &&
		a.ProjectCommands == b.ProjectCommands && a.DateCommand == b.DateCommand && a.BrowserRead == b.BrowserRead && sameBound
}

func validAgentToolArgs(tool *toolRequest) bool {
	if !isLocalTool(tool.Name) {
		return decodeToolArgs(tool.Args, &object{}) == nil
	}
	args := bytes.TrimSpace(tool.Args)
	return len(args) > 0 && len(args) <= 64<<10 && args[0] == '{' && json.Valid(args)
}
