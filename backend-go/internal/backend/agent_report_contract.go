package backend

import (
	"context"
	"encoding/json"
	"io"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5"
)

type agentReportSource struct {
	CallID string `json:"callId"`
	Title  string `json:"title"`
}

type agentReportDetails struct {
	Sources      []agentReportSource `json:"sources,omitempty"`
	Unresolved   []string            `json:"unresolved,omitempty"`
	Issues       []string            `json:"issues,omitempty"`
	RequestedIDs []string            `json:"-"`
}

// Keep the legacy reader for historical or bare reports; a new formal report
// must always use the complete envelope, even with an older Runtime instance.
func parseAgentReport(spec agentTaskSpec, text string) (json.RawMessage, *agentReportDetails) {
	return parseAgentReportOutput(spec, text, false)
}

func parseFormalAgentReport(spec agentTaskSpec, text string) (json.RawMessage, *agentReportDetails) {
	return parseAgentReportOutput(spec, text, true)
}

func parseAgentReportOutput(spec agentTaskSpec, text string, formal bool) (json.RawMessage, *agentReportDetails) {
	details := &agentReportDetails{}
	if len(text) > 128<<10 || trim(text) == "" {
		details.Issues = []string{"报告为空或超过长度上限"}
		return nil, details
	}
	var envelope struct {
		Version    *int            `json:"reportVersion"`
		Report     json.RawMessage `json:"report"`
		SourceIDs  []string        `json:"sourceCallIds"`
		Unresolved []string        `json:"unresolved"`
	}
	if formal {
		decoder := json.NewDecoder(strings.NewReader(text))
		decoder.DisallowUnknownFields()
		if decoder.Decode(&envelope) != nil || decoder.Decode(new(any)) != io.EOF || envelope.Version == nil ||
			len(envelope.Report) == 0 || envelope.SourceIDs == nil || envelope.Unresolved == nil {
			details.Issues = []string{"正式报告必须包含完整的报告信封"}
			return nil, details
		}
	} else if json.Unmarshal([]byte(text), &envelope) != nil {
		envelope.Version = nil
	}
	var report json.RawMessage
	if envelope.Version != nil {
		if *envelope.Version != 1 || len(envelope.SourceIDs) > 16 || len(envelope.Unresolved) > 16 {
			details.Issues = []string{"报告版本或来源与缺项数量不符合约定"}
			return nil, details
		}
		report = envelope.Report
		for _, id := range envelope.SourceIDs {
			if !uuidPattern.MatchString(id) || slices.Contains(details.RequestedIDs, id) {
				details.Issues = append(details.Issues, "来源调用标识格式无效或重复")
				break
			}
			details.RequestedIDs = append(details.RequestedIDs, id)
		}
		for _, item := range envelope.Unresolved {
			if validText(item, 512) {
				details.Unresolved = append(details.Unresolved, item)
			} else {
				details.Issues = append(details.Issues, "缺项说明为空或超过长度上限")
				break
			}
		}
	} else if spec.ReportKind == "json" {
		report = json.RawMessage(text)
	} else {
		report, _ = json.Marshal(text)
	}
	if spec.RequireSources && len(details.RequestedIDs) == 0 {
		details.Issues = append(details.Issues, "缺少报告约定的证据来源")
	}
	if spec.ReportKind != "json" {
		var body string
		if json.Unmarshal(report, &body) != nil || trim(body) == "" {
			details.Issues = append(details.Issues, "报告正文必须为非空文本")
		}
	} else {
		var fields map[string]json.RawMessage
		if json.Unmarshal(report, &fields) != nil || fields == nil || !uniqueToolFields(report) {
			details.Issues = append(details.Issues, "报告必须是字段不重复的 JSON 对象")
		} else {
			for _, field := range spec.ReportFields {
				value, ok := fields[field]
				if !ok {
					details.Issues = append(details.Issues, "缺少字段 "+field)
				} else if kind := spec.ReportFieldTypes[field]; kind != "" && !reportFieldMatches(value, kind) {
					details.Issues = append(details.Issues, "字段 "+field+" 应为 "+kind)
				}
			}
			for field := range fields {
				if !slices.Contains(spec.ReportFields, field) {
					details.Issues = append(details.Issues, "报告包含约定以外的字段")
					break
				}
			}
		}
	}
	if len(details.Issues) != 0 {
		return nil, details
	}
	return report, details
}

func reportFieldMatches(value json.RawMessage, kind string) bool {
	value = json.RawMessage(strings.TrimSpace(string(value)))
	if len(value) == 0 {
		return false
	}
	switch value[0] {
	case '"':
		return kind == "string"
	case '[':
		return kind == "array"
	case '{':
		return kind == "object"
	case 'f', 't':
		return kind == "boolean"
	case 'n':
		return false
	default:
		return kind == "number"
	}
}

func verifyAgentReportSources(ctx context.Context, tx pgx.Tx, t *turn, attemptID string, details *agentReportDetails) error {
	for _, id := range details.RequestedIDs {
		var title *string
		err := tx.QueryRow(ctx, `SELECT (
			SELECT CASE d.action->>'kind'
				WHEN 'tool' THEN CASE WHEN d.action#>>'{tool,name}'='vision_inspect' THEN d.action_result#>>'{source,file}'
					ELSE COALESCE(d.action_result->'tool'->>'name',d.action_result#>>'{web,sources,0,title}') END
				WHEN 'mcp' THEN d.action_result->'mcp'->>'tool'
				WHEN 'skill' THEN COALESCE(d.action_result->'skill'->>'name',
					(SELECT o.filename FROM agent_artifacts p JOIN stored_objects o ON o.id=p.object_id WHERE p.call_id=d.model_call_id))
			END FROM agent_decisions d WHERE d.attempt_id=$1 AND d.model_call_id=$2
			AND d.action_result IS NOT NULL AND NOT d.action_result ? 'error' AND (`+agentSourceConnectionCurrent+`)
		) FROM (SELECT $3::text AS account_id) scope`, attemptID, id, t.accountID).Scan(&title)
		if err != nil {
			return err
		}
		if title == nil || trim(*title) == "" {
			details.Issues = append(details.Issues, "来源调用 "+id+" 不属于本次尝试、尚未完成或已经失效")
		} else {
			details.Sources = append(details.Sources, agentReportSource{id, *title})
		}
	}
	return nil
}

// For a templated connection, both the account connection and shared template
// revision must still match. Local tools have no remote connection to recheck.
const agentSourceConnectionCurrent = `d.action->>'kind'<>'mcp' OR EXISTS(
	SELECT FROM mcp_connections c LEFT JOIN mcp_template_settings s ON s.id=c.template
	CROSS JOIN LATERAL (SELECT COALESCE(d.mcp_invocation,(
		SELECT confirmation.invocation FROM agent_mcp_confirmations confirmation WHERE confirmation.call_id=d.model_call_id
	))->'Revision' AS revision) pinned
	WHERE c.id::text=pinned.revision->>'id' AND c.account_id=scope.account_id AND c.enabled
	AND c.revision=(pinned.revision->>'version')::bigint
	AND (c.template IS NULL AND (pinned.revision->>'template')::bigint=0
		OR s.enabled AND s.revision=c.template_revision AND s.revision=(pinned.revision->>'template')::bigint)
)`
