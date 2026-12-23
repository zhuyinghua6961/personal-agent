package backend

import (
	"context"
	"errors"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5/pgxpool"

	"personal-agent/backend-go/internal/mailclient"
	"personal-agent/backend-go/internal/timeouts"
)

type turnExecution struct {
	db           *pgxpool.Pool
	client       *runtimeClient
	turn         *turn
	storage      *objectStorage
	connectMCP   func(context.Context, string, string) (*mcpSession, error)
	mailCreds    *credentialStore
	mailDialOpts mailclient.DialOptions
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
		attempt := ctx
		cancel := func() {}
		if index+1 < len(candidates) {
			attempt, cancel = timeouts.Reserve(ctx, timeouts.Current().AuxLLM)
		}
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
		writeCtx, stop := context.WithTimeout(context.WithoutCancel(ctx), timeouts.Current().Control)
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
