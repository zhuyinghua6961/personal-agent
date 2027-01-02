package backend

import (
	"context"
	"strings"
	"unicode/utf8"

	"github.com/tiktoken-go/tokenizer"
)

const maxModelMessages = 4096
const webTokenizationChunkBytes = 4096

type modelBudget struct {
	ContextWindow             int                    `json:"contextWindow"`
	OutputReserve             int                    `json:"outputReserve"`
	SkillDraftOutputReserve   int                    `json:"skillDraftOutputReserve,omitempty"`
	Tokenizer                 string                 `json:"tokenizer"`
	MinimumInput              int                    `json:"minimumInputTokens"`
	MinimumInputScope         string                 `json:"minimumInputScope"`
	UpstreamModel             string                 `json:"upstreamModel"`
	SystemPrompt              string                 `json:"systemPrompt"`
	SummaryPrompt             string                 `json:"summaryPrompt"`
	Thinking                  *reasoningCapabilities `json:"thinking,omitempty"`
	WebEvidenceThinkingEffort string                 `json:"webEvidenceThinkingEffort,omitempty"`
	codec                     tokenizer.Codec
}

func (c *runtimeClient) budget(ctx context.Context, id string, input chatInput) (modelBudget, error) {
	var budget modelBudget
	payload := struct {
		contextInput
		Preferences *chatPreferences `json:"preferences,omitempty"`
	}{input.contextInput, input.Preferences}
	if err := c.postJSON(ctx, "/internal/v1/llm/context", id, payload, &budget); err != nil {
		return budget, err
	}
	if budget.ContextWindow <= budget.OutputReserve || budget.OutputReserve <= 0 ||
		budget.SkillDraftOutputReserve < 0 || budget.SkillDraftOutputReserve >= budget.ContextWindow ||
		budget.UpstreamModel == "" || budget.SystemPrompt == "" || budget.SummaryPrompt == "" {
		return budget, upstreamError
	}
	if budget.Tokenizer != "utf8" {
		codec, err := tokenizer.Get(tokenizer.Encoding(budget.Tokenizer))
		if err != nil {
			return budget, upstreamError
		}
		budget.codec = codec
	}
	return budget, nil
}

func (b modelBudget) count(text string) int {
	if b.codec != nil {
		if len(text) > webTokenizationChunkBytes && (isWebContextMessage(text) || strings.HasPrefix(text, localBrowserContextPrefix)) {
			return b.countLongWebEvidence(text)
		}
		if count, err := b.codec.Count(text); err == nil {
			return count
		}
	}
	return len(text)
}

// Long runs of uninterrupted page text can take quadratic time to tokenize.
// Bound the work per chunk when estimating tokens. The model gets the original text.
func (b modelBudget) countLongWebEvidence(text string) int {
	total := 0
	for len(text) > webTokenizationChunkBytes {
		end := webTokenizationChunkBytes
		const searchFrom = webTokenizationChunkBytes - 256
		if space := strings.LastIndexByte(text[searchFrom:end], ' '); space >= 0 {
			end = searchFrom + space
		} else {
			for !utf8.RuneStart(text[end]) {
				end--
			}
		}
		count, err := b.codec.Count(text[:end])
		if err != nil {
			count = end
		}
		total += count
		text = text[end:]
	}
	return total + b.count(text)
}

func (b modelBudget) forAnswer(input chatInput) modelBudget {
	if input.createSkill {
		b.OutputReserve = max(b.OutputReserve, b.SkillDraftOutputReserve)
	}
	return b
}

func (b modelBudget) inputLimit() int { return b.ContextWindow - b.OutputReserve }

func (b modelBudget) inputTokens(messages []message) int {
	// Count each message's framing and the reply primer in addition to content.
	tokens := 3 + 4 + b.count(b.SystemPrompt)
	for _, m := range messages {
		tokens += b.messageTokens(m)
	}
	return tokens
}

func (b modelBudget) messageTokens(m message) int { return 4 + b.count(m.Content) }

func (b modelBudget) applyWebEvidenceThinking(input *chatInput) {
	if len(input.Messages) < 2 || b.WebEvidenceThinkingEffort == "" || input.ThinkingEffort != "" ||
		(input.ThinkingMode != "" && input.ThinkingMode != "default") || !b.Thinking.supports("default", b.WebEvidenceThinkingEffort) {
		return
	}
	const minimumWebEvidenceTokens = 1024
	tokens := 0
	for _, m := range input.Messages[:len(input.Messages)-1] {
		if m.Role == "user" && isWebContextMessage(m.Content) {
			tokens += b.messageTokens(m)
			if tokens >= minimumWebEvidenceTokens {
				input.ThinkingEffort = b.WebEvidenceThinkingEffort
				return
			}
		}
	}
}

const estimatedImageTokens = 1024

func (input chatInput) imageTokens() int { return len(input.Images) * estimatedImageTokens }

func (b modelBudget) fits(input chatInput) bool {
	if len(input.Messages)+1 > maxModelMessages || b.inputTokens(input.Messages)+input.imageTokens() > b.inputLimit() {
		return false
	}
	body, _ := marshalJSON(input)
	return len(body) <= internalContextBodyLimit
}

func (b modelBudget) minimumMet(messages []message) bool {
	if b.MinimumInput == 0 || b.MinimumInputScope == "upstream" {
		return true
	}
	count := 0
	if b.MinimumInputScope == "all" {
		count += b.count(b.SystemPrompt)
	}
	for _, m := range messages {
		count += b.count(m.Content)
	}
	return count >= b.MinimumInput
}

func (b modelBudget) summaryOutput() int {
	return min(b.OutputReserve, 1024, max(64, b.inputLimit()/5))
}

type summaryInput struct {
	contextInput
	Content         string `json:"content"`
	MaxOutputTokens int    `json:"maxOutputTokens"`
}

func (b modelBudget) summaryFits(input summaryInput) bool {
	if 11+b.count(b.SummaryPrompt)+b.count(input.Content)+input.MaxOutputTokens > b.ContextWindow {
		return false
	}
	body, _ := marshalJSON(input)
	return len(body) <= internalContextBodyLimit
}

const conversationSummaryPrefix = "Conversation summary (historical background). Apply an earlier constraint only within its recorded scope. Follow the current request for this turn.\n"

func summaryBackground(summary conversationSummary) []message {
	if len(summary.Content) == 0 {
		return nil
	}
	return []message{{"user", conversationSummaryPrefix + string(summary.Content)}}
}

func minimumSummaryInput(b modelBudget, input summaryInput) bool {
	if b.MinimumInputScope != "upstream" && b.MinimumInput > 0 {
		count := b.count(input.Content)
		if b.MinimumInputScope == "all" {
			count += b.count(b.SummaryPrompt)
		}
		return count >= b.MinimumInput
	}
	return true
}
