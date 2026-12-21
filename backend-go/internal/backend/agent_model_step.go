package backend

import (
	"context"
	"strings"
)

type agentModelStep struct {
	Kind            string `json:"kind"`
	Instructions    string `json:"instructions"`
	MaxOutputTokens int    `json:"maxOutputTokens"`
	ReportEnvelope  bool   `json:"reportEnvelope,omitempty"`
}

type agentModelResult struct {
	Text  string
	Usage object
}

var agentModelOutputInvalid = problem(502, "AGENT_MODEL_OUTPUT_INVALID", "模型未返回完整的子任务结果。")

// Shape errors still enter the existing Agent correction/recovery path. A
// rejected format parameter is a provider failure, not bad model output.
func agentStepOutputError(err error) error {
	switch err {
	case modelOutputInvalid, modelOutputIncomplete:
		return agentModelOutputInvalid
	default:
		return err
	}
}

// Use the same stream, usage reporting and billing-attempt handling as a normal
// model call. Only a completed stream becomes input to the command parser.
func (c *runtimeClient) runAgentModelStep(ctx context.Context, id string, input chatInput, progress func(string) error) (agentModelResult, error) {
	var result agentModelResult
	if input.AgentStep == nil {
		return result, llmInvalid
	}
	body, err := c.stream(ctx, id, input)
	if err != nil {
		return result, agentStepOutputError(err)
	}
	defer body.Close()
	var text strings.Builder
	err = readTurnStream(body, func(delta string) error {
		if text.Len()+len(delta) > 128<<10 {
			return agentModelOutputInvalid
		}
		_, _ = text.WriteString(delta)
		return nil
	}, nil, func(frame object) error {
		if summary := trim(textValue(frame["summary"])); summary != "" && progress != nil {
			return progress(summary)
		}
		return nil
	}, func(frame object) error {
		if frame["truncated"] == true || trim(text.String()) == "" {
			return agentModelOutputInvalid
		}
		result.Text = trim(text.String())
		result.Usage, _ = frame["usage"].(map[string]any)
		return nil
	})
	return result, agentStepOutputError(err)
}
