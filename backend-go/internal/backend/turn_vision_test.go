package backend

import (
	"testing"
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
