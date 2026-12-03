package backend

import (
	"encoding/json"
	"slices"
)

type thinkingConfig struct {
	Protocol      string   `json:"protocol"`
	Modes         []string `json:"modes"`
	DefaultMode   string   `json:"defaultMode,omitempty"`
	Efforts       []string `json:"efforts,omitempty"`
	DefaultEffort string   `json:"defaultEffort,omitempty"`
	Summary       *bool    `json:"summary,omitempty"`
}

func parseThinking(value any) (*thinkingConfig, bool) {
	body, ok := value.(map[string]any)
	if !ok || !allowedFields(body, "protocol", "modes", "defaultMode", "efforts", "defaultEffort", "summary") {
		return nil, false
	}
	data, err := json.Marshal(body)
	var c thinkingConfig
	if err != nil || json.Unmarshal(data, &c) != nil || !oneOf(c.Protocol, "deepseek", "qwen", "openai") ||
		(c.Summary != nil && c.Protocol != "openai") || len(c.Modes) == 0 || len(c.Modes) > 2 || len(c.Efforts) > 6 {
		return nil, false
	}
	for _, mode := range c.Modes {
		if !oneOf(mode, "enabled", "disabled") {
			return nil, false
		}
	}
	for _, effort := range c.Efforts {
		if !oneOf(effort, "minimal", "low", "medium", "high", "xhigh", "max") ||
			c.Protocol == "qwen" || (c.Protocol == "deepseek" && !oneOf(effort, "high", "max")) ||
			(c.Protocol == "openai" && effort == "max") {
			return nil, false
		}
	}
	if (c.DefaultMode != "" && c.DefaultMode != "default" && !slices.Contains(c.Modes, c.DefaultMode)) ||
		(c.DefaultEffort != "" && !slices.Contains(c.Efforts, c.DefaultEffort)) {
		return nil, false
	}
	return &c, true
}

func (c *thinkingConfig) supports(mode, effort string, deepSeekWeb bool) bool {
	if mode == "default" && effort == "" {
		return true
	}
	return c != nil && (!deepSeekWeb || c.Protocol == "deepseek") &&
		(mode == "default" || slices.Contains(c.Modes, mode)) &&
		(effort == "" || (mode != "disabled" && slices.Contains(c.Efforts, effort)))
}
