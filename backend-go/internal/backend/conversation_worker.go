package backend

import (
	"bufio"
	"bytes"
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"personal-agent/backend-go/internal/messaging"
	"personal-agent/backend-go/internal/prompts"

	"personal-agent/backend-go/internal/timeouts"
)

const conversationWorkerConcurrencyKey = "CONVERSATION_WORKER_CONCURRENCY"

//go:embed conversation-worker.defaults.env
var conversationWorkerDefaults string

var turnCancelled = problem(409, "TURN_CANCELLED", "本轮已取消。")

type turnRequestKey struct{}

var turnTimeout = problem(504, "TURN_TIMEOUT", "本轮处理超时，请重试。")

var generationInterrupted = problem(500, "GENERATION_INTERRUPTED", "Generation was interrupted")

func nextTurn(ctx context.Context, tx pgx.Tx, expired bool) (*turn, error) {
	filter := "WHERE t.dispatch_kind='interactive' AND t.status='queued' ORDER BY t.queued_at,t.id"
	if expired {
		filter = "WHERE t.dispatch_kind='interactive' AND t.status='generating' AND t.lease_expires_at<=clock_timestamp() ORDER BY t.lease_expires_at,t.id"
	}
	return selectTurn(ctx, tx, filter+" LIMIT 1 FOR UPDATE OF t SKIP LOCKED")
}

func selectTurn(ctx context.Context, tx pgx.Tx, filter string, args ...any) (*turn, error) {
	var t turn
	var promptVersion *string
	err := tx.QueryRow(ctx, `SELECT t.id,t.user_message_id,t.assistant_message_id,t.conversation_id,c.account_id,
		t.model_id,t.config_version_id,t.request_id,t.prompt_version,t.queued_at,t.thinking_mode,t.thinking_effort,t.retry_of,t.profile_preferences,(cardinality(t.attachment_ids)>0 OR t.clarification_reply IS NOT NULL),t.time_zone,t.dispatch_kind,COALESCE(NULLIF(t.requested_skill_id,''),t.named_skill_id,''),t.requested_export,t.export_plan,t.clarification_reply,t.transform_confirm,t.mcp_selection,t.mcp_snapshot,t.agent_deadline_at,t.agent_lease_generation,t.local_workspace FROM conversation_turns t JOIN conversations c ON c.id=t.conversation_id
		`+filter, args...).
		Scan(&t.TurnID, &t.UserID, &t.AssistantID, &t.conversationID, &t.accountID, &t.modelID, &t.version, &t.requestID, &promptVersion, &t.queuedAt, &t.thinkingMode, &t.thinkingEffort, &t.retryOf, &t.preferences, &t.hasAttachments, &t.timeZone, &t.dispatchKind, &t.requestedSkill, &t.requestedExport, &t.exportPlan, &t.clarificationReply, &t.transformConfirm, &t.mcpSelection, &t.mcpSnapshot, &t.agentDeadline, &t.agentLeaseGeneration, &t.localWorkspace)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if promptVersion != nil {
		t.promptVersion = *promptVersion
	}
	return &t, err
}

func claimTurn(ctx context.Context, db *pgxpool.Pool, lease time.Duration) (claimed struct {
	turn      *turn
	recovered bool
}, err error) {
	return transaction(ctx, db, pgx.TxOptions{}, func(tx pgx.Tx) (struct {
		turn      *turn
		recovered bool
	}, error) {
		t, err := nextTurn(ctx, tx, true)
		if err != nil {
			return claimed, err
		}
		if t != nil {
			claimed.recovered = true
			_, err := recoverExpiredTurn(ctx, tx, t)
			return claimed, err
		}
		t, err = nextTurn(ctx, tx, false)
		if err != nil || t == nil {
			return claimed, err
		}
		if err := startTurn(ctx, tx, t, lease); err != nil {
			return claimed, err
		}
		claimed.turn = t
		return claimed, nil
	})
}

func turnLease() time.Duration {
	// Recovery must wait for execution and its terminal write.
	settings := timeouts.Current()
	return settings.Turn + 2*settings.Control
}

func startTurn(ctx context.Context, tx pgx.Tx, t *turn, lease time.Duration) error {
	if t.promptVersion == "" {
		version, err := prompts.DefaultVersion()
		if err != nil {
			return err
		}
		t.promptVersion = version
	}
	if t.agentDeadline != nil {
		lease = agentLeaseWindow()
	}
	err := tx.QueryRow(ctx, `UPDATE conversation_turns SET status='generating',
		lease_expires_at=clock_timestamp()+($2::double precision*interval '1 millisecond'),prompt_version=$3,
		agent_lease_generation=CASE WHEN agent_deadline_at IS NULL THEN 0 ELSE agent_lease_generation+1 END
		WHERE id=$1 RETURNING agent_lease_generation`,
		t.TurnID, float64(lease.Milliseconds()), t.promptVersion).Scan(&t.agentLeaseGeneration)
	if err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `UPDATE billing_requests b SET
		delivery_deadline=COALESCE(t.agent_deadline_at+($2::double precision*interval '1 millisecond'),t.lease_expires_at),
		next_check=COALESCE(t.agent_deadline_at+($2::double precision*interval '1 millisecond'),t.lease_expires_at)
		FROM conversation_turns t WHERE b.turn_id=t.id AND t.id=$1 AND b.delivery_deadline IS NULL`,
		t.TurnID, float64((2 * timeouts.Current().Control).Milliseconds())); err != nil {
		return err
	}
	if err := writeStep(ctx, tx, t, executionStep{key: "queue", kind: "queue"}, "completed", "", ""); err != nil {
		return err
	}
	if t.retryOf != nil {
		if err := writeStep(ctx, tx, t, executionStep{key: "retry", kind: "retry"}, "completed", *t.retryOf, ""); err != nil {
			return err
		}
	}
	return appendEvent(ctx, tx, t.accountID, "turn.started", t.event())
}

func lockGenerating(ctx context.Context, tx pgx.Tx, t *turn) (bool, error) {
	var one int
	err := tx.QueryRow(ctx, `WITH locked AS MATERIALIZED (
		SELECT lease_expires_at FROM conversation_turns WHERE id=$1 AND status='generating'
			AND agent_lease_generation=$2 AND (NULLIF($3,'') IS NULL OR agent_answer_call_id::text=$3) FOR UPDATE
	) SELECT 1 FROM locked WHERE $2=0 OR lease_expires_at>clock_timestamp()`,
		t.TurnID, t.agentLeaseGeneration, t.answerCallID).Scan(&one)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	return err == nil, err
}

func appendDelta(ctx context.Context, db *pgxpool.Pool, t *turn, delta string, first bool) (bool, error) {
	return transaction(ctx, db, pgx.TxOptions{}, func(tx pgx.Tx) (bool, error) {
		if err := checkSkillRevision(ctx, tx, t); errors.Is(err, contextEvidenceChanged) {
			ok, lockErr := lockGenerating(ctx, tx, t)
			if lockErr != nil || !ok {
				return false, lockErr
			}
			return false, finishLocked(ctx, tx, t, skillEvidenceChanged)
		} else if err != nil {
			return false, err
		}
		active, err := lockGenerating(ctx, tx, t)
		if err != nil || !active {
			return false, err
		}
		if first {
			var reasoningSummary *string
			err = tx.QueryRow(ctx, `SELECT summary FROM conversation_turn_steps WHERE turn_id=$1 AND step_key='reasoning' AND status='running'`, t.TurnID).Scan(&reasoningSummary)
			if err == nil {
				summary := ""
				if reasoningSummary != nil {
					summary = *reasoningSummary
				}
				if err := writeStep(ctx, tx, t, executionStep{key: "reasoning", kind: "reasoning"}, "completed", summary, ""); err != nil {
					return false, err
				}
			} else if !errors.Is(err, pgx.ErrNoRows) {
				return false, err
			}
			if err := writeStep(ctx, tx, t, executionStep{key: "model", kind: "model"}, "completed", "", ""); err != nil {
				return false, err
			}
			if err := writeStep(ctx, tx, t, executionStep{key: "answer", kind: "answer"}, "running", "", ""); err != nil {
				return false, err
			}
		}
		if _, err := tx.Exec(ctx, "UPDATE conversation_messages SET content=content||$2 WHERE id=$1", t.AssistantID, delta); err != nil {
			return false, err
		}
		payload := t.event()
		payload["text"] = delta
		if t.answerCallID != "" {
			payload["answerCallId"] = t.answerCallID
		}
		return true, appendEvent(ctx, tx, t.accountID, "message.delta", payload)
	})
}

func claimInteractiveWork(ctx context.Context, db *pgxpool.Pool, id string) (*turn, error) {
	return transaction(ctx, db, pgx.TxOptions{}, func(tx pgx.Tx) (*turn, error) {
		t, err := selectTurn(ctx, tx, `WHERE t.id=$1 AND t.dispatch_kind='interactive' AND t.status='queued' FOR UPDATE OF t`, id)
		if err != nil || t == nil {
			return nil, err
		}
		return t, startTurn(ctx, tx, t, turnLease())
	})
}

func finishLocked(ctx context.Context, tx pgx.Tx, t *turn, failure *apiError) error {
	if t.agentDeadline != nil {
		code := "AGENT_PARENT_FINISHED"
		if failure != nil {
			code = failure.Code
		}
		if err := closeAgentWork(ctx, tx, t, false, code); err != nil {
			return err
		}
	}
	if err := persistMCPPlan(ctx, tx, t, failure); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, "UPDATE mcp_confirmations SET plan=NULL WHERE continuation_id=$1", t.TurnID); err != nil {
		return err
	}
	if err := closeTurnSteps(ctx, tx, t, failure); err != nil {
		return err
	}
	status := "completed"
	var code, detail *string
	if failure != nil {
		status = "failed"
		code, detail = &failure.Code, &failure.Message
	}
	var followUpBudget int64
	if failure == nil && t.mcpPlan == nil && t.dispatchKind == "interactive" {
		setting, err := readFeature(ctx, tx, featureFollowUps, true)
		if err != nil {
			return err
		}
		if setting.Enabled {
			followUpBudget = followUpWindow().Milliseconds()
		}
	}
	if _, err := tx.Exec(ctx, `UPDATE conversation_turns SET status=$2,lease_expires_at=NULL,failure_code=$3,failure_message=$4,
		follow_up_state=CASE WHEN $5::bigint>0 THEN 'pending' END,
		follow_up_deadline_at=CASE WHEN $5>0 THEN clock_timestamp()+($5*interval '1 millisecond') END WHERE id=$1`,
		t.TurnID, status, code, detail, followUpBudget); err != nil {
		return err
	}
	if err := finishScheduledTurn(ctx, tx, t, failure); err != nil {
		return err
	}
	resultMessageID := t.AssistantID
	if failure != nil && failure.Code == turnCancelled.Code {
		resultMessageID = ""
	}
	at, err := touchConversation(ctx, tx, t.conversationID, resultMessageID)
	if err != nil {
		return err
	}
	payload := t.event()
	payload["updatedAt"] = at
	var steps json.RawMessage
	if err := tx.QueryRow(ctx, `SELECT `+publicTurnStepsJSON+` FROM conversation_turns t WHERE t.id=$1`, t.TurnID).Scan(&steps); err != nil {
		return err
	}
	payload["steps"] = steps
	if failure == nil && t.clarification != nil {
		content := "请补充以下信息。"
		if t.clarification.Deferred {
			content = "这部分任务还需要你跳过的信息。准备好后可以继续补充。"
		}
		if _, err := tx.Exec(ctx, "UPDATE conversation_turns SET clarification=$2 WHERE id=$1", t.TurnID, t.clarification); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, "UPDATE conversation_messages SET content=$2 WHERE id=$1", t.AssistantID, content); err != nil {
			return err
		}
		payload["clarification"], payload["content"] = t.clarification.public(), content
	}
	if failure == nil && t.directReply != "" && t.clarification == nil {
		if _, err := tx.Exec(ctx, "UPDATE conversation_messages SET content=$2 WHERE id=$1", t.AssistantID, t.directReply); err != nil {
			return err
		}
		payload["content"] = t.directReply
	}
	if err := finishTableTransform(ctx, tx, t, failure, payload); err != nil {
		return err
	}
	if err := finishEmailDraft(ctx, tx, t, failure, payload); err != nil {
		return err
	}
	if err := finishExport(ctx, tx, t, failure, payload); err != nil {
		return err
	}
	if t.agentDeadline != nil {
		var content string
		if err := tx.QueryRow(ctx, "SELECT content FROM conversation_messages WHERE id=$1", t.AssistantID).Scan(&content); err != nil {
			return err
		}
		payload["content"] = content
		if t.answerCallID != "" {
			payload["answerCallId"] = t.answerCallID
		}
	}
	if failure == nil && t.agentDeadline != nil {
		var artifacts json.RawMessage
		if err := tx.QueryRow(ctx, `SELECT `+publicArtifactsSQL+`
			FROM conversation_turns t JOIN conversation_messages m ON m.id=t.assistant_message_id
			WHERE t.id=$1 AND t.agent_adopted_artifact_id IS NOT NULL`, t.TurnID).Scan(&artifacts); err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return err
		}
		if len(artifacts) > 0 {
			payload["artifacts"] = artifacts
		}
	}
	if err := finishSkill(ctx, tx, t, failure, payload); err != nil {
		return err
	}
	if failure != nil {
		payload["error"] = failure
		payload["resultUnread"] = resultMessageID != ""
	}
	if failure != nil || t.dispatchKind != "scheduled" {
		if err := finishTurnMetering(ctx, tx, t, failure); err != nil {
			return err
		}
	}
	return appendEvent(ctx, tx, t.accountID, "turn."+status, payload)
}

func scanSSELine(data []byte, eof bool) (int, []byte, error) {
	if i := bytes.IndexAny(data, "\r\n"); i >= 0 {
		end := i + 1
		if data[i] == '\r' {
			if end == len(data) && !eof {
				return 0, nil, nil
			}
			if end < len(data) && data[end] == '\n' {
				end++
			}
		}
		return end, data[:i], nil
	}
	if eof && len(data) > 0 {
		return len(data), data, nil
	}
	return 0, nil, nil
}

func readDeltas(body io.Reader, yield func(string) error) error {
	return readTurnStream(body, yield, nil, nil)
}

func readTurnStream(body io.Reader, yield func(string) error, web, reasoning func(object) error, done ...func(object) error) error {
	const maxFrame = 1 << 20
	scanner := bufio.NewScanner(body)
	scanner.Split(scanSSELine)
	scanner.Buffer(make([]byte, 4096), maxFrame+2)
	var event string
	var data []string
	size := 0
	for scanner.Scan() {
		line := scanner.Text()
		size += textLength(line) + 1
		if size > maxFrame {
			return upstreamError
		}
		if line != "" {
			name, value, ok := strings.Cut(line, ":")
			if ok {
				value = strings.TrimPrefix(value, " ")
				switch name {
				case "event":
					event = value
				case "data":
					data = append(data, value)
				}
			}
			continue
		}
		if len(data) > 0 {
			raw := []byte(strings.Join(data, "\n"))
			if !json.Valid(raw) {
				return upstreamError
			}
			var payload object
			if json.Unmarshal(raw, &payload) != nil || payload == nil {
				return upstreamError
			}
			if event == "done" {
				if len(done) > 0 {
					return done[0](payload)
				}
				return nil
			}
			if event == "error" {
				return runtimeErrorCode(textValue(payload["code"]))
			}
			var handler func(object) error
			switch event {
			case "web":
				handler = web
			case "reasoning":
				handler = reasoning
			}
			if handler != nil {
				if err := handler(payload); err != nil {
					return err
				}
				event, data, size = "", nil, 0
				continue
			}
			text, ok := payload["text"].(string)
			if event != "delta" || !ok {
				return upstreamError
			}
			if err := yield(strings.ReplaceAll(text, "\x00", "\uFFFD")); err != nil {
				return err
			}
		}
		event, data, size = "", nil, 0
	}
	if err := scanner.Err(); err != nil {
		return err
	}
	return upstreamError
}

func watchTurn(ctx context.Context, db *pgxpool.Pool, t *turn, interrupt context.CancelCauseFunc) {
	ticker := time.NewTicker(500 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			var status, code string
			var invalidEvidence, live bool
			var generation int64
			err := db.QueryRow(ctx, `SELECT status,COALESCE(failure_code,''),skill_evidence_invalid,agent_lease_generation,
				COALESCE(lease_expires_at>clock_timestamp(),false) FROM conversation_turns WHERE id=$1`,
				t.TurnID).Scan(&status, &code, &invalidEvidence, &generation, &live)
			ownsLease := generation == t.agentLeaseGeneration || t.agentLeaseGeneration == 0 && generation == 1
			switch {
			case err == nil && code == turnCancelled.Code:
				interrupt(turnCancelled)
			case err == nil && invalidEvidence:
				interrupt(skillEvidenceChanged)
			case (err == nil && (status != "generating" || !ownsLease || generation != 0 && !live)) || errors.Is(err, pgx.ErrNoRows):
				interrupt(generationInterrupted)
			case err == nil && generation != 0:
				renewCtx, cancel := context.WithTimeout(ctx, timeouts.Current().Control)
				owner := *t
				owner.agentLeaseGeneration = generation
				err := renewAgentLease(renewCtx, db, &owner)
				cancel()
				if err != nil && ctx.Err() == nil {
					log.Printf("Agent turn lease renewal failed (%T)", err)
				}
			}
		}
	}
}

func generateTurn(shutdown context.Context, db *pgxpool.Pool, client *runtimeClient, storage *objectStorage, t *turn, childSlots ...chan struct{}) error {
	work, interrupt := context.WithCancelCause(shutdown)
	defer interrupt(nil)
	deadline := time.Now().Add(timeouts.Current().Turn)
	if t.agentDeadline != nil {
		deadline = *t.agentDeadline
	}
	ctx, cancel := context.WithDeadlineCause(context.WithValue(context.WithValue(work, turnRequestKey{}, t.requestID), modelTurnKey{}, t.TurnID), deadline, turnTimeout)
	watchCtx, stopWatching := context.WithCancel(ctx)
	watcherDone := make(chan struct{})
	watched := *t
	go func() {
		defer close(watcherDone)
		watchTurn(watchCtx, db, &watched, interrupt)
	}()
	defer func() {
		stopWatching()
		cancel()
		<-watcherDone
	}()
	type result struct {
		text  string
		draft *skillDraft
		err   error
	}
	stream := make(chan result)
	ended := make(chan struct{})
	var compression *deferredCompression
	go func() {
		defer close(ended)
		defer close(stream)
		if t.transformConfirm != nil {
			if execErr := runTableTransformExecute(ctx, db, storage, t); execErr != nil {
				select {
				case stream <- result{err: execErr}:
				case <-ctx.Done():
				}
			}
			return
		}
		if t.exportPlan != nil && t.exportPlan.SourceMessageID != "" {
			return
		}
		input, err := buildTurnContext(ctx, db, client, t, storage)
		if errors.Is(err, contextEvidenceChanged) && ctx.Err() == nil && !t.mcpDispatched {
			input, err = buildTurnContext(ctx, db, client, t, storage)
		}
		if err == nil && t.agentDeadline != nil && len(input.Messages) == 0 {
			err = generationInterrupted
		}
		if err == nil && (t.agentDeadline != nil || input.agentFiles != nil) {
			input, err = enterAgentTurn(ctx, db, client, storage, t, input, childSlots)
		}
		if err == nil && (t.answerReplayedCompleted || t.clarification != nil || t.directReply != "" ||
			t.exportPlan != nil && t.exportPlan.SourceMessageID != "") {
			return
		}
		if err == nil && ctx.Err() == nil {
			if t.exportPlan != nil && t.exportPlan.Format == "xlsx" && !t.exportFromAnswer {
				files, lookupErr := turnAttachments(ctx, db, t)
				if lookupErr != nil {
					select {
					case stream <- result{err: lookupErr}:
					case <-ctx.Done():
					}
					return
				}
				file, lookupErr := exportTableAttachment(files, t.exportPlan)
				if lookupErr != nil {
					select {
					case stream <- result{err: lookupErr}:
					case <-ctx.Done():
					}
					return
				}
				if file != nil && !input.exportRangeReview {
					return
				}
				if file == nil && t.hasAttachments {
					select {
					case stream <- result{err: exportSourceUnavailable}:
					case <-ctx.Done():
					}
					return
				}
			}
			var body io.ReadCloser
			provider, _, _ := strings.Cut(t.modelID, "/")
			err = authorizeSkillDispatch(ctx, db, t)
			if err == nil {
				err = recordStep(ctx, db, t, executionStep{"model", "model", provider, t.modelID}, "running", "", "")
			}
			if err == nil {
				modelCtx := ctx
				if t.exportPlan != nil {
					var release context.CancelFunc
					settings := timeouts.Current()
					modelCtx, release = timeouts.Reserve(ctx, settings.Standard, settings.FileIO)
					defer release()
				}
				requestID := t.requestID
				platform := input.exportWorkbook || input.createSkill
				if t.answerPriorCallID == "" && !platform {
					deadline, _ := modelCtx.Deadline()
					input.BillingAttempt, err = reserveMeteredRequest(modelCtx, db, "turn", t.TurnID, input.billingInput, input.billingOutput, deadline)
				}
				if err == nil && t.agentDeadline != nil {
					requestID, input.BillingAttempt, err = (turnExecution{db: db, turn: t}).startAgentAnswer(modelCtx, input, t.answerPriorCallID)
					if err == nil {
						t.answerCallID = requestID
					}
				}
				if platform {
					input.BillingAttempt, input.BillingPurpose = "", "platform"
				}
				// Agent decisions and adopted artifacts may have adjusted the final
				// flags; keep the answer contract aligned with what is streamed.
				input.OutputContract = answerOutputContract(input)
				if err == nil {
					body, err = client.stream(modelCtx, requestID, input)
				}
			}
			if body != nil {
				defer body.Close()
			}
			if err == nil {
				err = markSubmitted(ctx, db, t, input)
			}
			if err == nil {
				var draftReply strings.Builder
				hasAnswer := false
				var workbookReply strings.Builder
				var documentReply strings.Builder
				err = readTurnStream(body, func(text string) error {
					if input.exportWorkbook {
						if workbookReply.Len()+len(text) > maxWorkbookPayload {
							return exportTooLarge
						}
						workbookReply.WriteString(text)
						return nil
					}
					if input.createSkill {
						if draftReply.Len()+len(text) > 32768 {
							return skillDraftInvalid
						}
						draftReply.WriteString(text)
						return nil
					}
					if input.exportDocument {
						if documentReply.Len()+len(text) > maxReportBytes+exportDescriptionAllowance {
							return exportTooLarge
						}
						if strings.ContainsRune(text, 0) {
							return exportInvalidContent
						}
						documentReply.WriteString(text)
						return nil
					}
					if text == "" {
						return nil
					}
					hasAnswer = hasAnswer || strings.TrimSpace(text) != ""
					select {
					case stream <- result{text: text}:
						return nil
					case <-ctx.Done():
						return ctx.Err()
					}
				}, nil, func(reasoning object) error {
					summary := strings.ReplaceAll(textValue(reasoning["summary"]), "\x00", "")
					if trim(summary) == "" {
						summary = ""
					}
					return recordStep(ctx, db, t, executionStep{"reasoning", "reasoning", provider, t.modelID}, "running", summary, "")
				}, func(frame object) error {
					if err := saveProviderUsage(ctx, db, t, frame); err != nil {
						return err
					}
					if t.exportPlan != nil && frame["truncated"] == true {
						return exportTooLarge
					}
					return nil
				})
				if err == nil && hasAnswer && ctx.Err() == nil && t.exportPlan == nil {
					compression = input.deferredCompression
					if footer := input.answerSourceFooter(); footer != "" {
						select {
						case stream <- result{text: footer}:
						case <-ctx.Done():
							err = ctx.Err()
						}
					}
				}
				if err == nil && input.exportWorkbook {
					t.exportPlan.workbook = workbookReply.String()
				}
				if err == nil && input.exportDocument {
					t.exportPlan.document, err = parseGeneratedDocument(documentReply.String())
				}
				if err == nil && input.createSkill {
					var draft *skillDraft
					var reply string
					draft, reply, err = parseSkillDraft(draftReply.String())
					if err == nil {
						select {
						case stream <- result{text: reply, draft: draft}:
						case <-ctx.Done():
							err = ctx.Err()
						}
					}
				}
			}
		}
		if err != nil {
			select {
			case stream <- result{err: err}:
			case <-ctx.Done():
			}
		}
	}()
	defer func() { cancel(); <-ended }()

	var pending strings.Builder
	first := true
	var timer *time.Timer
	defer func() {
		if timer != nil {
			timer.Stop()
		}
	}()
	var timerCh <-chan time.Time
	flush := func() (bool, error) {
		if timer != nil {
			timer.Stop()
			timerCh = nil
		}
		if pending.Len() == 0 {
			return true, nil
		}
		writeCtx, stop := context.WithTimeout(context.WithoutCancel(ctx), timeouts.Current().Control)
		defer stop()
		ok, err := appendDelta(writeCtx, db, t, pending.String(), first)
		if ok && err == nil {
			first = false
		}
		pending.Reset()
		return ok, err
	}
	var failure *apiError
generating:
	for {
		select {
		case <-ctx.Done():
			break generating
		case next, ok := <-stream:
			if !ok {
				break generating
			}
			if next.err != nil {
				if !errors.As(next.err, &failure) {
					failure = upstreamError
				}
				break generating
			}
			if next.draft != nil {
				t.skillDraft = next.draft
			}
			pending.WriteString(next.text)
			if textLength(pending.String()) >= 2048 {
				if ok, err := flush(); err != nil || !ok {
					return err
				}
			} else if timerCh == nil {
				if timer == nil {
					timer = time.NewTimer(40 * time.Millisecond)
				} else {
					timer.Reset(40 * time.Millisecond)
				}
				timerCh = timer.C
			}
		case <-timerCh:
			if ok, err := flush(); err != nil || !ok {
				return err
			}
		}
	}
	<-ended
	if ok, err := flush(); err != nil || !ok {
		return err
	}
	if interrupted := turnInterruption(ctx, shutdown); interrupted != nil {
		failure = interrupted
	}
	if failure == nil && t.answerCallID != "" && !t.answerReplayedCompleted {
		if err := (turnExecution{db: db, turn: t}).completeAgentAnswer(ctx); err != nil {
			if !errors.As(err, &failure) {
				return err
			}
		}
	}
	if failure == nil && t.clarification == nil && t.exportPlan != nil {
		failure = prepareExport(ctx, db, storage, t)
	}
	// The status watcher guards generation. Completing the turn must not cancel
	// post-answer compression, which checks the saved turn and context revision.
	stopWatching()
	<-watcherDone
	if t.agentDeadline != nil && shutdown.Err() != nil && turnInterruption(ctx, shutdown) == generationInterrupted {
		writeCtx, stop := context.WithTimeout(context.WithoutCancel(ctx), timeouts.Current().Control)
		defer stop()
		return yieldAgentExecution(writeCtx, db, t, os.Getenv("CONVERSATION_DISPATCH_MODE") == "rabbitmq")
	}
	if err := finishGeneratedTurn(ctx, shutdown, db, t, failure); err != nil {
		return err
	}
	if failure == nil && compression != nil && ctx.Err() == nil {
		compression.run(ctx)
	}
	return nil
}

func turnInterruption(ctx, shutdown context.Context) *apiError {
	cause := context.Cause(ctx)
	switch {
	case cause == turnCancelled:
		return turnCancelled
	case cause == skillEvidenceChanged:
		return skillEvidenceChanged
	case cause == generationInterrupted || shutdown.Err() != nil:
		return generationInterrupted
	case errors.Is(cause, turnTimeout):
		return turnTimeout
	default:
		return nil
	}
}

func finishGeneratedTurn(ctx, shutdown context.Context, db *pgxpool.Pool, t *turn, failure *apiError) error {
	persist := func(parent context.Context, failure *apiError) error {
		writeCtx, stop := context.WithTimeout(parent, timeouts.Current().Control)
		defer stop()
		_, err := transaction(writeCtx, db, pgx.TxOptions{}, func(tx pgx.Tx) (struct{}, error) {
			var result struct{}
			if t.exportPlan != nil || t.transformConfirm != nil || t.stagedTransformDraft != nil {
				if err := lockContextEvidence(writeCtx, tx, t.conversationID); err != nil {
					return result, err
				}
			}
			if err := checkSkillRevision(writeCtx, tx, t); errors.Is(err, contextEvidenceChanged) {
				failure = skillEvidenceChanged
			} else if err != nil {
				return result, err
			}
			if t.dispatchKind == "scheduled" {
				if err := lockScheduledTurnTask(writeCtx, tx, t.TurnID); err != nil {
					return result, err
				}
			}
			ok, err := lockGenerating(writeCtx, tx, t)
			if err != nil || !ok {
				return result, err
			}
			if failure == nil && (t.stagedTransform != nil || t.stagedTransformDraft != nil) {
				var live bool
				if err := tx.QueryRow(writeCtx, "SELECT lease_expires_at>clock_timestamp() FROM conversation_turns WHERE id=$1", t.TurnID).Scan(&live); err != nil {
					return result, err
				}
				if !live {
					failure = generationInterrupted
				}
			}
			if failure == nil && t.stagedTransform != nil {
				var current bool
				err := tx.QueryRow(writeCtx, `SELECT NOT t.skill_evidence_invalid AND NOT (`+agentAdoptedEvidenceRevoked+`)
					FROM table_transform_drafts d JOIN conversation_turns t ON t.id=d.turn_id
					WHERE d.id=$1`, t.stagedTransform.DraftID).Scan(&current)
				if err != nil {
					return result, err
				}
				if !current {
					failure = skillEvidenceChanged
				}
			}
			if failure == nil && t.stagedExport != nil {
				if checkErr := recheckExport(writeCtx, tx, t); checkErr != nil {
					if !errors.As(checkErr, &failure) {
						return result, checkErr
					}
				}
			}
			if err := writeCtx.Err(); err != nil {
				return result, err
			}
			if failure != nil {
				deadline, _ := ctx.Deadline()
				log.Printf("turn request_id=%s turn_id=%s deadline=%s code=%s", t.requestID, t.TurnID, deadline.Format(time.RFC3339Nano), failure.Code)
			}
			return result, finishLocked(writeCtx, tx, t, failure)
		})
		return err
	}
	if interrupted := turnInterruption(ctx, shutdown); interrupted != nil {
		failure = interrupted
	}
	if failure == nil {
		// Publish only within the turn budget, including time spent waiting on database locks.
		err := persist(ctx, nil)
		if err == nil {
			return nil
		}
		failure = turnInterruption(ctx, shutdown)
		if failure == nil && errors.Is(err, skillEvidenceChanged) {
			failure = skillEvidenceChanged
		}
		if failure == nil {
			return err
		}
	}
	// Keep a separate control budget to save a failure after execution stops.
	return persist(context.WithoutCancel(ctx), failure)
}

func conversationWorkerConcurrency() (int, error) {
	defaultValue := strings.TrimPrefix(conversationWorkerDefaults, conversationWorkerConcurrencyKey+"=")
	value := strings.TrimSpace(envDefault(conversationWorkerConcurrencyKey, defaultValue))
	concurrency, err := strconv.Atoi(value)
	if err != nil || concurrency < 1 {
		return 0, fmt.Errorf("%s must be a positive integer", conversationWorkerConcurrencyKey)
	}
	return concurrency, nil
}

func RunConversationWorker(ctx context.Context, db *pgxpool.Pool) error {
	concurrency, err := conversationWorkerConcurrency()
	if err != nil {
		return err
	}
	if err := validateBillingMetering(billingCurrency()); err != nil {
		return err
	}
	if err := timeouts.Validate(); err != nil {
		return err
	}
	checkCtx, cancel := context.WithTimeout(ctx, timeouts.Current().Control)
	err = ensureBillingDrainConfig(checkCtx, db, false)
	cancel()
	if err != nil {
		return err
	}
	client, err := newRuntimeClient()
	if err != nil {
		return err
	}
	if client == nil {
		return fmt.Errorf("set LLM_RUNTIME_URL and RUNTIME_SERVICE_TOKEN to run the conversation worker")
	}
	if _, err := db.Exec(ctx, "SELECT 1 FROM conversation_turns LIMIT 0"); err != nil {
		return err
	}
	storage, err := newObjectStorage()
	if err != nil {
		return err
	}
	log.Printf("Conversation worker started (interactive concurrency: %d)", concurrency)
	stopReady := maintainFeatureRoles(ctx, db, func(ctx context.Context) []string {
		roles := []string{featureWorkerRole}
		if unixReady(ctx, tableWorkerSocket()) {
			roles = append(roles, featureTableRole)
		}
		if unixReady(ctx, os.Getenv("DOCUMENT_RENDER_SOCKET")) {
			roles = append(roles, featureRendererRole)
		}
		return roles
	})
	defer stopReady()
	auxiliary, stopAuxiliary := context.WithCancel(ctx)
	titleDone, followUpDone := make(chan struct{}), make(chan struct{})
	go func() {
		defer close(titleDone)
		runTitleWorker(auxiliary, db, client)
	}()
	go func() {
		defer close(followUpDone)
		runFollowUpWorker(auxiliary, db, client)
	}()
	defer func() {
		stopAuxiliary()
		<-titleDone
		<-followUpDone
	}()
	if os.Getenv("CONVERSATION_DISPATCH_MODE") == "rabbitmq" {
		url := os.Getenv("RABBITMQ_URL")
		if url == "" {
			return fmt.Errorf("set RABBITMQ_URL for RabbitMQ conversation dispatch")
		}
		return runRabbitConversations(ctx, db, client, storage, url, concurrency)
	}
	runPostgresConversations(ctx, db, client, storage, concurrency)
	return nil
}

func runPostgresConversations(ctx context.Context, db *pgxpool.Pool, client *runtimeClient, storage *objectStorage, concurrency int) {
	slots := make(chan struct{}, concurrency)
	childSlots := make(chan struct{}, concurrency)
	var workers sync.WaitGroup
	defer workers.Wait()

	for ctx.Err() == nil {
		select {
		case slots <- struct{}{}:
		case <-ctx.Done():
			return
		}
		if ctx.Err() != nil {
			return
		}

		claimCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), timeouts.Current().Control)
		claimed, err := claimTurn(claimCtx, db, turnLease())
		cancel()
		if err == nil && claimed.turn != nil {
			workers.Add(1)
			go func(t *turn) {
				defer workers.Done()
				defer func() { <-slots }()
				if err := generateTurn(ctx, db, client, storage, t, childSlots); err != nil {
					log.Printf("conversation generation failed (%T)", err)
				}
			}(claimed.turn)
			continue
		}
		<-slots
		if err == nil && claimed.recovered {
			continue
		}
		if err != nil {
			log.Printf("conversation worker tick failed (%T)", err)
		}
		pause(ctx, 200*time.Millisecond)
	}
}

func runRabbitConversations(ctx context.Context, db *pgxpool.Pool, client *runtimeClient, storage *objectStorage, url string, concurrency int) error {
	recovered := make(chan struct{})
	go func() {
		defer close(recovered)
		for ctx.Err() == nil {
			if err := recoverInteractiveWork(ctx, db); err != nil && ctx.Err() == nil {
				log.Printf("Conversation recovery failed (%T)", err)
			}
			pause(ctx, time.Second)
		}
	}()
	if scheduledInfrastructure() {
		finished := make(chan struct{})
		defer func() { <-finished }()
		go func() {
			defer close(finished)
			consumeWork(ctx, db, url, scheduledConversationTopic, func(ctx context.Context, work messaging.Work, ack func() error) error {
				if !uuidPattern.MatchString(work.Target) {
					return nil
				}
				claimCtx, cancel := context.WithTimeout(ctx, timeouts.Current().Control)
				t, err := claimScheduledTurn(claimCtx, db, work.Target, turnLease())
				cancel()
				if err != nil || t == nil {
					return err
				}
				ackErr := ack()
				return errors.Join(generateTurn(ctx, db, client, storage, t), ackErr)
			})
		}()
	}
	slots := make(chan struct{}, concurrency)
	childSlots := make(chan struct{}, concurrency)
	var workers sync.WaitGroup
	consumeWork(ctx, db, url, interactiveTopic, func(ctx context.Context, work messaging.Work, ack func() error) error {
		if !uuidPattern.MatchString(work.Target) {
			return nil
		}
		// Wait for capacity before starting the database lease.
		select {
		case slots <- struct{}{}:
		case <-ctx.Done():
			return ctx.Err()
		}
		claimCtx, cancel := context.WithTimeout(ctx, timeouts.Current().Control)
		turn, err := claimInteractiveWork(claimCtx, db, work.Target)
		cancel()
		if err != nil || turn == nil {
			<-slots
			return err
		}
		ackErr := ack()
		workers.Add(1)
		go func() {
			defer workers.Done()
			defer func() { <-slots }()
			if err := generateTurn(ctx, db, client, storage, turn, childSlots); err != nil {
				log.Printf("conversation generation failed (%T)", err)
			}
		}()
		return ackErr
	})
	workers.Wait()
	<-recovered
	return nil
}
