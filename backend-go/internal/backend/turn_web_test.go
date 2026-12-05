package backend

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	"github.com/tiktoken-go/tokenizer"
)

func TestWebContextPreservesFullSources(t *testing.T) {
	codec, err := tokenizer.Get(tokenizer.Encoding("o200k_base"))
	if err != nil {
		t.Fatal(err)
	}
	budget := modelBudget{ContextWindow: 1_000_000, OutputReserve: 2048, codec: codec}
	question := message{Role: "user", Content: "搜索一下世界模型的最新进展"}
	input := chatInput{Messages: []message{question}}
	var sources []webEvidence
	for index := range 10 {
		kind, content := "search_summary", strings.Repeat("研究团队发布了最新结果。", 15)
		if index < 3 {
			kind, content = "page_body", strings.Repeat("世界模型的发展与应用。\n", 1300)
		}
		if index == 0 {
			content += strings.Repeat("文", 40_000)
		}
		sources = append(sources, webEvidence{
			builtinSource: builtinSource{URL: fmt.Sprintf("https://example%d.com/source", index), Text: content + "结尾"},
			Kind:          kind,
		})
	}

	references := selectWebContext(budget, &input, nil, sources, "")
	if len(references) != len(sources) || len(input.Messages) != 2 || input.Messages[1] != question {
		t.Fatalf("got %d references and %d messages", len(references), len(input.Messages))
	}
	evidence := input.Messages[0]
	if len(evidence.Content) <= 24<<10 || budget.messageTokens(evidence) <= 8000 || !budget.fits(input) {
		t.Fatal("expected evidence larger than both old web caps to fit the model")
	}
	submitted := readTestWebEvidence(t, evidence)
	if len(submitted) != len(sources) {
		t.Fatalf("submitted %d sources, want %d", len(submitted), len(sources))
	}
	for index, source := range submitted {
		if source != sources[index] || references[index].source.Clipped {
			t.Fatalf("source %d changed or was marked clipped", index)
		}
	}
}

func TestWebContextSkipsOversizedSourcesWhole(t *testing.T) {
	budget := modelBudget{ContextWindow: 2048, OutputReserve: 128}
	question := message{Role: "user", Content: "Read these sources."}
	input := chatInput{Messages: []message{question}}
	background := []message{{Role: "user", Content: strings.Repeat("Historical context. ", 45)}}
	longPage := webEvidence{builtinSource: builtinSource{URL: "https://example.com/long", Text: strings.Repeat("文", 400)}, Kind: "page_body"}
	shortPage := webEvidence{builtinSource: builtinSource{URL: "https://example.org/short", Text: "Complete short page."}, Kind: "page_body"}
	longSummary := webEvidence{builtinSource: builtinSource{URL: "https://example.net/long", Text: longPage.Text}, Kind: "search_summary"}

	withoutBackground := input
	if references := selectWebContext(budget, &withoutBackground, nil, []webEvidence{longPage}, ""); len(references) != 1 {
		t.Fatal("the long page should fit without the existing conversation summary")
	}
	references := selectWebContext(budget, &input, background, []webEvidence{longPage, shortPage, longSummary}, "")
	if len(references) != 1 || references[0].source.URL != shortPage.URL || references[0].source.Clipped {
		t.Fatalf("unexpected references: %v", references)
	}
	withBackground := input
	withBackground.Messages = append(background, input.Messages...)
	if len(input.Messages) != 2 || input.Messages[1] != question || !budget.fits(withBackground) {
		t.Fatal("the accepted web message should fit alongside the question and existing summary")
	}
	submitted := readTestWebEvidence(t, input.Messages[0])
	if len(submitted) != 1 || submitted[0] != shortPage {
		t.Fatal("expected only the complete short page in the model input")
	}
}

func readTestWebEvidence(t *testing.T, evidence message) []webEvidence {
	t.Helper()
	payload, ok := strings.CutPrefix(evidence.Content, webContextPrefix)
	if !ok {
		t.Fatal("missing web evidence prefix")
	}
	var sources []webEvidence
	if err := json.Unmarshal([]byte(payload), &sources); err != nil {
		t.Fatal(err)
	}
	return sources
}

func TestWebOverviewSpansSectionsWithinBudget(t *testing.T) {
	var chapters []string
	for i := 1; i <= 6; i++ {
		chapters = append(chapters, fmt.Sprintf("## Chapter %d\n\nKey finding %d.\n\n", i, i)+strings.Repeat("The remainder contains a long description. ", 60))
	}
	body := strings.Join(chapters, "\n\n")
	question := message{Role: "user", Content: "Summarize the whole page."}
	source := webEvidence{builtinSource: builtinSource{URL: "https://example.com/long", Text: body}, Kind: "page_body"}
	input := chatInput{Messages: []message{question}}
	budget := modelBudget{ContextWindow: 1500, OutputReserve: 128}
	chosen := selectWebContext(budget, &input, nil, []webEvidence{source}, "")
	if len(chosen) != 1 || !budget.fits(input) {
		t.Fatal("expected a selection that fits")
	}
	evidence := readTestWebEvidence(t, input.Messages[0])[0]
	if !evidence.Excerpted || evidence.Clipped || len(evidence.Text) >= len(body) {
		t.Fatal("expected selected passages from the full saved version")
	}
	for i := 1; i <= 6; i++ {
		if !strings.Contains(evidence.Text, fmt.Sprintf("Key finding %d.", i)) {
			t.Errorf("missing chapter %d", i)
		}
	}
}
