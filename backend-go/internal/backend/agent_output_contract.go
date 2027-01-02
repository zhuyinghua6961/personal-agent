package backend

import (
	"encoding/json"
	"io"
	"maps"
	"slices"
	"strings"
)

const (
	agentDecisionOutputID   = "agent_decision"
	agentReportOutputID     = "agent_report"
	answerRecoveryOutputID  = "answer_recovery"
	agentDecisionScopeMain  = "main"
	agentDecisionScopeChild = "child"
	agentMaxReportFields    = 32
	agentMaxMCPToolNames    = 12
)

// modelOutputContract identifies the structural contract sent to Runtime for
// one model step. Dynamic report fields are bounded to the same rules as a
// persisted agentTaskSpec so the provider schema and local parser agree.
type modelOutputContract struct {
	ID                string            `json:"id"`
	Scope             string            `json:"scope,omitempty"`
	LocalFiles        bool              `json:"localFiles,omitempty"`
	LocalCommands     bool              `json:"localCommands,omitempty"`
	ProjectCommands   bool              `json:"projectCommands,omitempty"`
	DateCommand       bool              `json:"dateCommand,omitempty"`
	LocalBrowserRead  bool              `json:"localBrowserRead,omitempty"`
	LocalBashReadonly bool              `json:"localBashReadonly,omitempty"`
	LocalParallelRead bool              `json:"localParallelRead,omitempty"`
	MCPTools          []string          `json:"mcpTools,omitempty"`
	ReportKind        string            `json:"reportKind,omitempty"`
	ReportFields      []string          `json:"reportFields,omitempty"`
	ReportFieldTypes  map[string]string `json:"reportFieldTypes,omitempty"`
	RequireSources    bool              `json:"requireSources,omitempty"`
}

func (c modelOutputContract) valid() bool {
	if !validText(c.ID, 64) {
		return false
	}
	if c.ID == agentDecisionOutputID {
		return oneOf(c.Scope, "", agentDecisionScopeMain, agentDecisionScopeChild) &&
			(!c.LocalFiles && !c.LocalCommands && !c.LocalBrowserRead && !c.LocalBashReadonly && !c.LocalParallelRead || c.Scope == agentDecisionScopeMain) &&
			(!c.ProjectCommands && !c.DateCommand && !c.LocalBashReadonly || c.LocalCommands) &&
			(!c.LocalParallelRead || c.LocalFiles || c.LocalBashReadonly) &&
			validAgentMCPToolNames(c.MCPTools) && c.ReportKind == "" &&
			len(c.ReportFields) == 0 && len(c.ReportFieldTypes) == 0 && !c.RequireSources
	}
	if c.Scope != "" || len(c.MCPTools) != 0 || c.LocalFiles || c.LocalCommands || c.ProjectCommands || c.DateCommand ||
		c.LocalBrowserRead || c.LocalBashReadonly || c.LocalParallelRead {
		return false
	}
	if c.ID == agentReportOutputID {
		return oneOf(c.ReportKind, "", "text", "markdown", "json") &&
			validAgentReportFields(c.ReportKind, c.ReportFields, c.ReportFieldTypes)
	}
	return c.ReportKind == "" && len(c.ReportFields) == 0 && len(c.ReportFieldTypes) == 0 && !c.RequireSources
}

func validAgentMCPToolNames(names []string) bool {
	if len(names) > agentMaxMCPToolNames {
		return false
	}
	seen := make(map[string]bool, len(names))
	for _, name := range names {
		if !validText(name, 64) || seen[name] {
			return false
		}
		seen[name] = true
	}
	return true
}

func agentDecisionOutputContract(scope string, mcpTools []string) *modelOutputContract {
	contract := &modelOutputContract{ID: agentDecisionOutputID, Scope: scope}
	if len(mcpTools) > 0 {
		contract.MCPTools = slices.Clone(mcpTools)
	}
	return contract
}

func answerRecoveryOutputContract() *modelOutputContract {
	return &modelOutputContract{ID: answerRecoveryOutputID}
}

func agentReportOutputContract(spec agentTaskSpec) *modelOutputContract {
	contract := &modelOutputContract{ID: agentReportOutputID, ReportKind: spec.ReportKind, RequireSources: spec.RequireSources}
	if contract.ReportKind == "" {
		contract.ReportKind = "text"
	}
	if contract.ReportKind == "json" {
		contract.ReportFields = slices.Clone(spec.ReportFields)
		contract.ReportFieldTypes = maps.Clone(spec.ReportFieldTypes)
	}
	return contract
}

func validAgentReportFields(kind string, fields []string, fieldTypes map[string]string) bool {
	switch kind {
	case "", "text", "markdown":
		return len(fields) == 0 && len(fieldTypes) == 0
	case "json":
		if len(fields) == 0 || len(fields) > agentMaxReportFields {
			return false
		}
		seen := make(map[string]bool, len(fields))
		for _, field := range fields {
			if !validText(field, 128) || seen[field] {
				return false
			}
			seen[field] = true
		}
		for name, value := range fieldTypes {
			if !seen[name] || !oneOf(value, "string", "boolean", "number", "array", "object") {
				return false
			}
		}
		return true
	default:
		return false
	}
}

// Recovery has always defaulted to keep when the model reply is unavailable or
// does not match the strict keep/regenerate contract.
func parseAnswerRecoveryDecision(text string) string {
	var decision struct {
		Kind string `json:"kind"`
	}
	decoder := json.NewDecoder(strings.NewReader(text))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&decision) == nil && decoder.Decode(new(any)) == io.EOF && oneOf(decision.Kind, "keep", "regenerate") {
		return decision.Kind
	}
	return "keep"
}
