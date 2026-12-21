package backend

import "testing"

func TestSkillAnalysisStrictDecode(t *testing.T) {
	var plan struct{ Queries []string }
	for _, raw := range []string{
		`{"queries":["公共交通 官方公告"]}`,
		`{"queries":["a"],"extra":true}`,
		`{"queries":["a"]}{"queries":["b"]}`,
	} {
		got := decodeSkillAnalysis([]byte(raw), &plan)
		want := raw == `{"queries":["公共交通 官方公告"]}`
		if got != want {
			t.Errorf("plan decode %s = %v, want %v", raw, got, want)
		}
		plan = struct{ Queries []string }{}
	}
	var caseInsensitive struct{ Fact string }
	if !decodeSkillAnalysis([]byte(`{"fact":"12 months"}`), &caseInsensitive) || caseInsensitive.Fact != "12 months" {
		t.Fatal("strict decode should keep encoding/json field matching")
	}
	var facts documentFacts
	for _, raw := range []string{
		`{"facts":[{"text":"fact","url":"/source"}]}`,
		`{"facts":[{"text":"fact","url":"/source","extra":true}]}`,
		`{"facts":[{"text":"fact","url":"/source"}],"extra":true}`,
		`{"facts":[{"text":"fact","url":"/source"}]} trailing`,
	} {
		got := decodeSkillAnalysis([]byte(raw), &facts)
		want := raw == `{"facts":[{"text":"fact","url":"/source"}]}`
		if got != want {
			t.Errorf("facts decode %s = %v, want %v", raw, got, want)
		}
		facts = documentFacts{}
	}
}

func TestSafeSkillQueryRejectsWhitespace(t *testing.T) {
	if safeSkillQuery("   ") || !safeSkillQuery("公共交通 官方公告") {
		t.Fatal("safeSkillQuery whitespace handling")
	}
}
