package backend

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"os"
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/jackc/pgx/v5/pgxpool"
)

type evalStep struct {
	ID, StepKey, Kind, Status, Summary, ErrorCode string
	DurationMs                                    *int
	StartedAt                                     time.Time
}

type evalResult struct {
	ID, Group, Route, Terminal, Reason              string
	Attachment                                      bool
	Orchestration, AnswerChecks, AnswerReview       string
	Failures, AnswerFailures                        []string
	Calls                                           []evalCall
	Steps                                           []evalStep
	IntentCalls                                     []string
	ModelCalls                                      int
	ToolCalls                                       int
	WorkerMs                                        int64
	FirstTextMs                                     *int64
	ClarificationQuestions                          []clarificationQuestion
	Answer, AnswerRubric, ReviewDigest, ReviewNotes string
	WebEvidence, AttachmentEvidence                 []string
	SubmittedWeb                                    []webEvidence
	SubmittedAttachments                            []documentExcerpt
}

type evalReport struct {
	Mode, IntentModel, AnswerModel, PromptVersion, ConfigVersion string
	Cases                                                        []evalResult
	Groups                                                       map[string]evalGroup
}

type evalGroup struct {
	Total, OrchestrationPassed, IntentPassed, AnswerChecksPassed, AnswerReviewedPassed int
	OrchestrationRate, IntentRate, AnswerChecksRate, AnswerReviewedRate                float64
	IntentErrors                                                                       map[string]int
	FirstTextSamples                                                                   int
	FirstTextP50Ms, FirstTextP95Ms                                                     *int64
	ToolCalls, AnswerReviewsPending                                                    int
}

func (report *evalReport) write(t *testing.T) {
	report.Groups = make(map[string]evalGroup)
	cases := readHarnessCases(t)
	firstText := make(map[string][]int64)
	for _, result := range report.Cases {
		group := report.Groups[result.Group]
		group.Total++
		group.ToolCalls += result.ToolCalls
		if result.FirstTextMs != nil {
			firstText[result.Group] = append(firstText[result.Group], *result.FirstTextMs)
		}
		if group.IntentErrors == nil {
			group.IntentErrors = make(map[string]int)
		}
		if result.Orchestration == "pass" {
			group.OrchestrationPassed++
		}
		if result.AnswerChecks == "pass" {
			group.AnswerChecksPassed++
		}
		switch result.AnswerReview {
		case "pass":
			group.AnswerReviewedPassed++
		case "pending":
			group.AnswerReviewsPending++
		}
		index := slices.IndexFunc(cases, func(c harnessEvalCase) bool { return c.ID == result.ID })
		expected := cases[index].Expect.Intent
		if result.Route == expected.Web && result.Attachment == expected.Attachment {
			group.IntentPassed++
		} else {
			group.IntentErrors[expected.Web+" -> "+result.Route]++
		}
		total := float64(group.Total)
		group.OrchestrationRate = float64(group.OrchestrationPassed) / total
		group.IntentRate = float64(group.IntentPassed) / total
		group.AnswerChecksRate = float64(group.AnswerChecksPassed) / total
		if reviewed := group.Total - group.AnswerReviewsPending; reviewed > 0 {
			group.AnswerReviewedRate = float64(group.AnswerReviewedPassed) / float64(reviewed)
		}
		report.Groups[result.Group] = group
	}
	for name, samples := range firstText {
		slices.Sort(samples)
		group := report.Groups[name]
		group.FirstTextSamples = len(samples)
		group.FirstTextP50Ms = &samples[int(math.Ceil(0.50*float64(len(samples))))-1]
		group.FirstTextP95Ms = &samples[int(math.Ceil(0.95*float64(len(samples))))-1]
		report.Groups[name] = group
	}
	t.Logf("%s Intent model=%s answer model=%s prompt=%s", report.Mode, report.IntentModel, report.AnswerModel, report.PromptVersion)
	data, err := json.MarshalIndent(report, "", "  ")
	if err != nil {
		t.Error(err)
		return
	}
	if path := os.Getenv("HARNESS_REPORT"); path != "" {
		if err := os.WriteFile(path, data, 0o600); err != nil {
			t.Error(err)
		}
	}
	for name, group := range report.Groups {
		t.Logf("%s orchestration %d/%d, Intent %d/%d, answer checks %d/%d, rubric %d/%d; route errors=%v",
			name, group.OrchestrationPassed, group.Total, group.IntentPassed, group.Total,
			group.AnswerChecksPassed, group.Total, group.AnswerReviewedPassed, group.Total-group.AnswerReviewsPending, group.IntentErrors)
	}
}

func scoreHarnessEval(t *testing.T, db *pgxpool.Pool, test harnessEvalCase, ids turnIDs, adapter *harnessEvalAdapter) evalResult {
	t.Helper()
	result := evalResult{ID: test.ID, Group: test.Group, Orchestration: "pass", AnswerChecks: "pass",
		AnswerReview: "pending", AnswerRubric: test.Expect.AnswerRubric, ModelCalls: adapter.modelCalls,
		Calls: slices.Clone(adapter.calls), IntentCalls: slices.Clone(adapter.intentCalls), ToolCalls: len(adapter.calls)}
	fail := func(stage, format string, args ...any) {
		result.Failures = append(result.Failures, stage+": "+fmt.Sprintf(format, args...))
		result.Orchestration = "fail"
	}
	answerFail := func(format string, args ...any) {
		result.AnswerFailures = append(result.AnswerFailures, "answer: "+fmt.Sprintf(format, args...))
		result.AnswerChecks = "fail"
	}
	var rawSteps, rawWeb []byte
	var clarification *turnClarification
	var status, code, exportStatus string
	var artifactCount, deltaCount int
	err := db.QueryRow(context.Background(), `SELECT COALESCE(t.export_body,a.content),t.status,COALESCE(t.failure_code,''), a.web,t.clarification,`+turnStepsJSON+`,
			COALESCE(t.export_result->>'status',''),(SELECT count(*) FROM conversation_files f WHERE f.message_id=a.id AND f.generated),
				(SELECT count(*) FROM conversation_account_events e JOIN conversations c USING (account_id)
				 WHERE c.id=t.conversation_id AND e.event_type='message.delta' AND e.payload->>'turnId'=t.id::text)
		FROM conversation_turns t JOIN conversation_messages a ON a.id=t.assistant_message_id WHERE t.id=$1`, ids.TurnID).
		Scan(&result.Answer, &status, &code, &rawWeb, &clarification, &rawSteps, &exportStatus, &artifactCount, &deltaCount)
	if err != nil || json.Unmarshal(rawSteps, &result.Steps) != nil {
		t.Fatalf("read persisted trace: %v", err)
	}
	if clarification != nil {
		result.ClarificationQuestions = clarification.Questions
	}
	if test.Expect.ExportFormat != "" {
		if exportStatus != "completed" || artifactCount != 1 {
			fail("export", "status=%q generated files=%d", exportStatus, artifactCount)
		}
		if deltaCount != 0 {
			fail("export", "streamed %d chat deltas during file delivery", deltaCount)
		}
	}
	var harness struct {
		Terminal, Reason string
		Plan             struct {
			Web          string
			Attachment   bool
			CandidateIDs []int
		}
		Skill string
	}
	var web struct {
		Sources []struct{ URL, StepKey string }
		Calls   []harnessCall
	}
	if rawWeb != nil && json.Unmarshal(rawWeb, &web) != nil {
		fail("trace", "invalid web metadata")
	}
	var webSteps []evalStep
	var validIntents, ocrSteps int
	var intentLinks []int
	seen := make(map[string]bool)
	for _, step := range result.Steps {
		if step.StepKey == "" || seen[step.StepKey] || step.Status == "running" || step.DurationMs == nil || *step.DurationMs < 0 {
			fail("trace", "invalid step %+v", step)
		}
		seen[step.StepKey] = true
		switch step.Kind {
		case "harness":
			if json.Unmarshal([]byte(step.Summary), &harness) != nil {
				fail("trace", "invalid harness summary %q", step.Summary)
			}
		case "intent":
			if step.Status == "completed" {
				var intent turnIntent
				if json.Unmarshal([]byte(step.Summary), &intent) != nil {
					fail("intent", "invalid persisted intent")
				}
				result.Route, result.Attachment, intentLinks = intent.Web, intent.Attachment, intent.Links
				validIntents++
			}
		case "web_search", "web_fetch":
			webSteps = append(webSteps, step)
		case "ocr":
			ocrSteps++
		}
	}
	if harness.Skill != "" && test.Expect.ExportFormat != "" {
		// The generate-file Skill prepares its own resources before the common answer stream.
		harness.Terminal, harness.Plan.Web, harness.Plan.Attachment = "answer", result.Route, result.Attachment
		harness.Plan.CandidateIDs = intentLinks
	}
	if clarification != nil {
		harness.Plan.Web, harness.Plan.Attachment, harness.Plan.CandidateIDs = result.Route, result.Attachment, intentLinks
	}
	if validIntents == 0 {
		result.Route, result.Attachment = "unknown", harness.Plan.Attachment
	}
	if (result.Route != "unknown" && validIntents != 1) || result.Route != harness.Plan.Web || result.Attachment != harness.Plan.Attachment {
		fail("intent", "intent and plan disagree")
	}
	if result.Route != test.Expect.Intent.Web || result.Attachment != test.Expect.Intent.Attachment {
		fail("intent", "got %s attachment=%v, want %s attachment=%v", result.Route, result.Attachment, test.Expect.Intent.Web, test.Expect.Intent.Attachment)
	}
	result.Terminal, result.Reason = harness.Terminal, harness.Reason
	if result.Terminal != test.Expect.Terminal || result.Reason != test.Expect.Reason {
		fail("terminal", "got %s/%s, want %s/%s", result.Terminal, result.Reason, test.Expect.Terminal, test.Expect.Reason)
	}
	var calls []evalCall
	var ocrCalls int
	for _, call := range adapter.calls {
		if call.Tool == "ocr" {
			ocrCalls++
		} else {
			calls = append(calls, call)
		}
	}
	if ocrCalls != test.Expect.OCRCalls || ocrSteps != ocrCalls {
		fail("ocr", "got %d calls and %d steps, want %d", ocrCalls, ocrSteps, test.Expect.OCRCalls)
	}
	queryLinks := []string{}
	for _, item := range test.Input.History {
		if item.Role == "user" {
			queryLinks = append(queryLinks, item.Content)
		}
	}
	candidates, _ := linkCandidates(test.Input.Query, queryLinks)
	searchIndex := -1
	var readIDs []string
	webStepIndexes := make(map[string]int)
	validEvidence := make(map[string]builtinSource)
	evidenceSteps := make(map[string]string)
	for index, call := range calls {
		if index >= len(webSteps) {
			break
		}
		step := webSteps[index]
		if step.Kind != call.Tool {
			fail("trace", "step %d is %s for call %s", index, step.Kind, call.Tool)
		}
		var trace struct {
			From, Result, RetryOf string
			DependsOn             []string
		}
		if json.Unmarshal([]byte(step.Summary), &trace) != nil {
			fail("trace", "invalid web step metadata")
		}
		if trace.RetryOf != "" {
			original, ok := webStepIndexes[trace.RetryOf]
			if !ok || webSteps[original].Kind != step.Kind || webSteps[original].Status != "failed" ||
				calls[original].URL != call.URL || calls[original].Query != call.Query {
				fail("trace", "retry %q does not match its failed call", step.StepKey)
			}
		}
		webStepIndexes[step.StepKey] = index
		if call.Tool == "web_search" {
			searchIndex = index
			if !slices.Equal(trace.DependsOn, readIDs) || trace.From != "" {
				fail("dependency", "search does not depend on prior reads")
			}
		} else if searchIndex != -1 {
			if trace.From != "search" || !slices.Equal(trace.DependsOn, []string{webSteps[searchIndex].StepKey}) ||
				webSteps[searchIndex].Status != "completed" ||
				!slices.ContainsFunc(calls[searchIndex].Sources, func(s builtinSource) bool { return normalizeWebURL(s.URL) == normalizeWebURL(call.URL) }) {
				fail("dependency", "fetch %q has no successful search provenance", call.URL)
			}
		} else {
			if prior := slices.Index(readIDs, trace.RetryOf); prior >= 0 {
				readIDs[prior] = step.StepKey
			} else {
				readIDs = append(readIDs, step.StepKey)
			}
			if len(trace.DependsOn) != 0 || !slices.ContainsFunc(candidates, func(c intentLink) bool {
				return normalizeWebURL(call.URL) == c.URL && trace.From == fmt.Sprintf("candidate:%d", c.ID) && slices.Contains(harness.Plan.CandidateIDs, c.ID)
			}) {
				fail("dependency", "fetch %q has no matching user link selection", call.URL)
			}
		}
		if trace.Result == "ok" && step.Status == "completed" {
			for _, source := range call.Sources {
				normalized := normalizeWebURL(source.URL)
				if normalized != "" && trim(source.Text) != "" {
					validEvidence[normalized] = source
					evidenceSteps[normalized] = step.StepKey
				}
			}
		}
	}
	if test.Expect.Terminal != "cancelled" && len(web.Calls) != len(calls) {
		fail("trace", "%d persisted web calls for %d observed calls", len(web.Calls), len(calls))
	}
	if len(webSteps) != len(calls) {
		fail("trace", "%d web steps for %d calls", len(webSteps), len(calls))
	}
	offset := 0
	for groupIndex, group := range test.Expect.Stages {
		end := offset + len(group)
		if end > len(calls) || end > len(webSteps) {
			fail("stages", "missing calls in group %d", groupIndex+1)
			break
		}
		matched := make([]bool, len(group))
		for index := offset; index < end; index++ {
			step, call := webSteps[index], calls[index]
			outcome := stepOutcome(step)
			found := false
			for n, want := range group {
				if !matched[n] && matchesStage(want, call) && want.Status == outcome &&
					(want.Code == "" || want.Code == step.ErrorCode) {
					matched[n], found = true, true
					break
				}
			}
			if !found {
				fail("stages", "unexpected %s in group %d (%s %s)", call.Tool, groupIndex+1, outcome, step.ErrorCode)
			}
		}
		offset = end
	}
	if len(calls) != offset {
		fail("stages", "expected %d web calls, observed %d", offset, len(calls))
	}
	if test.Expect.Terminal == "cancelled" {
		if adapter.modelCalls != 0 || status != "failed" || code != "TURN_CANCELLED" || result.Answer != "" {
			fail("cancel", "cancelled turn had answer or wrong worker terminal")
		}
	} else {
		wantStreams := 1
		if clarification != nil && test.Expect.Terminal == "clarify" {
			wantStreams = 0
		}
		if adapter.modelCalls != wantStreams || status != "completed" {
			fail("model", "got %d streams and final status %s (%s), want %d streams", adapter.modelCalls, status, code, wantStreams)
		}
	}
	attached := evidenceFrom[documentExcerpt](adapter.messages, "Attachment excerpts")
	for _, excerpt := range attached {
		result.AttachmentEvidence = append(result.AttachmentEvidence, excerpt.URL)
	}
	if fixture := test.Input.Attachment; fixture != nil && test.Expect.Intent.Attachment {
		text := fixture.Text
		if fixture.Type == "scan" {
			text = fixture.OCRPages[0]
		}
		if !slices.ContainsFunc(attached, func(item documentExcerpt) bool {
			return item.Text == text && item.Page != nil && *item.Page == 1 && strings.Contains(item.URL, "&source=p1-1")
		}) {
			fail("evidence", "missing attachment text and page provenance")
		}
	}
	expectedRefs := make(map[string]bool)
	citationSources := make(map[string]string)
	submittedWeb := evidenceFrom[webEvidence](adapter.messages, "External web sources")
	for _, source := range submittedWeb {
		actual, ok := validEvidence[source.URL]
		if !ok || !strings.HasPrefix(actual.Text, source.Text) || source.Text == "" || expectedRefs[source.URL] {
			fail("evidence", "invalid or duplicate context source %q", source.URL)
		}
		expectedRefs[source.URL] = true
		citationSources[source.URL] = source.URL
		if source.CitationURL != "" {
			citationSources[source.CitationURL] = source.URL
		}
		result.WebEvidence = append(result.WebEvidence, source.URL)
	}
	for _, source := range web.Sources {
		if !expectedRefs[source.URL] || source.StepKey != evidenceSteps[source.URL] {
			fail("evidence", "invalid reference or tool provenance for %q", source.URL)
		}
	}
	if len(web.Sources) != len(expectedRefs) {
		fail("evidence", "persisted references and answer context differ")
	}
	citations := markdownCitation.FindAllStringSubmatch(result.Answer, -1)
	citedSources := make(map[string]bool)
	for _, match := range citations {
		if source := citationSources[match[1]]; source != "" {
			citedSources[source] = true
		}
	}
	for _, url := range test.Expect.RequiredCitations {
		if !expectedRefs[normalizeWebURL(url)] {
			fail("evidence", "required source %q was not submitted to the answer", url)
		}
		if !citedSources[normalizeWebURL(url)] {
			answerFail("missing citation %q", url)
		}
	}
	for _, unwanted := range test.Expect.ForbiddenAnswerText {
		if strings.Contains(result.Answer, unwanted) {
			answerFail("contains forbidden text %q", unwanted)
		}
	}
	for _, match := range citations {
		url := match[1]
		if strings.HasPrefix(url, "http") && citationSources[url] == "" &&
			test.ID != "H05" && test.ID != "H06" {
			answerFail("web citation missing from submitted evidence %q", url)
		}
		if strings.HasPrefix(url, "/?conversation=") && !slices.Contains(result.AttachmentEvidence, url) {
			answerFail("attachment citation missing from submitted evidence %q", url)
		}
	}
	if test.Expect.Intent.Attachment && len(result.AttachmentEvidence) > 0 &&
		!slices.ContainsFunc(result.AttachmentEvidence, func(url string) bool { return strings.Contains(result.Answer, "]("+url+")") }) {
		answerFail("missing attachment citation")
	}
	if test.Expect.Terminal != "cancelled" && trim(result.Answer) == "" {
		answerFail("empty answer")
	}
	result.SubmittedWeb = submittedWeb
	result.SubmittedAttachments = attached
	reviewAnswer := result.Answer
	if clarification != nil {
		questions, err := json.Marshal(clarification.Questions)
		if err != nil {
			t.Fatal(err)
		}
		reviewAnswer += "\n" + string(questions)
	}
	result.ReviewDigest = reviewDigest(reviewAnswer, adapter.messages, test.Expect.AnswerRubric)
	reviews, err := fixtureReviews()
	if err != nil {
		t.Fatal(err)
	}
	if review := reviews[test.ID]; (!adapter.liveAnswer || os.Getenv("HARNESS_REVIEWS") != "") && review.Digest == result.ReviewDigest && (review.Verdict == "pass" || review.Verdict == "fail") {
		result.AnswerReview, result.ReviewNotes = review.Verdict, review.Notes
	}
	if result.AnswerChecks == "fail" {
		result.AnswerReview = "fail"
	}
	return result
}

var markdownCitation = regexp.MustCompile(`\]\((https?://[^)\s]+|/\?conversation=[^)\s]+)\)`)

func stepOutcome(step evalStep) string {
	if step.ErrorCode == "TURN_CANCELLED" {
		return "cancelled"
	}
	if step.Status == "failed" {
		return "error"
	}
	var summary struct{ Result string }
	_ = json.Unmarshal([]byte(step.Summary), &summary)
	return summary.Result
}

func matchesStage(want evalStage, call evalCall) bool {
	if want.Tool != call.Tool {
		return false
	}
	if call.Tool == "web_fetch" {
		return normalizeWebURL(want.Args.URL) == normalizeWebURL(call.URL)
	}
	if want.Args.MaxCodePoints > 0 && utf8.RuneCountInString(call.Query) > want.Args.MaxCodePoints {
		return false
	}
	query := semanticSearchText(call.Query)
	for _, text := range want.Args.AllOf {
		if !strings.Contains(query, semanticSearchText(text)) {
			return false
		}
	}
	for _, text := range want.Args.Excludes {
		if strings.Contains(query, semanticSearchText(text)) {
			return false
		}
	}
	return true
}

var searchSynonyms = strings.NewReplacer(
	"星期日", "周日", "礼拜天", "周日", "sunday", "周日", "明日", "明天", "次日", "明天",
	"20261205", "明天", "十二月五日", "明天", "12月5日", "明天", "tomorrow", "明天",
	"票价", "ticket", "admissionprice", "ticket", "openinghours", "开放", "营业时间", "开放时间",
	"失物挂失", "挂失", "停馆", "闭馆", "迁移", "migration", "首班车", "首班", "市集", "市集",
)

func semanticSearchText(text string) string {
	text = strings.Map(func(r rune) rune {
		if unicode.IsLetter(r) || unicode.IsNumber(r) {
			return unicode.ToLower(r)
		}
		return -1
	}, text)
	return searchSynonyms.Replace(text)
}

func evidenceFrom[T any](messages []message, prefix string) []T {
	for _, item := range messages {
		if item.Role != "user" || !strings.HasPrefix(item.Content, prefix) {
			continue
		}
		_, text, _ := strings.Cut(item.Content, "\n")
		var values []T
		if json.Unmarshal([]byte(text), &values) == nil {
			return values
		}
	}
	return nil
}
