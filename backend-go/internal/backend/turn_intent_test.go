package backend

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"
)

func TestHarnessIntentValidation(t *testing.T) {
	links, _ := linkCandidates("读 https://EXAMPLE.org:443/a#part 和 https://example.org/a", []string{"https://example.org/earlier"})
	if len(links) != 1 || links[0].URL != "https://example.org/a" {
		t.Fatalf("canonical links: %+v", links)
	}
	question := intentQuestion{HasAttachments: true, WebAllowed: true, Links: links}
	plan := turnIntent{Web: "read_then_search", Attachment: true, Links: []int{1}, Topic: "广州 馆藏 2026–2027"}
	parse := func(plan turnIntent, question intentQuestion) (turnIntent, error) {
		data, _ := json.Marshal(plan)
		return parseTurnIntent(string(data), question)
	}
	if got, err := parse(plan, question); err != nil || got.Web != plan.Web || got.Topic != plan.Topic {
		t.Fatalf("valid plan: %+v %v", got, err)
	}
	question.WebAllowed = false
	if got, err := parse(plan, question); err != nil || got.Web != "none" || got.Topic != "" || len(got.Links) != 0 || !got.Attachment {
		t.Fatalf("opt-out plan: %+v %v", got, err)
	}
	question.WebAllowed = true
	for _, test := range []struct {
		name  string
		links []int
		topic string
	}{
		{"unlisted link", []int{2}, "广州 馆藏"},
		{"duplicates", []int{1, 1}, "广州 馆藏"},
		{"overlong topic", []int{1}, strings.Repeat("馆", 129)},
		{"phone number", []int{1}, "广州 馆藏 555-0107"},
		{"link in topic", []int{1}, "广州 https://example.org/a"},
	} {
		t.Run(test.name, func(t *testing.T) {
			plan.Links, plan.Topic = test.links, test.topic
			if _, err := parse(plan, question); err == nil {
				t.Fatal("unexpected acceptance")
			}
		})
	}
	for _, raw := range []string{
		`{"web":"none","attachment":false,"clarify":false,"links":[]}`,
		`{"web":"none","attachment":false,"clarify":false,"links":[],"topic":null}`,
		`{"web":"none","attachment":false,"clarify":false,"links":[],"topic":"","topic":""}`,
		`{"web":"none","attachment":false,"clarify":false,"links":[],"topic":"","url":"https://example.org"}`,
	} {
		if _, err := parseTurnIntent(raw, question); err == nil {
			t.Errorf("accepted invalid JSON contract %s", raw)
		}
	}
}

func TestBroadSearchReadsSources(t *testing.T) {
	const search = `{"web":"search","attachment":false,"clarify":false,"links":[],"topic":"人工智能"}`
	for _, test := range []struct {
		question string
		allow    bool
		want     string
	}{
		{"搜索一下人工智能最新进展", true, "search_then_read_multiple"},
		{"搜索人工智能会议的举办日期", true, "search"},
		{"搜索标题为「人工智能最新进展」的单篇文章", true, "search"},
		{"不要联网，整理人工智能最新进展", false, "none"},
	} {
		result, err := parseTurnIntent(search, intentQuestion{Question: test.question, WebAllowed: test.allow})
		if err != nil || result.Web != test.want {
			t.Errorf("%q: got %s (%v), want %s", test.question, result.Web, err, test.want)
		}
	}
}

func TestHarnessKeepsEvidenceWhenPDFVisionIsProposed(t *testing.T) {
	question := intentQuestion{
		HasAttachments: true,
		WebAllowed:     true,
		Attachments:    []intentAttachment{{ID: 1, Kind: "pdf", Pages: 1}, {ID: 2, Kind: "image"}},
		Links:          []intentLink{{ID: 1, URL: "https://docs.example.org/online-deadline"}},
	}
	raw := `{"web":"read","attachment":true,"clarify":false,"links":[1],"topic":"","vision":[{"file":1,"page":1,"mode":"inspect","ocr":true},{"file":2,"page":0,"mode":"inspect","ocr":true}]}`
	got, err := parseTurnIntent(raw, question)
	if err != nil || got.Web != "read" || !got.Attachment || !slices.Equal(got.Links, []int{1}) ||
		!slices.Equal(got.Vision, []visionRequest{{File: 2, Mode: "inspect", OCR: true}}) {
		t.Fatalf("intent: %+v, %v", got, err)
	}
}

func TestHarnessSnapshotRequiresSavedEvidenceOrExplicitRead(t *testing.T) {
	links := []intentLink{
		{ID: 1, URL: "https://docs.example.org/trial"},
		{ID: 2, URL: "https://docs.example.org/prior", SnapshotID: "saved"},
	}
	for _, tc := range []struct {
		name, question, route, wantWeb string
		allowed, clarify               bool
		linkID, wantLink               int
		wantClarify                    bool
	}{
		{"first read", "再打开刚才那个链接，只告诉我试用期有几天。", "reuse_snapshot", "read", true, false, 1, 1, false},
		{"offline", "不要联网。", "reuse_snapshot", "none", false, false, 1, 0, false},
		{"existing snapshot", "不要联网。", "refresh_snapshot", "reuse_snapshot", false, false, 2, 2, false},
		{"ambiguous", "再打开刚才那个链接。", "reuse_snapshot", "reuse_snapshot", true, true, 1, 0, true},
		{"old version", "打开之前的版本。", "reuse_snapshot", "reuse_snapshot", true, false, 1, 0, true},
		{"declined read", "Don't open it again.", "reuse_snapshot", "reuse_snapshot", true, false, 1, 0, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			plan := turnIntent{Web: tc.route, Clarify: tc.clarify, Links: []int{tc.linkID}}
			raw, err := json.Marshal(plan)
			if err != nil {
				t.Fatal(err)
			}
			question := intentQuestion{Question: tc.question, WebAllowed: tc.allowed, Links: links}
			got, err := parseTurnIntent(string(raw), question)
			var wantLinks []int
			if tc.wantLink != 0 {
				wantLinks = []int{tc.wantLink}
			}
			if err != nil || got.Web != tc.wantWeb || !slices.Equal(got.Links, wantLinks) || got.Clarify != tc.wantClarify {
				t.Fatalf("intent: %+v, %v", got, err)
			}
		})
	}
}

func TestHarnessIntentCanSelectAllRetainedAttachments(t *testing.T) {
	question := intentQuestion{HasAttachments: true, Attachments: make([]intentAttachment, 50)}
	plan := turnIntent{Web: "none", Attachment: true, Links: []int{}, AttachmentIDs: make([]int, len(question.Attachments))}
	for i := range question.Attachments {
		question.Attachments[i] = intentAttachment{ID: i + 1, Kind: "txt"}
		plan.AttachmentIDs[i] = i + 1
	}
	raw, err := json.Marshal(plan)
	if err != nil {
		t.Fatal(err)
	}
	got, err := parseTurnIntent(string(raw), question)
	if err != nil || !slices.Equal(got.AttachmentIDs, plan.AttachmentIDs) {
		t.Fatalf("intent selection = %v, %v", got.AttachmentIDs, err)
	}
	for _, ids := range [][]int{{50, 50}, {51}} {
		plan.AttachmentIDs = ids
		raw, err := json.Marshal(plan)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := parseTurnIntent(string(raw), question); err == nil {
			t.Fatalf("accepted invalid attachment IDs %v", ids)
		}
	}
}

func TestHarnessPreservesExplicitDelegationAndSlideVision(t *testing.T) {
	const raw = `{"web":"none","attachment":true,"clarify":false,"links":[],"topic":"","vision":[{"file":1,"page":2,"mode":"chart","ocr":true}]}`
	question := intentQuestion{
		Question:    "请让一个子 Agent 专门看这份 PPTX 第 2 页的图表。",
		CanDelegate: true, HasAttachments: true,
		Attachments: []intentAttachment{{ID: 1, Kind: "pptx", Pages: 2}},
	}
	got, err := parseTurnIntent(raw, question)
	if err != nil || !got.Delegate || !slices.Equal(got.Vision, []visionRequest{{File: 1, Page: 2, Mode: "chart"}}) {
		t.Fatalf("explicit delegation lost its validated slide: %+v %v", got, err)
	}
	for _, text := range []string{
		"请不要委派子 Agent，自己看第 2 页。",
		"解释「请让一个子 Agent 专门看图」是什么意思。",
	} {
		question.Question = text
		got, err := parseTurnIntent(raw, question)
		if err != nil || got.Delegate {
			t.Errorf("%q should not delegate: %+v %v", text, got, err)
		}
	}
	question.Question = "请让一个子 Agent 看第 3 页。"
	if _, err := parseTurnIntent(strings.Replace(raw, `"page":2`, `"page":3`, 1), question); err == nil {
		t.Fatal("accepted an out-of-range slide")
	}
}

func TestHarnessIntentRejectsUnknownNestedFields(t *testing.T) {
	question := intentQuestion{
		HasAttachments: true, WebAllowed: true,
		Links:         []intentLink{{ID: 1, URL: "https://example.org/report"}},
		Attachments:   []intentAttachment{{ID: 1, Kind: "image"}},
		ExportFormats: []string{"pdf"},
	}
	for _, raw := range []string{
		`{"web":"none","attachment":false,"clarify":false,"links":[],"topic":"","questions":[{"id":"q","prompt":"Why?","required":true,"extra":true}]}`,
		`{"web":"none","attachment":false,"clarify":false,"links":[],"topic":"","export":{"format":"pdf","target":"current","extra":true}}`,
		`{"web":"read","attachment":false,"clarify":false,"links":[1],"topic":"","vision":[{"file":1,"page":0,"mode":"inspect","ocr":false,"extra":true}]}`,
		`{"web":"none","attachment":false,"clarify":false,"links":[],"topic":"","tools":[{"name":"calculator","args":{"expression":"1+1"},"extra":true}]}`,
		`{"web":"none","attachment":false,"clarify":false,"links":[],"topic":"","mcp":[{"name":"mcp_1","args":{},"extra":true}]}`,
	} {
		if _, err := parseTurnIntent(raw, question); err == nil {
			t.Errorf("accepted unknown nested field: %s", raw)
		}
	}
	for _, raw := range []string{
		`{"web":"none","attachment":false,"clarify":false,"links":[],"topic":"","questions":[{"id":"q","prompt":"Why?","required":true}]}`,
		`{"web":"none","attachment":false,"clarify":false,"links":[],"topic":"","export":{"format":"pdf","target":"current"}}`,
		`{"web":"read","attachment":false,"clarify":false,"links":[1],"topic":"","vision":[{"file":1,"page":0,"mode":"inspect","ocr":false}]}`,
		`{"web":"none","attachment":false,"clarify":false,"links":[],"topic":"","tools":[{"name":"calculator","args":{"expression":"1+1"}}]}`,
	} {
		if _, err := parseTurnIntent(raw, question); err != nil {
			t.Errorf("rejected valid nested shape %s: %v", raw, err)
		}
	}
}
