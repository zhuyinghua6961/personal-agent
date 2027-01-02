package backend

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"personal-agent/backend-go/internal/timeouts"
)

type conversationSummary struct {
	Through   int64
	MessageID string
	Content   json.RawMessage
	Revision  int64
}

type historyTurn struct {
	first, last int64
	lastID      string
	messages    []message
}

var contextEvidenceChanged = errors.New("conversation evidence changed during context assembly")

func lockContextEvidence(ctx context.Context, tx pgx.Tx, conversationID string) error {
	_, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended('context-evidence:' || $1, 0))`, conversationID)
	return err
}

func readSummary(ctx context.Context, db database, conversationID string) (conversationSummary, error) {
	var summary conversationSummary
	err := db.QueryRow(ctx, `SELECT COALESCE(s.through_position,0),COALESCE(s.through_message_id::text,''),s.summary,c.context_revision
		FROM conversations c LEFT JOIN conversation_context_summaries s ON s.conversation_id=c.id
		WHERE c.id=$1`, conversationID).Scan(&summary.Through, &summary.MessageID, &summary.Content, &summary.Revision)
	if err == nil && summary.Content != nil {
		var compact bytes.Buffer
		if err = json.Compact(&compact, summary.Content); err == nil {
			summary.Content = compact.Bytes()
		}
	}
	return summary, err
}

func readHistoryTurns(ctx context.Context, db database, conversationID string, after, before int64,
	limit, byteLimit int, newestFirst bool) ([]historyTurn, bool, error) {
	order := "ASC"
	if newestFirst {
		order = "DESC"
	}
	// Materialize only IDs and sizes before applying the byte limit. Admit one
	// large turn so the compactor can process it in pieces and advance.
	var available int
	turns, err := queryRows(ctx, db, `WITH regular AS (
		SELECT u.position,u.id AS user_id,a.id AS assistant_id,t.id AS turn_id,false AS report,
			COALESCE(t.submitted_message_bytes,octet_length(u.content) + COALESCE((
				SELECT sum(octet_length(s.content)+octet_length(s.url)+octet_length(s.title)+octet_length(w.passages::text)+256)
				FROM conversation_web_submissions w JOIN conversation_web_snapshots s ON s.id=w.snapshot_id
				WHERE w.turn_id=t.id),0)) + octet_length(COALESCE(t.export_body,a.content)) + 128 AS bytes
		FROM conversation_messages u
		JOIN conversation_turns t ON t.id=u.turn_id AND t.status='completed'
		JOIN conversation_messages a ON a.id=t.assistant_message_id
		WHERE u.conversation_id=$1 AND u.role='user' AND u.position>$2 AND u.position<$3
        ORDER BY u.position `+order+` LIMIT $4
    ), delivered AS (
        SELECT d.position,NULL::uuid AS user_id,a.id AS assistant_id,t.id AS turn_id,true AS report,
               octet_length(a.content)+128 AS bytes
        FROM task_run_deliveries d JOIN scheduled_task_runs run ON run.id=d.run_id
        JOIN conversation_turns t ON t.id=run.turn_id
        JOIN conversation_messages a ON a.id=t.assistant_message_id
        WHERE d.destination_id=$1 AND d.status='delivered' AND d.position>$2 AND d.position<$3
        ORDER BY d.position `+order+` LIMIT $4
	), recent AS MATERIALIZED (
        SELECT * FROM regular UNION ALL SELECT * FROM delivered ORDER BY position `+order+` LIMIT $4
    ), ranked AS (
		SELECT *,sum(bytes) OVER (ORDER BY position `+order+`) AS running_bytes,
			row_number() OVER (ORDER BY position `+order+`) AS row_number, count(*) OVER () AS available
		FROM recent
	)
	SELECT r.position,CASE WHEN r.report THEN r.position ELSE a.position END,a.id,COALESCE(u.content,''),
		CASE WHEN t.skill_evidence_invalid OR invalid.adopted THEN '' ELSE COALESCE(t.export_body,a.content) END,
		CASE WHEN r.report THEN '[]'::jsonb WHEN NOT invalid.adopted THEN t.submitted_messages END,
		CASE WHEN r.report OR t.submitted_messages IS NOT NULL AND NOT invalid.adopted THEN '[]'::jsonb ELSE COALESCE((
			SELECT jsonb_agg(jsonb_build_object('id',s.id,'ranges',w.passages,'source',jsonb_build_object(
				'url',s.url,'title',s.title,'text',s.content,'kind',s.kind,'clipped',s.clipped,'fetchedAt',s.fetched_at))
				ORDER BY s.kind,s.fetched_at,s.id)
			FROM conversation_web_submissions w JOIN conversation_web_snapshots s ON s.id=w.snapshot_id
			WHERE w.turn_id=t.id), '[]'::jsonb) END,r.available
		FROM ranked r JOIN conversation_turns t ON t.id=r.turn_id
		CROSS JOIN LATERAL (SELECT `+agentAdoptedEvidenceRevoked+` AS adopted) invalid
		LEFT JOIN conversation_messages u ON u.id=r.user_id JOIN conversation_messages a ON a.id=r.assistant_id
		WHERE r.running_bytes<=$5::bigint OR r.row_number=1
		ORDER BY r.position `+order, func(row rowScanner) (historyTurn, error) {
		var item historyTurn
		var question, answer string
		var prior []message
		var web []webSubmission
		var raw json.RawMessage
		err := row.Scan(&item.first, &item.last, &item.lastID, &question, &answer, &prior, &raw, &available)
		if err != nil {
			return item, err
		}
		if prior == nil {
			var legacy []struct {
				Source webEvidence
				ID     string
				Ranges []snapshotPassage
			}
			if err := json.Unmarshal(raw, &legacy); err != nil {
				return item, err
			}
			for _, w := range legacy {
				w.Source.SnapshotID = w.ID
				if len(w.Ranges) > 0 && !slices.ContainsFunc(w.Ranges, func(p snapshotPassage) bool {
					return p.Start < 0 || p.End > len(w.Source.Text) || p.End <= p.Start
				}) {
					web = append(web, webSubmission{w.Source, w.Ranges})
				}
			}
			if len(web) > 0 {
				prior = append(prior, submittedWebMessage(web))
			}
			prior = append(prior, message{"user", question})
		}
		item.messages = prior
		if trim(answer) != "" {
			item.messages = append(item.messages, message{"assistant", answer})
		}
		return item, err
	}, conversationID, after, before, limit, byteLimit)
	return turns, available > len(turns) || available == limit, err
}

func selectRecent(budget modelBudget, input chatInput, summary conversationSummary, recent []historyTurn,
	question []message, tokenLimit int) ([]message, int, []message) {
	background := summaryBackground(summary)
	input.Messages = append(slices.Clone(background), question...)
	baseTokens, baseCount := budget.inputTokens(background)+input.imageTokens(), len(background)
	body, _ := marshalJSON(input)
	baseBytes := len(body)
	for _, m := range question {
		encoded, _ := marshalJSON(m)
		baseBytes -= len(encoded) + 1
	}
	historyBytes, historyTokens, historyCount := 0, 0, 0
	local, bestLocal := question, question
	start := len(recent)
	for i := start - 1; i >= 0; i-- {
		for _, m := range recent[i].messages {
			historyTokens += budget.messageTokens(m)
			encoded, _ := marshalJSON(m)
			historyBytes += len(encoded) + 1
			historyCount++
		}
		if baseTokens+historyTokens > tokenLimit || baseBytes+historyBytes > internalContextBodyLimit ||
			baseCount+historyCount+1 >= maxModelMessages {
			break
		}
		local = localTurnMessages(recent[i].messages, local)
		tokens, bytes := baseTokens+historyTokens, baseBytes+historyBytes
		for _, m := range local {
			tokens += budget.messageTokens(m)
			encoded, _ := marshalJSON(m)
			bytes += len(encoded) + 1
		}
		if tokens <= tokenLimit && bytes <= internalContextBodyLimit && baseCount+historyCount+len(local)+1 <= maxModelMessages {
			start, bestLocal = i, local
		}
	}
	messages := slices.Clone(background)
	for _, turn := range recent[start:] {
		messages = append(messages, turn.messages...)
	}
	return append(messages, bestLocal...), start, bestLocal
}

type turnSummarizer struct {
	db       transactionalDatabase
	client   *runtimeClient
	turn     *turn
	input    contextInput
	budget   modelBudget
	revision int64
	deferred bool
}

func (t historyTurn) summaryTranscript() []message {
	// The final user message and the answer are the conversation itself.
	// Document excerpts are indexed separately and can be retrieved again by source.
	evidenceEnd := len(t.messages) - 1
	if evidenceEnd >= 0 && t.messages[evidenceEnd].Role == "assistant" {
		evidenceEnd--
	}
	var transcript []message
	for i := 0; i < evidenceEnd; i++ {
		data, ok := strings.CutPrefix(t.messages[i].Content, attachmentContextPrefix)
		if !ok || t.messages[i].Role != "user" {
			continue
		}
		var excerpts []documentExcerpt
		if json.Unmarshal([]byte(data), &excerpts) != nil || !slices.ContainsFunc(excerpts, func(excerpt documentExcerpt) bool {
			return excerpt.Text != ""
		}) {
			continue
		}
		for i := range excerpts {
			excerpts[i].Text = ""
			if excerpts[i].Location != nil {
				excerpts[i].Location.Cells = nil
			}
		}
		sources, _ := marshalJSON(excerpts)
		if transcript == nil {
			transcript = slices.Clone(t.messages)
		}
		transcript[i].Content = "Attachment sources consulted in this turn:\n" + string(sources)
	}
	if transcript == nil {
		return t.messages
	}
	return transcript
}

func (s turnSummarizer) request(previous json.RawMessage, messages []message) summaryInput {
	data, _ := marshalJSON(object{"previousSummary": previous, "transcript": messages})
	return summaryInput{s.input, string(data), s.budget.summaryOutput()}
}

func structuredSummary(text string) (json.RawMessage, error) {
	var entries map[string][]string
	if len(text) > 16<<10 || json.Unmarshal([]byte(text), &entries) != nil || len(entries) != 5 {
		return nil, errors.New("invalid structured summary")
	}
	for _, key := range []string{"goals", "constraints", "facts", "decisions", "todos"} {
		if entries[key] == nil {
			return nil, errors.New("incomplete structured summary")
		}
	}
	return marshalJSON(entries)
}

func (s turnSummarizer) generate(ctx context.Context, input summaryInput) (json.RawMessage, error) {
	if !s.budget.summaryFits(input) || !minimumSummaryInput(s.budget, input) {
		return nil, summaryTooLarge
	}
	if s.deferred {
		current, err := readSummary(ctx, s.db, s.turn.conversationID)
		if err != nil {
			return nil, err
		}
		if current.Revision != s.revision {
			return nil, contextEvidenceChanged
		}
	} else if err := recordContextDependencies(ctx, s.db, s.turn, s.revision, true, nil); err != nil {
		return nil, err
	}
	var result struct{ Summary string }
	if err := s.client.postJSON(ctx, "/internal/v1/llm/summary", s.turn.requestID, input, &result); err != nil {
		return nil, err
	}
	content, err := structuredSummary(result.Summary)
	if err != nil {
		return nil, err
	}
	// Keep the result small enough to be merged again on this model.
	if !s.budget.summaryFits(s.request(content, []message{{"user", "Continuation."}})) {
		return nil, summaryTooLarge
	}
	return content, nil
}

func (s turnSummarizer) save(ctx context.Context, summary conversationSummary) error {
	_, err := transaction(ctx, s.db, pgx.TxOptions{}, func(tx pgx.Tx) (struct{}, error) {
		if err := lockContextEvidence(ctx, tx, s.turn.conversationID); err != nil {
			return struct{}{}, err
		}
		if !s.deferred {
			active, err := lockGenerating(ctx, tx, s.turn)
			if err != nil {
				return struct{}{}, err
			}
			if !active {
				return struct{}{}, generationInterrupted
			}
		}
		var revision int64
		if err := tx.QueryRow(ctx, `SELECT context_revision FROM conversations WHERE id=$1`, s.turn.conversationID).Scan(&revision); err != nil {
			return struct{}{}, err
		}
		if revision != summary.Revision {
			return struct{}{}, contextEvidenceChanged
		}
		_, err := tx.Exec(ctx, `INSERT INTO conversation_context_summaries
			(conversation_id,through_position,through_message_id,summary,prompt_version,model_id,upstream_model,config_version_id)
			VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (conversation_id) DO UPDATE SET
			through_position=EXCLUDED.through_position, through_message_id=EXCLUDED.through_message_id,
			summary=EXCLUDED.summary, prompt_version=EXCLUDED.prompt_version, model_id=EXCLUDED.model_id,
			upstream_model=EXCLUDED.upstream_model, config_version_id=EXCLUDED.config_version_id, updated_at=clock_timestamp()
			WHERE conversation_context_summaries.through_position<EXCLUDED.through_position
				OR (NOT $9 AND conversation_context_summaries.through_position=EXCLUDED.through_position)`,
			s.turn.conversationID, summary.Through, summary.MessageID, summary.Content,
			s.input.PromptVersion, s.input.ModelID, s.budget.UpstreamModel, s.input.Version, s.deferred)
		return struct{}{}, err
	})
	return err
}

func (s turnSummarizer) summarizeLargeTurn(ctx context.Context, previous json.RawMessage, turn historyTurn) (json.RawMessage, error) {
	for _, m := range turn.messages {
		runes := []rune(m.Content)
		for len(runes) > 0 {
			if err := ctx.Err(); err != nil {
				return nil, err
			}
			size := min(len(runes), runtimeBodyLimit/2)
			input := s.request(previous, []message{{m.Role, string(runes[:size])}})
			for size > 1 && !s.budget.summaryFits(input) {
				size /= 2
				input = s.request(previous, []message{{m.Role, string(runes[:size])}})
			}
			var err error
			previous, err = s.generate(ctx, input)
			if err != nil {
				return nil, err
			}
			runes = runes[size:]
		}
	}
	return previous, nil
}

func (s turnSummarizer) cover(ctx context.Context, summary conversationSummary, before int64) (conversationSummary, error) {
	for ctx.Err() == nil {
		pending, _, err := readHistoryTurns(ctx, s.db, s.turn.conversationID, summary.Through, before, 16, internalContextBodyLimit, false)
		if err != nil || len(pending) == 0 {
			return summary, err
		}
		var messages []message
		count := 0
		for i := range pending {
			pending[i].messages = pending[i].summaryTranscript()
			candidate := append(messages, pending[i].messages...)
			if !s.budget.summaryFits(s.request(summary.Content, candidate)) {
				break
			}
			messages = candidate
			count++
		}
		var content json.RawMessage
		if count == 0 {
			count = 1
			content, err = s.summarizeLargeTurn(ctx, summary.Content, pending[0])
		} else {
			content, err = s.generate(ctx, s.request(summary.Content, messages))
		}
		if err != nil {
			return summary, err
		}
		last := pending[count-1]
		next := conversationSummary{last.last, last.lastID, content, summary.Revision}
		if err := s.save(ctx, next); err != nil {
			return summary, err
		}
		summary = next
		// A deferred job advances one batch while holding the per-conversation lock.
		// A foreground compaction can cover the requested history within its shared deadline.
		if s.deferred {
			return summary, nil
		}
	}
	return summary, ctx.Err()
}

type deferredCompression struct {
	pool       *pgxpool.Pool
	summarizer turnSummarizer
	summary    conversationSummary
	before     int64
	deadline   time.Time
}

func (job deferredCompression) run(parent context.Context) {
	s := job.summarizer
	settings := timeouts.Current()
	deadline := job.deadline
	if deadline.IsZero() {
		deadline = time.Now().Add(settings.Standard)
	}
	ctx, stop := context.WithDeadline(parent, deadline)
	defer stop()
	var locked bool
	conn, err := job.pool.Acquire(ctx)
	if err != nil {
		return
	}
	defer conn.Release()
	key := "context-compaction:" + s.turn.conversationID
	if err := conn.QueryRow(ctx, "SELECT pg_try_advisory_lock(hashtextextended($1,0))", key).Scan(&locked); err != nil || !locked {
		return
	}
	defer func() {
		release, stop := context.WithTimeout(context.WithoutCancel(parent), settings.Control)
		defer stop()
		if _, err := conn.Exec(release, "SELECT pg_advisory_unlock(hashtextextended($1,0))", key); err != nil {
			_ = conn.Conn().Close(release)
		}
	}()
	var completed bool
	err = conn.QueryRow(ctx, "SELECT status='completed' AND NOT skill_evidence_invalid FROM conversation_turns WHERE id=$1", s.turn.TurnID).Scan(&completed)
	if err != nil || !completed {
		return
	}
	current, err := readSummary(ctx, conn, s.turn.conversationID)
	if err != nil || current.Revision != job.summary.Revision || current.Through != job.summary.Through {
		return
	}
	s.db = conn
	next, err := s.cover(ctx, current, job.before)
	writeCtx, writeStop := context.WithTimeout(context.WithoutCancel(parent), settings.Control)
	defer writeStop()
	status := "unchanged"
	if err != nil {
		status = "fallback"
		log.Printf("deferred context summary request_id=%s turn_id=%s failed (%T)", s.turn.requestID, s.turn.TurnID, err)
	} else if next.Through > current.Through {
		status = "updated"
	}
	_, err = conn.Exec(writeCtx, `UPDATE conversation_turns SET context_budget=context_budget || jsonb_build_object(
		'deferredSummaryStatus',$2::text,'compressionAttemptBase',$3::bigint,
		'deferredSummaryThrough',$4::bigint,'compressionRevision',$5::bigint,'compressionFinishedAt',clock_timestamp())
		WHERE id=$1 AND status='completed'`, s.turn.TurnID, status, current.Through, next.Through, current.Revision)
	if err != nil {
		log.Printf("deferred context summary trace request_id=%s turn_id=%s failed (%T)", s.turn.requestID, s.turn.TurnID, err)
	}
}

func summaryCoolingDown(ctx context.Context, db database, t *turn, summary conversationSummary) (bool, error) {
	var waiting bool
	settings := timeouts.Current()
	err := db.QueryRow(ctx, `SELECT COALESCE((
		SELECT (context_budget->>'compressionFinishedAt')::timestamptz >
			clock_timestamp()-make_interval(secs=>$3::float8)
		FROM conversation_turns
		WHERE conversation_id=$1 AND model_id=$2 AND prompt_version=$5
		  AND config_version_id IS NOT DISTINCT FROM $6::text
		  AND context_budget @> jsonb_build_object('compressionAttemptBase',$4::bigint,'compressionRevision',$7::bigint)
		  AND (context_budget->>'deferredSummaryStatus'='fallback' OR context_budget->>'summaryStatus'='fallback')
		ORDER BY queued_at DESC LIMIT 1
	), false)`, t.conversationID, t.modelID, settings.Standard.Seconds(), summary.Through, t.promptVersion, t.version, summary.Revision).Scan(&waiting)
	return waiting, err
}

func buildTurnContext(ctx context.Context, db *pgxpool.Pool, client *runtimeClient, t *turn, storage *objectStorage) (input chatInput, resultErr error) {
	input.contextInput = contextInput{t.modelID, t.version, t.promptVersion}
	input.ConversationID = t.conversationID
	input.Preferences = t.preferences
	budget, err := client.budget(ctx, t.requestID, input)
	if err != nil {
		return input, err
	}
	// Queued turns can predate automatic capability detection. Keep their saved
	// settings for history and idempotency, and send only compatible parameters.
	if budget.Thinking.supports(t.thinkingMode, "") && t.thinkingMode != "default" {
		input.ThinkingMode = t.thinkingMode
	}
	if budget.Thinking.supports(input.ThinkingMode, t.thinkingEffort) {
		input.ThinkingEffort = t.thinkingEffort
	}
	summary, err := readSummary(ctx, db, t.conversationID)
	if err != nil {
		return input, err
	}
	question := message{Role: "user"}
	var position int64
	err = db.QueryRow(ctx, "SELECT position,content FROM conversation_messages WHERE id=$1", t.UserID).Scan(&position, &question.Content)
	if err != nil {
		return input, err
	}
	if _, found := slashSkillArgs(question.Content); t.requestedSkill != "" && found {
		catalog, err := (turnExecution{db: db, client: client, turn: t}).skillCatalog(ctx)
		if err != nil {
			return input, err
		}
		for _, skill := range catalog {
			if skill.ID == t.requestedSkill {
				question.Content = skillCommandRequest(question.Content, skill.Name, skill.ID)
				break
			}
		}
		if question.Content == "" {
			return input, conversationInvalid
		}
	}
	project, err := readProjectTurnContext(ctx, db, t, question.Content)
	if err != nil {
		return input, err
	}
	if t.localWorkspace != nil {
		project.instructions = t.localWorkspace.Instructions
	}
	if project.instructions != "" {
		input.ProjectInstructions = projectInstructionPrefix + project.instructions
		budget.SystemPrompt += "\n\n" + input.ProjectInstructions
	}
	input.Messages = []message{question}
	summaryStatus := "unchanged"
	var compressionBase *int64
	compressionBefore, attachmentTokens, webTokens, historyTokens := 0, 0, 0, 0
	modelOutputReserve := budget.OutputReserve
	baseTokens := budget.inputTokens(nil)
	defer func() {
		imageTokens := input.imageTokens()
		input.agentBudget = budget
		input.agentBudget.OutputReserve = modelOutputReserve
		input.billingInput, input.billingOutput = meteredInputBound(budget, input.Messages)+imageTokens, budget.OutputReserve
		trace := object{"contextWindow": budget.ContextWindow, "inputLimit": budget.inputLimit(),
			"outputReserve": budget.OutputReserve, "inputTokensEstimate": budget.inputTokens(input.Messages) + imageTokens,
			"messageCount": len(input.Messages) + 1, "tokenizer": budget.Tokenizer, "upstreamModel": budget.UpstreamModel,
			"minimumInputTokens": budget.MinimumInput, "minimumInputScope": budget.MinimumInputScope,
			"summaryStatus": summaryStatus, "baseTokens": baseTokens, "historyTokens": historyTokens,
			"attachmentTokens": attachmentTokens + imageTokens, "webTokens": webTokens}
		if compressionBefore > 0 {
			trace["compressionBeforeTokens"] = compressionBefore
		}
		if compressionBase != nil && summaryStatus == "fallback" {
			trace["compressionAttemptBase"], trace["compressionFinishedAt"] = *compressionBase, time.Now()
			trace["compressionRevision"] = summary.Revision
		}
		if summary.MessageID != "" {
			trace["summaryThroughMessageId"], trace["summaryThroughPosition"] = summary.MessageID, summary.Through
		}
		_, err := db.Exec(ctx, "UPDATE conversation_turns SET context_budget=$2 WHERE id=$1 AND status='generating'", t.TurnID, trace)
		if resultErr == nil && err != nil {
			resultErr = err
		}
	}()
	if !budget.fits(input) {
		return input, contextTooLarge
	}
	if t.localWorkspace != nil && t.localWorkspace.BrowserPage != nil {
		addLocalBrowserPageEvidence(budget, &input, summaryBackground(summary), t.localWorkspace.BrowserPage)
	}
	execution := turnExecution{db: db, client: client, turn: t}
	ctx = context.WithValue(ctx, skillRevisionKey{}, summary.Revision)
	if err := execution.runHarness(ctx, storage, budget, &input, question, position, summaryBackground(summary)); err != nil {
		return input, err
	}
	if input.quotedMessage {
		return input, recordContextDependencies(ctx, db, t, summary.Revision, false, input.reusedAttachmentIDs)
	}
	if t.clarification != nil || t.mcpPlan != nil {
		return input, nil
	}
	input.agentAnswerSkill = input.SkillInstructions
	configureExportAnswer(t, &input)
	if input.SkillInstructions != "" {
		budget.SystemPrompt += "\n\n" + input.SkillInstructions
		baseTokens = budget.inputTokens(nil)
	}
	auxiliaryBudget := budget
	budget = budget.forAnswer(input)
	current := input.Messages
	for _, m := range current[:len(current)-1] {
		switch {
		case isWebContextMessage(m.Content), strings.HasPrefix(m.Content, localBrowserContextPrefix):
			webTokens += budget.messageTokens(m)
		case strings.HasPrefix(m.Content, attachmentContextPrefix), strings.HasPrefix(m.Content, attachmentCoveragePrefix), strings.HasPrefix(m.Content, visionContextPrefix), strings.HasPrefix(m.Content, toolContextPrefix):
			attachmentTokens += budget.messageTokens(m)
		default:
			baseTokens += budget.messageTokens(m)
		}
	}
	if input.skillLocalOnly {
		input.turnMessages = input.Messages
		switch {
		case !budget.fits(input):
			return input, summaryTooLarge
		case !budget.minimumMet(input.Messages):
			return input, inputTooShort
		}
		budget.applyWebEvidenceThinking(&input)
		return input, recordContextDependencies(ctx, db, t, summary.Revision, false, input.reusedAttachmentIDs)
	}
	recent, hasOlder, err := readHistoryTurns(ctx, db, t.conversationID, summary.Through, position, maxModelMessages/2+1, internalContextBodyLimit, true)
	if err != nil {
		return input, err
	}
	slices.Reverse(recent)
	var start int
	input.Messages, start, input.turnMessages = selectRecent(budget, input, summary, recent, current, budget.inputLimit())
	needsSummary := hasOlder || start > 0
	if needsSummary || !budget.fits(input) {
		compressionBefore = budget.inputTokens(append(summaryBackground(summary), current...)) + input.imageTokens()
		for _, turn := range recent {
			for _, m := range turn.messages {
				compressionBefore += budget.messageTokens(m)
			}
		}
		stage := executionStep{key: "compression", kind: "compression"}
		if err := recordStep(ctx, db, t, stage, "running", "", ""); err != nil {
			return input, err
		}
		finishCompression := func() {
			status, code := "completed", ""
			if summaryStatus == "fallback" {
				status, code = "failed", "CONTEXT_SUMMARY_FALLBACK"
			}
			err := recordStep(ctx, db, t, stage, status, "", code,
				object{"beforeTokens": compressionBefore, "afterTokens": budget.inputTokens(input.Messages) + input.imageTokens()})
			if resultErr == nil && err != nil {
				resultErr = err
			}
		}
		defer finishCompression()
		settings := timeouts.Current()
		compressionDeadline := time.Now().Add(settings.Standard)
		compactCtx, cancel := context.WithTimeout(ctx, min(settings.AuxLLM, settings.Standard))
		defer cancel()
		summarizer := turnSummarizer{db: db, client: client, turn: t, input: input.contextInput, budget: auxiliaryBudget, revision: summary.Revision}
		candidate := input
		candidate.Messages = append(summaryBackground(summary), current...)
		if !budget.fits(candidate) {
			next := summary
			next.Content, err = summarizer.generate(compactCtx, summarizer.request(summary.Content, nil))
			candidate.Messages = append(summaryBackground(next), current...)
			if err == nil && !budget.fits(candidate) {
				err = summaryTooLarge
			}
			if err == nil {
				err = summarizer.save(compactCtx, next)
			}
			if err != nil {
				if errors.Is(err, contextEvidenceChanged) {
					return input, err
				}
				summaryStatus = "fallback"
				return input, summaryTooLarge
			}
			summary, summaryStatus = next, "updated"
		}
		if needsSummary {
			// Leave room for a similarly sized follow-up before the summary needs rewriting.
			currentTokens := budget.inputTokens(current) - budget.inputTokens(nil)
			followUpReserve := min(currentTokens, budget.inputLimit()/3)
			compressionLimit := budget.inputLimit() - auxiliaryBudget.summaryOutput()
			_, start, _ := selectRecent(budget, input, summary, recent, current, compressionLimit-followUpReserve)
			if len(recent) > 0 && start == len(recent) {
				// Keep the newest raw turn when it fits without the optional reserve.
				last := len(recent) - 1
				_, skipped, _ := selectRecent(budget, input, summary, recent[last:], current, compressionLimit)
				start = last + skipped
			}
			before := position
			if start < len(recent) {
				before = recent[start].first
			}
			deferSummary := func(deadline time.Time) {
				summarizer.deferred = true
				input.deferredCompression = &deferredCompression{db, summarizer, summary, before, deadline}
			}
			hasUsableContext := summaryStatus == "unchanged" && budget.fits(input) && budget.minimumMet(input.Messages)
			var coolingDown bool
			if hasUsableContext {
				coolingDown, err = summaryCoolingDown(ctx, db, t, summary)
				if err != nil {
					return input, err
				}
			}
			switch {
			case coolingDown:
				summaryStatus = "backoff"
			case hasUsableContext &&
				(len(input.attachmentLinks) > 0 || len(input.recalledMessageLinks) > 0):
				summaryStatus = "deferred"
				deferSummary(time.Time{})
			default:
				previous := summary.Through
				compressionBase = &previous
				summary, err = summarizer.cover(compactCtx, summary, before)
				if err != nil {
					if errors.Is(err, contextEvidenceChanged) {
						return input, err
					}
					log.Printf("conversation context summary failed for turn %s (%T)", t.TurnID, err)
					summaryStatus = "fallback"
					if hasUsableContext && (errors.Is(err, upstreamTimeout) || errors.Is(err, context.DeadlineExceeded)) && time.Now().Before(compressionDeadline) {
						deferSummary(compressionDeadline)
					}
				} else if summary.Through != previous {
					summaryStatus = "updated"
				}
				for len(recent) != 0 && recent[0].last <= summary.Through {
					recent = recent[1:]
				}
			}
		}
		input.Messages, _, input.turnMessages = selectRecent(budget, input, summary, recent, current, budget.inputLimit())
	}
	history := input.Messages[:len(input.Messages)-len(input.turnMessages)]
	historyTokens = budget.inputTokens(history) - budget.inputTokens(nil)
	// A mixed evidence message can be shortened without being dropped entirely.
	webTokens = 0
	for _, m := range input.turnMessages[:len(input.turnMessages)-1] {
		if isWebContextMessage(m.Content) || strings.HasPrefix(m.Content, localBrowserContextPrefix) {
			webTokens += budget.messageTokens(m)
		}
	}
	if len(current) != len(input.turnMessages) {
		for _, m := range current[:len(current)-1] {
			if (strings.HasPrefix(m.Content, attachmentContextPrefix) || strings.HasPrefix(m.Content, visionContextPrefix)) &&
				!slices.Contains(input.turnMessages, m) {
				attachmentTokens -= budget.messageTokens(m)
			}
		}
	}
	project.addEvidence(budget, &input)
	budget.applyWebEvidenceThinking(&input)
	if !budget.fits(input) {
		return input, summaryTooLarge
	}
	if !budget.minimumMet(input.Messages) {
		return input, inputTooShort
	}
	var revision int64
	if err := db.QueryRow(ctx, `SELECT context_revision FROM conversations WHERE id=$1`, t.conversationID).Scan(&revision); err != nil {
		return input, err
	}
	if revision != summary.Revision {
		return input, contextEvidenceChanged
	}
	return input, recordContextDependencies(ctx, db, t, summary.Revision, true, input.reusedAttachmentIDs)
}

// Avoid sending a second copy of the same evidence when the retained prefix
// already contains it. A new snapshot or an uncovered passage stays in the turn.
func localTurnMessages(history, current []message) []message {
	local := make([]message, 0, len(current))
	for i, m := range current {
		if i < len(current)-1 {
			switch {
			case isWebContextMessage(m.Content):
				m = omitReplayedWebSources(history, m)
				if m.Content == "" {
					continue
				}
			case strings.HasPrefix(m.Content, attachmentContextPrefix), strings.HasPrefix(m.Content, visionContextPrefix):
				if slices.Contains(history, m) {
					continue
				}
			}
		}
		local = append(local, m)
	}
	return local
}

func omitReplayedWebSources(history []message, current message) message {
	var requested []webEvidence
	rawCurrent, ok := cutWebContextPayload(current.Content)
	if !ok || json.Unmarshal([]byte(rawCurrent), &requested) != nil || len(requested) == 0 {
		return current
	}
	var submitted []webEvidence
	for _, previous := range history {
		if data, ok := cutWebContextPayload(previous.Content); ok {
			var sources []webEvidence
			if json.Unmarshal([]byte(data), &sources) == nil {
				submitted = append(submitted, sources...)
			}
		}
	}
	changed := false
	remaining := make([]webEvidence, 0, len(requested))
	for _, source := range requested {
		if source.CitationURL == "" || source.Text == "" {
			remaining = append(remaining, source)
			continue
		}
		covered := func(part webEvidence) bool {
			return slices.ContainsFunc(submitted, func(prior webEvidence) bool {
				return prior.CitationURL == part.CitationURL && prior.Kind == part.Kind && webPassagesCovered(prior, part)
			})
		}
		if covered(source) {
			changed = true
			continue
		}
		if source.Excerpted {
			passages := strings.Split(source.Text, webPassageSeparator)
			uncovered := slices.DeleteFunc(passages, func(text string) bool {
				part := source
				part.Text = text
				return covered(part)
			})
			if len(uncovered) < len(passages) {
				changed = true
				if len(uncovered) == 0 {
					continue
				}
				source.Text = strings.Join(uncovered, webPassageSeparator)
			}
		}
		remaining = append(remaining, source)
	}
	if !changed {
		return current
	}
	if len(remaining) == 0 {
		return message{}
	}
	payload, _ := marshalJSON(remaining)
	current.Content = webContextPrefix + string(payload)
	return current
}

func webPassagesCovered(prior, requested webEvidence) bool {
	if prior.Text == requested.Text {
		return true
	}
	available := []string{prior.Text}
	if prior.Excerpted {
		available = strings.Split(prior.Text, webPassageSeparator)
	}
	needed := []string{requested.Text}
	if requested.Excerpted {
		needed = strings.Split(requested.Text, webPassageSeparator)
	}
	return !slices.ContainsFunc(needed, func(part string) bool {
		return part == "" || !slices.ContainsFunc(available, func(have string) bool { return strings.Contains(have, part) })
	})
}
