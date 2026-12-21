package backend

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"golang.org/x/net/publicsuffix"

	"personal-agent/backend-go/internal/skills"
	"personal-agent/backend-go/internal/timeouts"
)

func skillSourceOnly(question string) bool {
	text := strings.ToLower(quotedText.ReplaceAllString(question, ""))
	return noWeb.MatchString(text) || strings.Contains(text, "只根据") || strings.Contains(text, "只用附件") ||
		strings.Contains(text, "只使用附件") || strings.Contains(text, "仅基于") || strings.Contains(text, "仅依赖") ||
		strings.Contains(text, "only use the attached") || strings.Contains(text, "use only the attached") ||
		strings.Contains(text, "based only on")
}

func (h *turnHarness) skillWeb(ctx context.Context, config contextInput, budget modelBudget, question, id string, selection skillSelection, links []intentLink, intent turnIntent, hasFiles bool) error {
	offline := skillSourceOnly(question)
	raw := strings.ToLower(quotedText.ReplaceAllString(question, ""))
	attachmentsOnly := offline && (strings.Contains(raw, "附件") || strings.Contains(raw, "上传") || strings.Contains(raw, "attached") || strings.Contains(raw, "uploaded"))
	indices := selection.Parameters.SourceIDs
	if len(indices) == 0 {
		indices = intent.Links
	}
	var targets []webRead
	for i, link := range links {
		chosen := slices.Contains(indices, i+1)
		if chosen && link.SnapshotID != "" && !attachmentsOnly {
			source, err := readWebSnapshot(h.db.QueryRow(ctx, `SELECT `+snapshotMetadata+`,s.content
				FROM conversation_web_snapshots s WHERE s.conversation_id=$1 AND s.id=$2`, h.turn.conversationID, link.SnapshotID))
			if errors.Is(err, pgx.ErrNoRows) {
				h.reasons = append(h.reasons, "fetch_failed")
				continue
			}
			if err != nil {
				return err
			}
			h.sources = append(h.sources, source)
			if !offline && intent.Web == "refresh_snapshot" && link.Current {
				targets = append(targets, webRead{link.URL, "snapshot:" + link.SnapshotID})
			}
		} else if !offline && link.Current && link.SnapshotID == "" && (chosen || len(indices) == 0) {
			targets = append(targets, webRead{link.URL, fmt.Sprintf("candidate:%d", i+1)})
		}
	}
	if offline {
		return nil
	}
	topic := ""
	if id == "research-brief" || (id == skills.GenerateID && intent.searches()) {
		if hasFiles && intent.searches() {
			topic = exactPublicSkillTopic(question, selection.Parameters.Topic, intent.Topic)
		} else if !hasFiles && (intent.searches() || h.turn.requestedSkill == id) {
			topic = publicSkillTopic(question, selection.Parameters.Topic, intent.Topic)
		}
	}
	if topic == "" && len(targets) == 0 {
		return nil
	}
	configured, err := builtinCredentialStatus(ctx, h.db)
	if err != nil {
		return err
	}
	if !configured {
		h.reasons = append(h.reasons, "missing_key")
		return nil
	}
	seen := map[string]bool{}
	fetchBudget := 12
	fetch := func(items []webRead, dependencies []string) error {
		var selected []webRead
		for _, item := range items {
			if fetchBudget <= 1 {
				break
			}
			address := normalizeWebURL(item.url)
			if address == "" || seen[address] {
				continue
			}
			seen[address] = true
			selected = append(selected, webRead{address, item.from})
			fetchBudget--
		}
		if len(selected) == 0 {
			return nil
		}
		before := len(h.calls)
		if _, err := h.readPages(ctx, ctx, selected, dependencies); err != nil {
			return err
		}
		fetchBudget += len(selected) - (len(h.calls) - before)
		return nil
	}
	if err := fetch(targets, nil); err != nil {
		return err
	}
	if topic != "" {
		queries, err := h.skillResearchQueries(ctx, config, budget, topic)
		if err != nil {
			return err
		}
		var used []string
		for _, query := range queries {
			if ctx.Err() != nil || fetchBudget <= 1 {
				break
			}
			if !safeSkillQuery(query) || slices.Contains(used, query) {
				continue
			}
			used = append(used, query)
			call, results, err := h.call(ctx, ctx, webSearch, builtinSearchInput{Query: query, Count: 8}, nil, "", "")
			if err != nil {
				return err
			}
			if retryableWebFailure(call.ErrorCode) && waitBuiltinRetry(ctx, timeouts.Current().Control) {
				call, results, err = h.call(ctx, ctx, webSearch, builtinSearchInput{Query: query, Count: 8}, nil, "", call.ID)
				if err != nil {
					return err
				}
			}
			var chosen []webRead
			for _, r := range diverseSources(results, func(r builtinSource) string { return r.URL }) {
				if !seen[r.URL] {
					chosen = append(chosen, webRead{r.URL, "search"})
				}
				if len(chosen) == 3 {
					break
				}
			}
			if err := fetch(chosen, []string{call.ID}); err != nil {
				return err
			}
			if skillPublisherCount(h.sources) >= 3 {
				break
			}
		}
	}
	retried := map[string]bool{}
	for _, call := range h.calls {
		if call.RetryOf != "" {
			retried[call.RetryOf] = true
		}
	}
	for _, call := range h.calls {
		if call.reason != "" && !retried[call.ID] {
			h.reasons = append(h.reasons, call.reason)
		}
	}
	return nil
}

func skillPublisherCount(sources []webEvidence) int {
	publishers := make(map[string]struct{})
	for _, source := range sources {
		if source.Kind != "page_body" {
			continue
		}
		address, err := url.Parse(source.URL)
		if err != nil || address.Hostname() == "" {
			continue
		}
		host := address.Hostname()
		if domain, err := publicsuffix.EffectiveTLDPlusOne(host); err == nil {
			host = domain
		}
		publishers[host] = struct{}{}
	}
	return len(publishers)
}

func (h *turnHarness) skillResearchQueries(ctx context.Context, config contextInput, budget modelBudget, topic string) ([]string, error) {
	queries := []string{topic, topic + " 官方公告 技术文档", topic + " 论文 数据"}
	callCtx, cancel := context.WithTimeout(ctx, timeouts.Current().Standard)
	defer cancel()
	var plan struct{ Queries []string }
	input := skillAnalysisInput{summaryInput{config, topic, min(512, budget.OutputReserve)}, "research_plan"}
	valid, err := h.analyzeSkillStage(callCtx, input, &plan, 4096, func() bool {
		return len(plan.Queries) > 0 && len(plan.Queries) <= 3 &&
			!slices.ContainsFunc(plan.Queries, func(query string) bool { return !safeSkillQuery(query) })
	})
	if err != nil && callCtx.Err() == nil {
		return nil, err
	}
	if valid {
		return plan.Queries, nil
	}
	return queries, ctx.Err()
}

type skillAnalysisInput struct {
	summaryInput
	Operation string `json:"operation"`
}

func (c *runtimeClient) skillAnalysis(ctx context.Context, requestID string, input skillAnalysisInput) (json.RawMessage, error) {
	var response struct{ Analysis string }
	err := c.postJSON(ctx, "/internal/v1/llm/skill-analysis", requestID, input, &response)
	return json.RawMessage(response.Analysis), err
}

func (h *turnHarness) analyzeSkillStage(ctx context.Context, input skillAnalysisInput, output any, maxBytes int, valid func() bool) (bool, error) {
	var version string
	if err := h.db.QueryRow(ctx, "SELECT skill->>'version' FROM conversation_turns WHERE id=$1", h.turn.TurnID).Scan(&version); err != nil {
		return false, err
	}
	data, err := marshalJSON(input)
	if err != nil {
		return false, err
	}
	key := fmt.Sprintf("%s:%s:%x", input.Operation, version, sha256.Sum256(data))
	decode := func(value []byte) bool {
		return len(value) <= maxBytes && decodeSkillAnalysis(value, output) && valid()
	}
	if err := authorizeSkillDispatch(ctx, h.db, h.turn); err != nil {
		return false, err
	}
	var result json.RawMessage
	if h.turn.retryOf != nil {
		err := h.db.QueryRow(ctx, `SELECT r.result FROM conversation_skill_stage_results r
			JOIN conversation_turns prior ON prior.id=r.turn_id
			JOIN conversation_turns current_turn ON current_turn.id=$1
			WHERE r.turn_id=$2 AND r.operation_key=$3 AND prior.conversation_id=current_turn.conversation_id
			  AND NOT prior.skill_evidence_invalid AND prior.skill_evidence_revision=current_turn.skill_evidence_revision`,
			h.turn.TurnID, *h.turn.retryOf, key).Scan(&result)
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return false, err
		}
	}
	if !decode(result) {
		result, err = h.client.skillAnalysis(ctx, h.turn.requestID, input)
		if err != nil {
			return false, ctx.Err()
		}
		if !decode(result) {
			return false, nil
		}
	}
	_, err = transaction(ctx, h.db, pgx.TxOptions{}, func(tx pgx.Tx) (struct{}, error) {
		var empty struct{}
		if err := checkSkillRevision(ctx, tx, h.turn); err != nil {
			if errors.Is(err, contextEvidenceChanged) {
				err = skillEvidenceChanged
			}
			return empty, err
		}
		active, err := lockGenerating(ctx, tx, h.turn)
		if err != nil {
			return empty, err
		}
		if !active {
			return empty, generationInterrupted
		}
		_, err = tx.Exec(ctx, `INSERT INTO conversation_skill_stage_results (turn_id,operation_key,result)
			VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, h.turn.TurnID, key, result)
		return empty, err
	})
	return err == nil, err
}

func decodeSkillAnalysis(value []byte, output any) bool {
	decoder := json.NewDecoder(bytes.NewReader(value))
	decoder.DisallowUnknownFields()
	return decoder.Decode(output) == nil && decoder.Decode(new(any)) == io.EOF
}

func safeSkillQuery(text string) bool {
	return strings.TrimSpace(text) != "" && utf8.RuneCountInString(text) <= maxSearchTopic && !privateSearchText.MatchString(text) && validEvidenceQuery(text)
}

func publicSkillTopic(question string, candidates ...string) string {
	if topic := exactPublicSkillTopic(question, candidates...); topic != "" {
		return topic
	}
	if question = strings.Join(strings.Fields(question), " "); safeSkillQuery(question) {
		return question
	}
	return ""
}

func exactPublicSkillTopic(question string, candidates ...string) string {
	question = strings.ToLower(quotedText.ReplaceAllString(question, ""))
	for _, candidate := range candidates {
		candidate = strings.TrimSpace(candidate)
		if safeSkillQuery(candidate) && strings.Contains(question, strings.ToLower(candidate)) {
			return candidate
		}
	}
	return ""
}

func (h *turnHarness) skillDocuments(ctx context.Context, storage *objectStorage, budget modelBudget, input *chatInput,
	question message, files []turnAttachment, intent turnIntent, background []message, skill string) error {
	files, err := h.prepareAttachments(ctx, files)
	if err != nil {
		return err
	}
	ocrCtx, stop := context.WithTimeout(ctx, timeouts.Current().Recognition)
	err = h.recognizeAttachments(ocrCtx, storage, files, nil)
	stop()
	if err != nil {
		return err
	}
	if len(intent.Tools) > 0 {
		if err := h.runTools(ctx, budget, input, background, files, intent.Tools, questionToolZone(question.Content, h.turn.timeZone)); err != nil {
			return err
		}
	}
	visionRequests := h.resolveVisionRequests(ctx, files, intent.Vision, false)
	if len(visionRequests) > 0 {
		if err := h.runVision(ctx, storage, budget, input, background, question.Content, files, visionRequests, visionExecution{}); err != nil {
			return err
		}
	}
	if skill == "material-comparison" && !slices.ContainsFunc(files, func(file turnAttachment) bool {
		return visualOnlyAttachment(file, files, visionRequests)
	}) {
		if scopes := scopedDocumentReading(question.Content, files); len(scopes) > 0 {
			return h.readDocumentScopes(ctx, budget, input, question.Content, files, scopes)
		}
	}
	readSources, segments := 0, 0
	totalSegments := 0
	for _, file := range files {
		var count int
		if err := h.db.QueryRow(ctx, "SELECT count(*) FROM attachment_document_segments WHERE attachment_id=$1", file.id).Scan(&count); err != nil {
			return err
		}
		totalSegments += count
	}
	maxAnalyses := 8
	if skill == "material-comparison" {
		maxAnalyses = 10
	}
	for _, file := range files {
		excerpts, err := queryRows(ctx, h.db, `SELECT s.source_id,s.page,left(s.content,12001),s.location-'cells',char_length(s.content)>12000
			FROM attachment_document_segments s JOIN conversation_files f ON f.object_id=s.attachment_id
			WHERE f.conversation_id=$1 AND s.attachment_id=$2 ORDER BY s.ordinal LIMIT 121`, func(row rowScanner) (skillExcerpt, error) {
			var item skillExcerpt
			item.AttachmentID, item.File = file.id, file.name
			err := row.Scan(&item.Source, &item.Page, &item.Text, &item.Location, &item.shortened)
			item.URL = documentSourceURL(h.turn.conversationID, file.id, item.Source)
			return item, err
		}, h.turn.conversationID, file.id)
		if err != nil {
			return err
		}
		if len(excerpts) == 0 {
			h.reasons = append(h.reasons, "attachment_unavailable")
			continue
		}
		read := 0
		for offset := 0; offset < len(excerpts) && offset < 120 && ctx.Err() == nil; {
			end := offset
			var tokens int
			maxTokens := min(12000, max(256, budget.inputLimit()/2))
			for end < min(len(excerpts), 120) {
				cost := budget.count(excerpts[end].Text) + 128
				if end > offset && tokens+cost > maxTokens {
					break
				}
				tokens += cost
				end++
			}
			batch := excerpts[offset:end]
			if offset == 0 && end == len(excerpts) && (skill != "material-comparison" || len(files) <= 2) {
				data, _ := marshalJSON(batch)
				if addTurnEvidence(budget, input, background, attachmentContextPrefix+string(data)) {
					read += len(batch)
					break
				}
			}
			if maxAnalyses == 0 {
				break
			}
			maxAnalyses--
			facts, err := h.analyzeDocument(ctx, input.contextInput, question.Content, skill, batch, budget)
			if err != nil {
				return err
			}
			if facts == nil {
				// Preserve the supporting evidence when the model rejects the structured stage.
				data, _ := marshalJSON(batch)
				if !addTurnEvidence(budget, input, background, attachmentContextPrefix+string(data)) {
					break
				}
				h.reasons = append(h.reasons, "analysis_fallback")
			} else {
				data, _ := marshalJSON(facts)
				if !addTurnEvidence(budget, input, background, attachmentContextPrefix+string(data)) {
					break
				}
			}
			read += len(batch)
			offset = end
		}
		if read > 0 {
			readSources++
		}
		segments += read
		if read < len(excerpts) || slices.ContainsFunc(excerpts[:read], func(excerpt skillExcerpt) bool { return excerpt.shortened }) {
			h.reasons = append(h.reasons, "context_limit")
		}
	}
	input.skillCoverage["sourcesRead"], input.skillCoverage["sourcesPlanned"] = readSources, len(files)
	input.skillCoverage["segmentsRead"], input.skillCoverage["segmentsPlanned"] = segments, totalSegments
	if segments < totalSegments {
		h.reasons = append(h.reasons, "context_limit")
	}
	return nil
}

type skillExcerpt struct {
	documentExcerpt
	shortened bool
}

type sourcedSkillFact struct {
	Text      string `json:"text"`
	SourceURL string `json:"url"`
}

type documentFacts struct {
	Facts []sourcedSkillFact `json:"facts"`
}

func (f documentFacts) valid(hasSource func(string) bool) bool {
	return f.Facts != nil && len(f.Facts) <= 24 && !slices.ContainsFunc(f.Facts, func(fact sourcedSkillFact) bool {
		return !validText(fact.Text, 1000) || !hasSource(fact.SourceURL)
	})
}

const maxDocumentFactsBytes = 16 << 10

func (h *turnHarness) analyzeDocument(ctx context.Context, config contextInput, question, skill string, excerpts []skillExcerpt, budget modelBudget) ([]sourcedSkillFact, error) {
	runes := []rune(question)
	data, err := marshalJSON(object{"question": string(runes[:min(1000, len(runes))]), "task": skill, "excerpts": excerpts})
	if err != nil {
		return nil, err
	}
	callCtx, cancel := context.WithTimeout(ctx, timeouts.Current().Standard)
	defer cancel()
	var out documentFacts
	input := skillAnalysisInput{summaryInput{config, string(data), min(1024, budget.OutputReserve)}, "document_facts"}
	valid, err := h.analyzeSkillStage(callCtx, input, &out, maxDocumentFactsBytes, func() bool {
		return len(out.Facts) > 0 && out.valid(func(href string) bool {
			return slices.ContainsFunc(excerpts, func(e skillExcerpt) bool { return href == e.URL })
		})
	})
	if err != nil && callCtx.Err() == nil {
		return nil, err
	}
	if !valid {
		return nil, ctx.Err()
	}
	return out.Facts, nil
}
