package backend

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestAgentOutputContracts(t *testing.T) {
	decision := agentDecisionOutputContract(agentDecisionScopeMain, nil)
	if !decision.valid() || decision.ID != "agent_decision" {
		t.Fatalf("invalid decision contract: %+v", decision)
	}
	if data, err := json.Marshal(decision); err != nil || string(data) != `{"id":"agent_decision","scope":"main"}` {
		t.Fatalf("decision contract JSON: %s %v", data, err)
	}
	if data, err := json.Marshal(chatInput{OutputContract: decision}); err != nil || !strings.Contains(string(data), `"outputContract":{"id":"agent_decision","scope":"main"}`) {
		t.Fatalf("chat input contract JSON: %s %v", data, err)
	}
	child := agentDecisionOutputContract(agentDecisionScopeChild, []string{"mcp_1"})
	if !child.valid() || child.Scope != "child" || len(child.MCPTools) != 1 || child.MCPTools[0] != "mcp_1" {
		t.Fatalf("child decision contract: %+v", child)
	}
	recovery := answerRecoveryOutputContract()
	if !recovery.valid() || recovery.ID != "answer_recovery" {
		t.Fatalf("invalid recovery contract: %+v", recovery)
	}
	if data, err := json.Marshal(recovery); err != nil || string(data) != `{"id":"answer_recovery"}` {
		t.Fatalf("recovery contract JSON: %s %v", data, err)
	}
	text := agentReportOutputContract(agentTaskSpec{Goal: "Summarize", ReportFormat: "One paragraph"})
	if !text.valid() || text.ReportKind != "text" {
		t.Fatalf("text report contract: %+v", text)
	}
	if data, err := json.Marshal(text); err != nil || string(data) != `{"id":"agent_report","reportKind":"text"}` {
		t.Fatalf("text report contract JSON: %s %v", data, err)
	}
	jsonReport := agentReportOutputContract(agentTaskSpec{
		Goal: "Check totals", ReportFormat: "JSON", ReportKind: "json",
		ReportFields: []string{"total", "rows"}, ReportFieldTypes: map[string]string{"total": "number", "rows": "array"},
		RequireSources: true,
	})
	if !jsonReport.valid() {
		t.Fatalf("json report contract: %+v", jsonReport)
	}
	data, err := json.Marshal(jsonReport)
	if err != nil {
		t.Fatal(err)
	}
	var decoded modelOutputContract
	if err := json.Unmarshal(data, &decoded); err != nil || !decoded.valid() || len(decoded.ReportFields) != 2 ||
		decoded.ReportFieldTypes["total"] != "number" || !decoded.RequireSources {
		t.Fatalf("json report contract roundtrip: %s %+v %v", data, decoded, err)
	}
}

func TestAgentOutputContractValidation(t *testing.T) {
	fields := make([]string, 33)
	for index := range fields {
		fields[index] = "field" + string(rune('a'+index))
	}
	for _, contract := range []modelOutputContract{
		{},
		{ID: ""},
		{ID: "agent_decision", Scope: "other"},
		{ID: "agent_decision", MCPTools: []string{"mcp_1", "mcp_1"}},
		{ID: "agent_decision", MCPTools: []string{"mcp_1", "mcp_2", "mcp_3", "mcp_4", "mcp_5", "mcp_6", "mcp_7", "mcp_8", "mcp_9", "mcp_10", "mcp_11", "mcp_12", "mcp_13"}},
		{ID: "agent_decision", ReportKind: "text"},
		{ID: "agent_decision", RequireSources: true},
		{ID: "agent_report", Scope: "main", ReportKind: "text"},
		{ID: "answer_recovery", ReportFields: []string{"x"}},
		{ID: "agent_report", ReportKind: "json"},
		{ID: "agent_report", ReportKind: "json", ReportFields: fields[:32], ReportFieldTypes: map[string]string{"missing": "string"}},
		{ID: "agent_report", ReportKind: "json", ReportFields: fields[:32], ReportFieldTypes: map[string]string{fields[0]: "date"}},
		{ID: "agent_report", ReportKind: "json", ReportFields: append(fields[:32:32], fields[0])},
		{ID: "agent_report", ReportKind: "json", ReportFields: fields},
		{ID: "agent_report", ReportKind: "text", ReportFields: []string{"x"}},
		{ID: "agent_decision", Scope: "child", LocalBashReadonly: true, LocalCommands: true},
		{ID: "agent_decision", Scope: "child", LocalParallelRead: true, LocalFiles: true},
		{ID: "agent_decision", Scope: "main", LocalBashReadonly: true, LocalCommands: false},
		{ID: "agent_decision", Scope: "main", LocalParallelRead: true, LocalFiles: false, LocalBashReadonly: false},
		{ID: "agent_report", ReportKind: "text", LocalBashReadonly: true},
		{ID: "agent_report", ReportKind: "markdown", ReportFieldTypes: map[string]string{"x": "string"}},
	} {
		if contract.valid() {
			t.Fatalf("accepted invalid contract: %+v", contract)
		}
	}
	valid := []modelOutputContract{
		{ID: "agent_decision"},
		{ID: "agent_decision", Scope: "main"},
		{ID: "agent_decision", Scope: "child", MCPTools: []string{"mcp_1"}},
		{ID: "answer_recovery"},
		{ID: "agent_report", ReportKind: "text"},
		{ID: "agent_report", ReportKind: "markdown", RequireSources: true},
		{ID: "agent_report", ReportKind: "json", ReportFields: []string{"a", "b"}},
		{ID: "agent_decision", Scope: "main", LocalFiles: true, LocalCommands: true, LocalBashReadonly: true, LocalParallelRead: true},
		{ID: "agent_decision", Scope: "main", LocalFiles: true, LocalParallelRead: true},
		{ID: "agent_report", ReportKind: "json", ReportFields: []string{"a"}, ReportFieldTypes: map[string]string{"a": "object"}},
	}
	for _, contract := range valid {
		if !contract.valid() {
			t.Fatalf("rejected valid contract: %+v", contract)
		}
	}
}

func TestAnswerRecoveryDecisionDefaultsToKeep(t *testing.T) {
	for input, want := range map[string]string{
		`{"kind":"regenerate"}`:              "regenerate",
		`{"kind":"keep"}`:                    "keep",
		`{"kind":"regenerate","text":"x"}`:   "keep",
		`{"kind":"other"}`:                   "keep",
		`{}`:                                 "keep",
		`not-json`:                           "keep",
		`{"kind":"regenerate"} {"kind":"x"}`: "keep",
	} {
		if got := parseAnswerRecoveryDecision(input); got != want {
			t.Fatalf("parseAnswerRecoveryDecision(%q) = %q, want %q", input, got, want)
		}
	}
}

func TestFormalAgentReportRequiresEnvelope(t *testing.T) {
	spec := agentTaskSpec{ReportKind: "markdown"}
	for _, input := range []string{
		"# Bare Markdown",
		`{"reportVersion":1,"report":"# Markdown","sourceCallIds":[]}`,
		`{"reportVersion":1,"report":{},"sourceCallIds":[],"unresolved":[]}`,
		`{"reportVersion":1,"report":"body","sourceCallIds":[],"unresolved":null}`,
		`{"reportVersion":1,"report":"body","sourceCallIds":[],"unresolved":[],"unexpected":true}`,
		`{"reportVersion":1,"report":"body","sourceCallIds":[],"unresolved":[]} trailing`,
	} {
		if report, details := parseFormalAgentReport(spec, input); len(report) != 0 || len(details.Issues) == 0 {
			t.Fatalf("formal report accepted invalid output %q", input)
		}
	}
	if report, details := parseFormalAgentReport(spec, `{"reportVersion":1,"report":"# Markdown","sourceCallIds":[],"unresolved":[]}`); string(report) != `"# Markdown"` || len(details.Issues) != 0 {
		t.Fatalf("formal report: %s, %+v", report, details)
	}
	if report, details := parseAgentReport(spec, "# Old Markdown"); string(report) != `"# Old Markdown"` || len(details.Issues) != 0 {
		t.Fatalf("legacy report: %s, %+v", report, details)
	}
}

func TestAllowedAgentActionScopes(t *testing.T) {
	run := agentDecisionRun{turnExecution: turnExecution{turn: &turn{mcpCatalog: map[string]mcpInvocation{"mcp_1": {}}}}}
	for _, kind := range []string{"create", "wake", "update", "hint", "retry", "interrupt", "status", "wait_any", "wait_all", "finalize", "tool", "skill"} {
		if !run.allowedAgentAction(agentAction{Kind: kind}) {
			t.Fatalf("main scope rejected action %q", kind)
		}
	}
	if !run.allowedAgentAction(agentAction{Kind: "command", Command: &agentCommand{Kind: "create"}}) {
		t.Fatal("main scope rejected direct command variant")
	}
	if run.allowedAgentAction(agentAction{Kind: "report"}) {
		t.Fatal("main scope accepted report")
	}
	if !run.allowedAgentAction(agentAction{Kind: "mcp", Tool: &toolRequest{Name: "mcp_1"}}) ||
		run.allowedAgentAction(agentAction{Kind: "mcp", Tool: &toolRequest{Name: "mcp_2"}}) {
		t.Fatal("main MCP catalog scope mismatch")
	}
	run.attempt = &agentAttempt{}
	for _, kind := range []string{"tool", "skill", "report"} {
		if !run.allowedAgentAction(agentAction{Kind: kind}) {
			t.Fatalf("child scope rejected action %q", kind)
		}
	}
	if !run.allowedAgentAction(agentAction{Kind: "mcp", Tool: &toolRequest{Name: "mcp_1"}}) {
		t.Fatal("child scope rejected authorized MCP tool")
	}
	for _, kind := range []string{"create", "wake", "update", "hint", "retry", "interrupt", "status", "wait_any", "wait_all", "finalize", "command"} {
		if run.allowedAgentAction(agentAction{Kind: kind}) {
			t.Fatalf("child scope accepted action %q", kind)
		}
	}
}
