package backend

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"personal-agent/backend-go/internal/timeouts"
)

func TestParseModelsPreservesVisionCapabilityFlag(t *testing.T) {
	models, err := parseProviderModels([]any{
		map[string]any{
			"id":            "gpt-4o",
			"name":          "GPT-4o",
			"upstreamModel": "gpt-4o",
			"enabled":       true,
			"chatEnabled":   true,
			"vision":        true,
		},
		map[string]any{
			"id":            "text-only",
			"name":          "Text Only",
			"upstreamModel": "text-only",
			"enabled":       true,
			"chatEnabled":   true,
		},
	})
	if err != nil {
		t.Fatalf("parseModels failed: %v", err)
	}
	if len(models) != 2 {
		t.Fatalf("expected 2 models, got %d", len(models))
	}
	if models[0].Vision == nil || !*models[0].Vision {
		t.Fatalf("expected vision=true on first model, got %+v", models[0].Vision)
	}
	if models[1].Vision != nil {
		t.Fatalf("expected nil vision on second model, got %+v", models[1].Vision)
	}
}

func TestModelSupportsDirectVision(t *testing.T) {
	if !modelSupportsDirectVision(modelSummary{ID: "p/m1", Vision: true}) {
		t.Fatal("expected model with Vision=true to support direct vision")
	}
	if !modelSupportsDirectVision(modelSummary{ID: "p/m2", VisionPriority: 1}) {
		t.Fatal("expected model with VisionPriority>0 to support direct vision")
	}
	if modelSupportsDirectVision(modelSummary{ID: "p/m3"}) {
		t.Fatal("expected plain text model not to support direct vision")
	}
}

func TestModelBudgetFitsAccountsForStreamImages(t *testing.T) {
	budget := modelBudget{
		ContextWindow: 4096,
		OutputReserve: 1024,
		Tokenizer:     "utf8",
	}
	// inputLimit = 3072. Two images reserve 2048 tokens -> fits; four images reserve 4096 -> exceeds.
	base := chatInput{Messages: []message{{Role: "user", Content: "看看图"}}}
	base.Images = []streamImage{
		{Image: "AQID", MediaType: "image/png"},
		{Image: "AQID", MediaType: "image/png"},
	}
	if !budget.fits(base) {
		t.Fatal("expected 2 images to fit within 3072 input limit")
	}
	base.Images = append(base.Images,
		streamImage{Image: "AQID", MediaType: "image/png"},
		streamImage{Image: "AQID", MediaType: "image/png"},
	)
	if budget.fits(base) {
		t.Fatal("expected 4 images (4096 estimated tokens) to exceed 3072 input limit")
	}
}

func TestImageIdentificationUsesConfiguredVision(t *testing.T) {
	for _, test := range []struct {
		name  string
		model modelSummary
		want  int
	}{
		{"dedicated vision", modelSummary{ID: evalIntentModel, VisionPriority: 1}, 1},
		{"active vision", modelSummary{ID: evalModel, Vision: true}, 1},
		{"text only uses OCR fallback", modelSummary{ID: evalModel}, 0},
	} {
		t.Run(test.name, func(t *testing.T) {
			model := test.model
			model.Name, model.ProviderID, model.ProviderName = "Fixture", "eval", "Fixture provider"
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				_ = json.NewEncoder(w).Encode(object{"models": []modelSummary{model}})
			}))
			defer server.Close()
			client := &runtimeClient{base: server.URL, timeout: timeouts.Current().LLM, client: *server.Client()}
			harness := turnHarness{turnExecution: turnExecution{client: client, turn: &turn{modelID: evalModel}}}
			request := documentRequestFor("请问这是什么？")
			got := harness.resolveVisionRequests(t.Context(), []turnAttachment{{mime: "image/png"}}, nil, request.identify)
			if len(got) != test.want || (len(got) > 0 && got[0] != (visionRequest{File: 1, Mode: "inspect"})) {
				t.Fatalf("identification vision requests=%+v", got)
			}
		})
	}
}

func TestSelectRecentReservesOriginalImageTokens(t *testing.T) {
	budget := modelBudget{ContextWindow: 4096, OutputReserve: 1024, Tokenizer: "utf8"}
	input := chatInput{Images: []streamImage{{Image: "AQID", MediaType: "image/png"}}}
	current := []message{{"user", "What is in the image?"}}
	recent := []historyTurn{
		{messages: []message{{"user", strings.Repeat("x", 1300)}}},
		{messages: []message{{"user", strings.Repeat("y", 1300)}}},
	}
	messages, start, _ := selectRecent(budget, input, conversationSummary{}, recent, current, budget.inputLimit())
	input.Messages = messages
	if start != 1 || !budget.fits(input) {
		t.Fatalf("kept history from %d with %d text tokens and 1 image", start, budget.inputTokens(messages))
	}
}

func TestCurrentImageBindingKeepsExplicitHistoricalReferences(t *testing.T) {
	evidence := sessionEvidence{current: 1, files: []turnAttachment{
		{name: "current.png", mime: "image/png"},
		{name: "old.png", mime: "image/png"},
	}}
	for _, question := range []string{"这张图和之前的图有什么区别？", "看一下这张图里的标记在 old.png 上是什么样？"} {
		intent := turnIntent{Attachment: true, AttachmentIDs: []int{2}, Vision: []visionRequest{{File: 2, Mode: "inspect"}}}
		evidence.bindCurrentImage(question, &intent)
		if intent.Vision[0].File != 2 {
			t.Fatalf("historical selection changed for %q", question)
		}
	}
}
