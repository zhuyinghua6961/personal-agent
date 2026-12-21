package backend

import (
	"context"
	"encoding/json"
	"io"
	"personal-agent/backend-go/internal/timeouts"
	"strings"
	"time"
)

func (s *Service) draftScheduledTask(r *request) error {
	body, err := r.body(12<<10, true, taskInvalid, llmTooLarge)
	if err != nil {
		return err
	}
	question, zone := textValue(body["description"]), textValue(body["timeZone"])
	if !allowedFields(body, "description", "timeZone") || !validText(question, 8000) || !validText(zone, 80) || zone == "Local" {
		return taskInvalid
	}
	location, err := time.LoadLocation(zone)
	if err != nil {
		return taskInvalid
	}
	if s.runtime == nil {
		return upstreamError
	}
	ctx, cancel := context.WithTimeout(r.Context(), timeouts.Current().AuxLLM+timeouts.Current().Grace)
	defer cancel()
	version, err := s.models.active(ctx)
	if err != nil {
		return err
	}
	prompt, err := s.activePrompt(ctx)
	if err != nil {
		return err
	}
	models, err := s.runtime.list(ctx, r.id, version)
	if err != nil {
		return err
	}
	candidates := orderedCandidates(models, func(m modelSummary) int { return m.IntentPriority })
	now := time.Now().In(location)
	input := intentQuestion{Question: question, Links: []intentLink{}, Date: now.Format(time.DateOnly), ReferenceTime: now.Format(time.RFC3339), TimeZone: zone}
	for _, model := range candidates[:min(len(candidates), 2)] {
		var result struct{ Text string }
		request := struct {
			contextInput
			intentQuestion
			ScheduleDraft bool `json:"scheduleDraft"`
		}{contextInput{model.ID, version, prompt}, input, true}
		if err := s.runtime.postJSON(ctx, "/internal/v1/llm/intent", r.id, request, &result); err != nil {
			continue
		}
		var draft struct {
			Name          string       `json:"name"`
			Instruction   string       `json:"instruction"`
			Schedule      scheduleSpec `json:"schedule"`
			Clarification string       `json:"clarification"`
		}
		data := strings.TrimSpace(result.Text)
		if rest, ok := strings.CutPrefix(data, "```json"); ok {
			data = strings.TrimSuffix(strings.TrimSpace(rest), "```")
		}
		decoder := json.NewDecoder(strings.NewReader(data))
		decoder.DisallowUnknownFields()
		if decoder.Decode(&draft) != nil || decoder.Decode(new(any)) != io.EOF {
			continue
		}
		var fields map[string]json.RawMessage
		if json.Unmarshal([]byte(data), &fields) != nil {
			continue
		}
		if _, present := fields["clarification"]; present {
			if len(fields) != 1 || !validText(draft.Clarification, 400) {
				continue
			}
			return r.json(200, object{"clarification": draft.Clarification})
		}
		next, err := draft.Schedule.next(now)
		if err == nil && !next.IsZero() && validText(draft.Name, 120) && validText(draft.Instruction, 16<<10) {
			return r.json(200, draft)
		}
	}
	return problem(422, "SCHEDULE_DRAFT_UNAVAILABLE", "暂时无法生成计划，请检查时间描述或手动填写。")
}
