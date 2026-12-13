package backend

import (
	"context"
	"personal-agent/backend-go/internal/timeouts"
	"slices"
	"sync"
)

type reasoningCapabilities struct {
	Efforts []string `json:"efforts"`
	Modes   []string `json:"modes,omitempty"`
	Summary bool     `json:"summary,omitempty"`
}

func validThinkingEffort(effort string) bool {
	return oneOf(effort, "none", "minimal", "low", "medium", "high", "xhigh", "max")
}

func (c *reasoningCapabilities) supports(mode, effort string) bool {
	if (mode == "" || mode == "default") && effort == "" {
		return true
	}
	if c == nil || (effort != "" && (mode == "disabled" || (mode == "enabled" && effort == "none") || !slices.Contains(c.Efforts, effort))) {
		return false
	}
	if mode == "" || mode == "default" || slices.Contains(c.Modes, mode) {
		return true
	}
	// Older OpenAI turns used enabled/disabled instead of selecting an effort.
	return len(c.Modes) == 0 && ((mode == "disabled" && slices.Contains(c.Efforts, "none")) ||
		(mode == "enabled" && slices.ContainsFunc(c.Efforts, func(level string) bool { return level != "none" })))
}

func (m *modelConfig) identifyReasoning(ctx context.Context, providers, previous []provider) {
	ctx, cancel := context.WithTimeout(ctx, timeouts.Current().Control)
	defer cancel()
	var pending sync.WaitGroup
	for i := range providers {
		p := &providers[i]
		oldIndex := slices.IndexFunc(previous, func(old provider) bool {
			return old.ID == p.ID && old.BaseURL == p.BaseURL && old.Protocol == p.Protocol && old.WebTools == p.WebTools
		})
		refresh := false
		if oldIndex >= 0 {
			old := previous[oldIndex]
			refresh = old.CredentialRef != p.CredentialRef || (!old.enabled() && p.enabled())
			byUpstream := make(map[string]*reasoningCapabilities, len(old.Models))
			for _, model := range old.Models {
				byUpstream[model.UpstreamModel] = model.Reasoning
			}
			for j := range p.Models {
				p.Models[j].Reasoning = byUpstream[p.Models[j].UpstreamModel]
			}
		}
		if len(p.Models) == 0 || (!refresh && !slices.ContainsFunc(p.Models, func(model providerModel) bool {
			return model.Reasoning == nil
		})) {
			continue
		}
		pending.Add(1)
		go func() {
			defer pending.Done()
			m.readReasoning(ctx, p)
		}()
	}
	pending.Wait()
}

func (m *modelConfig) readReasoning(ctx context.Context, p *provider) {
	models := make([]object, 0, len(p.Models))
	for _, model := range p.Models {
		item := object{"id": model.ID, "upstreamModel": model.UpstreamModel}
		if model.Reasoning != nil {
			item["reasoning"] = model.Reasoning
		}
		models = append(models, item)
	}
	input := object{"id": p.ID, "baseUrl": p.BaseURL, "protocol": p.Protocol, "models": models}
	if p.WebTools != "" {
		input["webTools"] = p.WebTools
	}
	if p.Enabled != nil {
		input["enabled"] = *p.Enabled
	}
	if p.CredentialRef != "" {
		input["credentialRef"] = p.CredentialRef
	}
	var detected map[string]*reasoningCapabilities
	if m.runtime.postJSON(ctx, "/internal/v1/model-config/capabilities", "", input, &detected) != nil {
		return
	}
	for i := range p.Models {
		if capabilities := detected[p.Models[i].ID]; capabilities != nil {
			p.Models[i].Reasoning = capabilities
		}
	}
}
