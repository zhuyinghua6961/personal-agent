package backend

import (
	"encoding/json"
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
