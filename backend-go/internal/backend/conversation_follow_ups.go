package backend

import (
	"context"
	"errors"
	"log"
	"regexp"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"personal-agent/backend-go/internal/prompts"
	"personal-agent/backend-go/internal/timeouts"
)

var followUpStale = problem(409, "FOLLOW_UP_STALE", "这组推荐追问已失效。")

func latestInteractiveAssistant(conversationIDSQL string) string {
	return `SELECT t.id FROM conversation_messages m
	JOIN conversation_turns t ON t.id=m.turn_id
	WHERE m.conversation_id=` + conversationIDSQL + ` AND m.role='assistant' AND t.dispatch_kind='interactive'
	ORDER BY m.position DESC LIMIT 1`
}

func validateFollowUpSubmission(ctx context.Context, db database, c conversation, submission turnSubmission) error {
	if c.Archived {
		return followUpStale
	}
	var valid bool
	err := db.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM conversation_turns
		WHERE id=(`+latestInteractiveAssistant("$1")+`) AND assistant_message_id=$2
		AND status='completed' AND follow_up_state='ready' AND follow_up_questions ? $3)`,
		c.ID, submission.followUpFrom, submission.content).Scan(&valid)
	if err == nil && !valid {
		return followUpStale
	}
	return err
}

func followUpWindow() time.Duration {
	settings := timeouts.Current()
	return settings.Control*2 + settings.AuxLLM + settings.Grace
}

type followUpJob struct {
	turn
	deadline time.Time
}

var unsafeFollowUp = regexp.MustCompile(`(?i)([a-z][a-z0-9+.-]*://|www\.|(?:mailto|javascript|data):|^(?:system|developer|assistant|user|tool|系统|助手|用户)\s*[:：]|^/|(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA)[a-z0-9_-]{10,}|eyJ[a-z0-9_-]+\.[a-z0-9_-]+\.[a-z0-9_-]+|-----BEGIN |(?:api[_ -]?key|password|secret|token|密码|密钥)\s*[:=：]\s*\S+)`)

func validatedFollowUps(candidates []string) []string {
	var questions []string
	seen := map[string]bool{}
	for _, candidate := range candidates {
		if strings.ContainsFunc(candidate, func(r rune) bool {
			return unicode.IsControl(r) || unicode.Is(unicode.Cf, r) || unicode.Is(unicode.Zl, r) || unicode.Is(unicode.Zp, r)
		}) {
			continue
		}
		question := strings.Join(strings.Fields(candidate), " ")
		key := strings.ToLower(question)
		if question == "" || utf8.RuneCountInString(question) > 80 || unsafeFollowUp.MatchString(question) || seen[key] {
			continue
		}
		seen[key] = true
		questions = append(questions, question)
		if len(questions) == 4 {
			break
		}
	}
	if len(questions) < 3 {
		return nil
	}
	return questions
}

func (c *runtimeClient) followUpQuestions(ctx context.Context, job *followUpJob, question, answer string) ([]string, error) {
	version, err := prompts.DefaultVersion()
	if err != nil {
		return nil, err
	}
	var output struct{ Questions []string }
	ctx = context.WithValue(ctx, modelTurnKey{}, job.TurnID)
	settings := timeouts.Current()
	limit := min(settings.AuxLLM, time.Until(job.deadline.Add(-settings.Control-settings.Grace)))
	if limit <= 0 || ctx.Err() != nil {
		return nil, context.DeadlineExceeded
	}
	err = c.postJSONWithTimeout(ctx, "/internal/v1/llm/follow-up-questions", job.requestID, struct {
		contextInput
		Default  string `json:"defaultPromptVersion"`
		Question string `json:"question"`
		Answer   string `json:"answer"`
	}{contextInput{job.modelID, job.version, job.promptVersion}, version, question, answer}, &output, limit)
	return validatedFollowUps(output.Questions), err
}

func runFollowUpWorker(ctx context.Context, db *pgxpool.Pool, client *runtimeClient) {
	for ctx.Err() == nil {
		work, err := nextFollowUp(ctx, db, client, true)
		if err != nil && ctx.Err() == nil {
			log.Printf("follow-up worker failed stage=database code=%s", errorCodeOf(err))
		}
		if !work || err != nil {
			pause(ctx, 400*time.Millisecond)
		}
	}
}

func nextFollowUp(ctx context.Context, db *pgxpool.Pool, client *runtimeClient, enabled bool) (bool, error) {
	settings := timeouts.Current()
	claim, cancel := context.WithTimeout(ctx, settings.Control)
	defer cancel()
	_, err := db.Exec(claim, `WITH expired AS (
		SELECT id FROM conversation_turns WHERE follow_up_state IN ('pending','running')
		AND follow_up_deadline_at<=clock_timestamp()
		ORDER BY follow_up_deadline_at,id LIMIT 100 FOR UPDATE SKIP LOCKED
	) UPDATE conversation_turns t SET follow_up_state='skipped',follow_up_deadline_at=NULL
	FROM expired WHERE t.id=expired.id`)
	if err != nil || !enabled {
		return false, err
	}

	var job followUpJob
	var question, answer string
	var eligible bool
	claimed, err := transaction(claim, db, pgx.TxOptions{}, func(tx pgx.Tx) (bool, error) {
		setting, err := readFeature(claim, tx, featureFollowUps, true)
		if err != nil || !setting.Enabled {
			return false, err
		}
		err = tx.QueryRow(claim, `SELECT t.id,t.assistant_message_id,t.conversation_id,c.account_id,t.model_id,
			t.config_version_id,t.request_id,COALESCE(t.prompt_version,''),t.follow_up_deadline_at,
			left(u.content,1000),CASE WHEN length(a.content)>4000 THEN left(a.content,1997)||E'\n[…]\n'||right(a.content,1998) ELSE a.content END,
			NOT c.archived AND NOT c.scheduled_execution AND t.clarification IS NULL
			AND NOT COALESCE(t.skill ?| ARRAY['draft','transformDraft','emailDraft'],false)
			AND COALESCE(t.skill->>'status','')<>'needs_input'
			AND COALESCE(t.export_result->>'status','') NOT IN ('failed','needs_input')
			AND t.id=(`+latestInteractiveAssistant("c.id")+`)
			FROM conversation_turns t JOIN conversations c ON c.id=t.conversation_id
			JOIN conversation_messages u ON u.id=t.user_message_id
			JOIN conversation_messages a ON a.id=t.assistant_message_id
			WHERE t.follow_up_state='pending' AND t.follow_up_deadline_at>clock_timestamp()
			ORDER BY t.follow_up_deadline_at,t.id LIMIT 1 FOR UPDATE OF t SKIP LOCKED`).
			Scan(&job.TurnID, &job.AssistantID, &job.conversationID, &job.accountID, &job.modelID,
				&job.version, &job.requestID, &job.promptVersion, &job.deadline, &question, &answer, &eligible)
		if errors.Is(err, pgx.ErrNoRows) {
			return false, nil
		}
		if err != nil {
			return false, err
		}
		answer = strings.TrimSpace(answer)
		eligible = eligible && !oneOf(answer, "", exportFileReady, exportDocumentReady) && job.promptVersion != "" &&
			time.Now().Before(job.deadline.Add(-settings.Control-settings.Grace))
		state := "running"
		if !eligible {
			state = "skipped"
		}
		_, err = tx.Exec(claim, `UPDATE conversation_turns SET follow_up_state=$2,
			follow_up_deadline_at=CASE WHEN $2='running' THEN follow_up_deadline_at END WHERE id=$1`, job.TurnID, state)
		return true, err
	})
	cancel()
	if err != nil || !claimed || !eligible {
		return claimed, err
	}

	model, stop := context.WithDeadline(ctx, job.deadline.Add(-settings.Control))
	start := time.Now()
	questions, modelErr := client.followUpQuestions(model, &job, question, answer)
	stop()
	if ctx.Err() != nil {
		return true, ctx.Err()
	}
	outcome := "STALE"
	if len(questions) == 0 {
		outcome = "NO_VALID_QUESTIONS"
	}
	if modelErr != nil {
		outcome = errorCodeOf(modelErr)
		if errors.Is(modelErr, context.DeadlineExceeded) {
			outcome = upstreamTimeout.Code
		}
		questions = nil
	}
	published, err := publishFollowUp(ctx, db, &job, questions)
	switch {
	case err != nil:
		outcome = errorCodeOf(err)
	case published:
		outcome = "READY"
	}
	log.Printf("follow-up request_id=%s stage=publish elapsed_ms=%d code=%s", job.requestID, time.Since(start).Milliseconds(), outcome)
	return true, err
}

func publishFollowUp(ctx context.Context, db *pgxpool.Pool, job *followUpJob, questions []string) (bool, error) {
	write, stop := context.WithTimeout(ctx, timeouts.Current().Control)
	defer stop()
	return transaction(write, db, pgx.TxOptions{}, func(tx pgx.Tx) (bool, error) {
		if len(questions) != 0 {
			c, err := ownedConversation(write, tx, job.accountID, job.conversationID, true)
			if err != nil {
				return false, err
			}
			if !c.Archived {
				tag, err := tx.Exec(write, `UPDATE conversation_turns SET follow_up_state='ready',
					follow_up_questions=$3,follow_up_deadline_at=NULL
					WHERE id=$1 AND conversation_id=$4 AND id=(`+latestInteractiveAssistant("$4")+`)
					AND follow_up_state='running' AND follow_up_deadline_at=$2 AND follow_up_deadline_at>clock_timestamp()`,
					job.TurnID, job.deadline, questions, job.conversationID)
				if err != nil {
					return false, err
				}
				if tag.RowsAffected() == 1 {
					payload := job.event()
					payload["followUpQuestions"] = questions
					return true, appendEvent(write, tx, job.accountID, "message.follow_up_questions", payload)
				}
			}
		}
		_, err := tx.Exec(write, `UPDATE conversation_turns SET follow_up_state='skipped',follow_up_deadline_at=NULL
			WHERE id=$1 AND follow_up_state='running' AND follow_up_deadline_at=$2`, job.TurnID, job.deadline)
		return false, err
	})
}
