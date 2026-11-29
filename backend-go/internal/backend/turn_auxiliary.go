package backend

import (
	"context"
	"errors"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

type turnExecution struct {
	db     *pgxpool.Pool
	client *runtimeClient
	turn   *turn
}

func orderedCandidates(models []modelSummary, priority func(modelSummary) int) []modelSummary {
	candidates := make([]modelSummary, 0)
	for _, model := range models {
		if priority(model) > 0 {
			candidates = append(candidates, model)
		}
	}
	slices.SortFunc(candidates, func(a, b modelSummary) int {
		if p := priority(a) - priority(b); p != 0 {
			return p
		}
		return strings.Compare(a.ID, b.ID)
	})
	return candidates
}

func (e turnExecution) auxiliary(ctx context.Context, kind, key, summary string, candidates []modelSummary,
	run func(context.Context, contextInput) (string, error), store func(context.Context, string) error) (string, error) {
	for index, model := range candidates {
		if ctx.Err() != nil {
			break
		}
		step := executionStep{key: key + ":" + model.ID, kind: kind, provider: model.ProviderID, model: model.ID}
		if index > 0 {
			fallback := executionStep{key: step.key + ":fallback", kind: "fallback", provider: model.ProviderID, model: model.ID}
			if err := recordStep(ctx, e.db, e.turn, fallback, "completed", summary, ""); err != nil {
				return "", err
			}
		}
		if err := recordStep(ctx, e.db, e.turn, step, "running", summary, ""); err != nil {
			return "", err
		}
		attempt, cancel := context.WithTimeout(ctx, 10*time.Second)
		value, err := run(attempt, contextInput{model.ID, e.turn.version, e.turn.promptVersion})
		attemptErr := attempt.Err()
		cancel()
		status, code, result := "completed", "", summary
		if err != nil {
			var api *apiError
			switch {
			case errors.Is(attemptErr, context.DeadlineExceeded) || errors.Is(err, upstreamTimeout):
				code = "UPSTREAM_TIMEOUT"
			case errors.As(err, &api):
				code = api.Code
			default:
				code = "UPSTREAM_ERROR"
			}
			status = "failed"
		} else if kind == "intent" {
			result = value
		}
		writeCtx, stop := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		if err == nil && store != nil {
			if storeErr := store(writeCtx, value); storeErr != nil {
				stop()
				return "", storeErr
			}
		}
		writeErr := recordStep(writeCtx, e.db, e.turn, step, status, result, code)
		stop()
		if writeErr != nil {
			return "", writeErr
		}
		if err == nil {
			return value, nil
		}
	}
	return "", nil
}

func (e turnExecution) recognizeIntent(ctx context.Context, question string, attachments bool, models []modelSummary) (string, error) {
	candidates := orderedCandidates(models, func(m modelSummary) int { return m.IntentPriority })
	runes := []rune(question)
	question = string(runes[:min(len(runes), 8000)])
	return e.auxiliary(ctx, "intent", "intent", "", candidates, func(attempt context.Context, input contextInput) (string, error) {
		var result struct{ Intent string }
		if err := e.client.postJSON(attempt, "/internal/v1/llm/intent", e.turn.requestID, struct {
			contextInput
			Question       string `json:"question"`
			HasAttachments bool   `json:"hasAttachments"`
		}{input, question, attachments}, &result); err != nil {
			return "", err
		}
		if !oneOf(result.Intent, "chat", "attachment", "search", "read") {
			return "", upstreamError
		}
		return result.Intent, nil
	}, nil)
}
