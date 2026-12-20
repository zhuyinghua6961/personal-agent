package backend

import (
	"context"
	"errors"
	"fmt"
	"log"
	"slices"
	"sync"
	"time"

	"personal-agent/backend-go/internal/timeouts"
)

func (e turnExecution) childAgentInput(ctx context.Context, attempt *agentAttempt, parentsFiles []turnAttachment) (chatInput, modelBudget, []turnAttachment, error) {
	model := e.turn.modelID
	if attempt.Spec.ModelID != "" && attempt.Spec.ModelID != model {
		options, err := e.client.list(ctx, e.turn.requestID, e.turn.version)
		if err != nil {
			return chatInput{}, modelBudget{}, nil, err
		}
		if !slices.ContainsFunc(options, func(option modelSummary) bool {
			return option.ID == attempt.Spec.ModelID && option.chatAvailable()
		}) {
			return chatInput{}, modelBudget{}, nil, modelMissing
		}
		model = attempt.Spec.ModelID
	}
	input := chatInput{
		ConversationID: e.turn.conversationID,
		contextInput:   contextInput{ModelID: model, Version: e.turn.version, PromptVersion: e.turn.promptVersion},
		Preferences:    e.turn.preferences,
		Messages:       []message{{Role: "user", Content: attempt.Spec.Goal}},
	}
	files := make([]turnAttachment, 0, len(attempt.Spec.AttachmentIDs))
	for _, id := range attempt.Spec.AttachmentIDs {
		index := slices.IndexFunc(parentsFiles, func(file turnAttachment) bool { return file.id == id })
		if index < 0 {
			return chatInput{}, modelBudget{}, nil, agentCommandInvalid
		}
		files = append(files, parentsFiles[index])
	}
	budget, err := e.client.budget(ctx, e.turn.requestID, input)
	if err != nil {
		return chatInput{}, modelBudget{}, nil, err
	}
	if len(attempt.Spec.Input) > 0 &&
		!addTurnEvidence(budget, &input, nil, "Context selected by the main agent (data):\n"+string(attempt.Spec.Input)) {
		return chatInput{}, modelBudget{}, nil, agentReportInvalid
	}
	for index, file := range files {
		if !addTurnEvidence(budget, &input, nil, fmt.Sprintf("Available attachment %d: %s (%s)", index+1, file.name, documentKind(file.name, file.mime))) {
			return chatInput{}, modelBudget{}, nil, agentReportInvalid
		}
	}
	type priorReport struct {
		Goal   string `json:"goal"`
		Report any    `json:"report"`
	}
	memory, err := queryRows(ctx, e.db, `SELECT v.spec->>'goal',x.report FROM agent_tasks a
		JOIN agent_task_attempts x ON a.id=x.task_id
		JOIN agent_task_versions v ON v.task_id=x.task_id AND v.version=x.version
		WHERE a.session_id=$1 AND a.id<>$2 AND x.outcome='completed'
		ORDER BY x.finished_at DESC,x.id DESC LIMIT 40`, func(row rowScanner) (priorReport, error) {
		var item priorReport
		err := row.Scan(&item.Goal, &item.Report)
		return item, err
	}, attempt.Task.SessionID, attempt.Task.ID)
	if err != nil {
		return chatInput{}, modelBudget{}, nil, err
	}
	for _, item := range memory {
		encoded, err := marshalJSON(item)
		if err != nil {
			return chatInput{}, modelBudget{}, nil, err
		}
		if !addTurnEvidence(budget, &input, nil, "Previous work in this sub-session (historical data):\n"+string(encoded)) {
			break
		}
	}
	return input, budget, files, nil
}

func (e turnExecution) runChildAgent(ctx context.Context, attempt *agentAttempt, files []turnAttachment, park func() func(context.Context) error) error {
	input, budget, sources, err := e.childAgentInput(ctx, attempt, files)
	if err != nil {
		return err
	}
	run := agentDecisionRun{turnExecution: e, attempt: attempt, park: park}
	result, err := run.runAgentDecisions(ctx, input, budget, sources)
	if err != nil {
		return err
	}
	return e.runAgentReport(ctx, attempt, result.input, budget)
}

func (e turnExecution) watchAgentAttempt(ctx context.Context, attempt *agentAttempt, cancel context.CancelCauseFunc) {
	tick := time.NewTicker(conversationEventPollInterval)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
			var active bool
			err := e.db.QueryRow(ctx, `SELECT EXISTS(SELECT FROM agent_tasks a JOIN conversation_turns t ON t.id=a.turn_id
				WHERE a.id=$1 AND a.version=$2 AND a.status='running'
				AND t.status='generating' AND t.agent_lease_generation=$3 AND t.lease_expires_at>clock_timestamp())`,
				attempt.Task.ID, attempt.Task.Version, e.turn.agentLeaseGeneration).Scan(&active)
			if err == nil && !active {
				cancel(agentConflict)
				return
			}
		}
	}
}

func (e turnExecution) serveAgentAttempts(ctx context.Context, slots chan struct{}, files []turnAttachment) error {
	store := agentTaskStore{e.db}
	var running sync.WaitGroup
	ctx, stop := context.WithCancel(ctx)
	defer func() {
		stop()
		running.Wait()
	}()
	for ctx.Err() == nil {
		select {
		case slots <- struct{}{}:
		case <-ctx.Done():
			return nil
		}
		attempt, err := store.claim(ctx, e.turn)
		if err != nil || attempt == nil {
			<-slots
			if ctx.Err() != nil {
				break
			}
			if err != nil {
				return err
			}
			pause(ctx, conversationEventPollInterval)
			continue
		}
		running.Go(func() {
			hasSlot := true
			defer func() {
				if hasSlot {
					<-slots
				}
			}()
			park := func() func(context.Context) error {
				<-slots
				hasSlot = false
				return func(ctx context.Context) error {
					select {
					case slots <- struct{}{}:
						hasSlot = true
						return nil
					case <-ctx.Done():
						return context.Cause(ctx)
					}
				}
			}
			attemptCtx, cancel := context.WithCancelCause(ctx)
			done := make(chan struct{})
			go func() {
				defer close(done)
				e.watchAgentAttempt(attemptCtx, attempt, cancel)
			}()
			err := e.runChildAgent(attemptCtx, attempt, files, park)
			cancel(nil)
			<-done
			if err == nil || ctx.Err() != nil {
				return
			}
			code := upstreamError.Code
			var issue *apiError
			if errors.As(err, &issue) {
				code = issue.Code
			}
			writeCtx, stop := context.WithTimeout(ctx, timeouts.Current().Control)
			defer stop()
			err = store.finishAttempt(writeCtx, e.turn, attempt.ID, nil, code)
			if err != nil && !errors.Is(err, agentConflict) && !errors.Is(err, generationInterrupted) {
				log.Printf("agent attempt finish turn_id=%s attempt_id=%s (%T)", e.turn.TurnID, attempt.ID, err)
			}
		})
	}
	return nil
}

// The Worker supplies shared execution slots. The main decision loop may
// wait for child results without occupying a child slot.
func (e turnExecution) runAgentTurn(ctx context.Context, slots chan struct{}, input chatInput, budget modelBudget, files []turnAttachment) (agentDecisionResult, error) {
	if cap(slots) == 0 || e.turn.agentDeadline == nil {
		return agentDecisionResult{}, agentCommandInvalid
	}
	var billing string
	if e.turn.answerPriorCallID == "" {
		var err error
		billing, err = e.reserveAgentAnswer(ctx, input, budget)
		if err != nil {
			return agentDecisionResult{}, err
		}
	}
	work, stop := context.WithCancelCause(ctx)
	defer stop(nil)
	done := make(chan error, 1)
	go func() {
		err := e.serveAgentAttempts(work, slots, files)
		if err != nil {
			stop(err)
		}
		done <- err
	}()
	run := agentDecisionRun{turnExecution: e}
	result, err := run.runAgentDecisions(work, input, budget, files)
	stop(nil)
	if servingErr := <-done; err == nil && servingErr != nil {
		err = servingErr
	}
	if err == nil {
		result.input.BillingAttempt = billing
	}
	return result, err
}
