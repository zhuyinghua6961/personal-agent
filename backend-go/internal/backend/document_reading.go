package backend

import (
	"context"
	"encoding/json"
	"fmt"
	"regexp"
	"slices"
	"strings"
	"unicode/utf8"

	"personal-agent/backend-go/internal/timeouts"
)

const maxDocumentReadBatches = 10

const documentComparisonInstructions = "Compare each requested scope independently using the evidence for this request. Cite the applicable scope on each side. A distilled finding is a paraphrase. Treat incomplete coverage as unknown, even if conversation history mentions that scope."

var (
	documentComparison      = regexp.MustCompile(`(?i)对比|比较|异同|差异|\b(?:compar(?:e|ison)|contrast|differences?|versus|vs\.?)\b`)
	numberedDocumentSection = regexp.MustCompile(`(?i)第\s*([0-9]{1,4}|[零〇一二两三四五六七八九十百千]{1,8})\s*(章|小?节)|\b(section|chapter)\s+([0-9]{1,4})\b`)
	namedDocumentSection    = regexp.MustCompile(`[“"「『]([^”"」』\n]{1,120})[”"」』]\s*(?:一?[章节]|小节|段落)|(?i:\b(?:section|chapter)\s+)[“"「『]([^”"」』\n]{1,120})[”"」』]`)
)

type documentReadScope struct {
	AttachmentID   string `json:"attachmentId"`
	Page           int    `json:"page,omitempty"`
	Section        string `json:"section,omitempty"`
	headingPattern string
}

type documentReadRange struct {
	Source  string `json:"source"`
	Ordinal int    `json:"ordinal"`
	Index   int    `json:"index"`
	Start   int    `json:"start,omitempty"`
	End     int    `json:"end,omitempty"`
}

type documentReadCoverage struct {
	documentReadScope
	File              string              `json:"file"`
	RequestedSegments int                 `json:"requestedSegments"`
	ReadSegments      int                 `json:"readSegments"`
	ReadRanges        []documentReadRange `json:"readRanges"`
	Limits            []string            `json:"limits,omitempty"`
}

type documentReadPart struct {
	excerpt  documentExcerpt
	location documentReadRange
	complete bool
}

type documentReadTarget struct {
	documentReadCoverage
	excerpts []documentExcerpt
}

func scopedDocumentReading(question string, files []turnAttachment) []documentReadScope {
	if len(files) == 0 || !documentComparison.MatchString(quotedText.ReplaceAllString(question, "")) ||
		slices.ContainsFunc(files, func(f turnAttachment) bool { return isTabularKind(documentKind(f.name, f.mime)) }) {
		return nil
	}
	requested := func(file turnAttachment, text string) []documentReadScope {
		var scopes []documentReadScope
		for _, page := range documentRequestFor(text).pages {
			scopes = append(scopes, documentReadScope{AttachmentID: file.id, Page: page})
		}
		for _, match := range numberedDocumentSection.FindAllStringSubmatch(quotedText.ReplaceAllString(text, ""), -1) {
			pattern := "^" + match[3] + `[[:space:]]+` + match[4] + `(?:[[:space:].、:：-]|$)`
			if match[1] != "" {
				n := documentPageNumber(match[1])
				pattern = `^第[[:space:]]*(?:` + match[1] + "|" + chineseSectionNumber(n) + "|" + fmt.Sprint(n) + `)[[:space:]]*` + match[2]
			}
			scopes = append(scopes, documentReadScope{AttachmentID: file.id, Section: match[0], headingPattern: pattern})
		}
		for _, match := range namedDocumentSection.FindAllStringSubmatch(text, -1) {
			name := match[1] + match[2]
			scopes = append(scopes, documentReadScope{AttachmentID: file.id, Section: name, headingPattern: "^" + regexp.QuoteMeta(strings.TrimSpace(name)) + "$"})
		}
		return scopes
	}
	// Bind qualifiers next to their named files. When the only qualifier
	// follows the last file in a list, apply it to the whole list.
	type fileMention struct {
		index, end int
		file       turnAttachment
	}
	var mentions []fileMention
	lower := strings.ToLower(question)
	for _, file := range files {
		name := strings.ToLower(file.name)
		if name != "" && strings.Count(lower, name) == 1 {
			index := strings.Index(lower, name)
			mentions = append(mentions, fileMention{index, index + len(name), file})
		}
	}
	slices.SortFunc(mentions, func(a, b fileMention) int { return a.index - b.index })
	var scopes []documentReadScope
	if len(mentions) == len(files) && len(mentions) > 1 {
		qualified := 0
		for i, mention := range mentions {
			end := len(lower)
			if i+1 < len(mentions) {
				end = mentions[i+1].index
			}
			local := requested(mention.file, lower[mention.end:end])
			if len(local) > 0 && (i < len(mentions)-1 || qualified > 0) {
				qualified++
			} else if len(local) == 0 {
				local = []documentReadScope{{AttachmentID: mention.file.id}}
			}
			scopes = append(scopes, local...)
		}
		if qualified > 0 {
			return scopes
		}
	}
	scopes = nil
	for _, file := range files {
		local := requested(file, question)
		if len(local) == 0 {
			local = []documentReadScope{{AttachmentID: file.id}}
		}
		scopes = append(scopes, local...)
	}
	if len(scopes) < 2 {
		return nil
	}
	return scopes
}

// Chinese chapter labels and the question may use different numeral styles.
func chineseSectionNumber(n int) string {
	if n < 1 || n > 9999 {
		return fmt.Sprint(n)
	}
	var label strings.Builder
	digits := []rune("零一二三四五六七八九")
	units := []string{"千", "百", "十", ""}
	zero := false
	for i, divisor := range []int{1000, 100, 10, 1} {
		digit := n / divisor
		n %= divisor
		if digit == 0 {
			zero = label.Len() > 0 && n > 0
			continue
		}
		if zero {
			label.WriteRune(digits[0])
			zero = false
		}
		if i != 2 || digit != 1 || label.Len() > 0 {
			label.WriteRune(digits[digit])
		}
		label.WriteString(units[i])
	}
	return label.String()
}

func (h *turnHarness) loadDocumentReadTargets(ctx context.Context, scopes []documentReadScope, files []turnAttachment) ([]documentReadTarget, error) {
	ids, pages, headings := make([]string, 0, len(scopes)), make([]int, 0, len(scopes)), make([]string, 0, len(scopes))
	targets := make([]documentReadTarget, len(scopes))
	fileByID := make(map[string]turnAttachment, len(files))
	for _, file := range files {
		fileByID[file.id] = file
	}
	for i, scope := range scopes {
		ids, pages, headings = append(ids, scope.AttachmentID), append(pages, scope.Page), append(headings, scope.headingPattern)
		targets[i].documentReadCoverage = documentReadCoverage{documentReadScope: scope, File: fileByID[scope.AttachmentID].name, ReadRanges: []documentReadRange{}}
	}
	// Read in document order within a scope and give each scope a candidate
	// before advancing to its next segment. Keep counts even for empty scopes.
	rows, err := h.db.Query(ctx, `WITH requested AS (
		SELECT * FROM unnest($2::text[],$3::int[],$4::text[]) WITH ORDINALITY AS r(attachment,page,heading,scope)
	), ranked AS (
		SELECT r.scope,s.attachment_id,s.source_id,s.page,s.ordinal,
			count(s.ordinal) OVER (PARTITION BY r.scope) AS total,
			row_number() OVER (PARTITION BY r.scope ORDER BY s.ordinal) AS rank
		FROM requested r
		LEFT JOIN conversation_files f ON f.conversation_id=$1 AND f.object_id=r.attachment::uuid AND NOT f.generated
		LEFT JOIN attachment_documents d ON d.attachment_id=f.object_id AND d.status='ready'
		LEFT JOIN attachment_document_segments s ON s.attachment_id=d.attachment_id
			AND (r.page=0 OR s.page=r.page)
			AND (r.heading='' OR EXISTS (SELECT FROM jsonb_array_elements_text(s.location->'heading') AS h(label)
				WHERE h.label ~* r.heading))
	), picked AS (
		SELECT * FROM ranked ORDER BY rank,scope LIMIT $5
	)
	SELECT p.scope,p.total,p.source_id,p.page,p.ordinal,s.content,s.location-'cells'
	FROM picked p LEFT JOIN attachment_document_segments s ON s.attachment_id=p.attachment_id AND s.ordinal=p.ordinal
	ORDER BY p.rank,p.scope`, h.turn.conversationID, ids, pages, headings, maxDocumentEvidenceCandidates)
	if err != nil {
		return targets, err
	}
	defer rows.Close()
	for rows.Next() {
		var scope, total int
		var source, body *string
		var ordinal *int
		var excerpt documentExcerpt
		if err := rows.Scan(&scope, &total, &source, &excerpt.Page, &ordinal, &body, &excerpt.Location); err != nil {
			return targets, err
		}
		target := &targets[scope-1]
		target.RequestedSegments = total
		if source != nil {
			excerpt.AttachmentID, excerpt.File, excerpt.Source, excerpt.Text, excerpt.ordinal = target.AttachmentID, target.File, *source, *body, *ordinal
			excerpt.URL = documentSourceURL(h.turn.conversationID, target.AttachmentID, *source)
			target.excerpts = append(target.excerpts, excerpt)
		}
	}
	return targets, rows.Err()
}

func (h *turnHarness) readDocumentScopes(ctx context.Context, budget modelBudget, input *chatInput, question string, files []turnAttachment, scopes []documentReadScope) error {
	settings := timeouts.Current()
	reserved, release := timeouts.Reserve(ctx, settings.Standard)
	defer release()
	work, stop := context.WithTimeout(reserved, settings.Standard)
	defer stop()
	targets, err := h.loadDocumentReadTargets(work, scopes, files)
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if err != nil {
		reason := "read_failed"
		if work.Err() != nil {
			reason = "time_budget"
		}
		for i := range targets {
			targets[i].Limits = append(targets[i].Limits, reason)
			targets[i].excerpts = nil
		}
	}
	for i := range targets {
		target := &targets[i]
		switch {
		case i >= maxDocumentEvidenceCandidates:
			target.Limits = append(target.Limits, "candidate_limit")
		case target.RequestedSegments == 0 && len(target.Limits) == 0:
			reason := "no_text_in_requested_scope"
			if target.Section != "" {
				reason = "section_not_located_in_parsed_document"
			}
			target.Limits = append(target.Limits, reason)
		case len(target.excerpts) < target.RequestedSegments:
			target.Limits = append(target.Limits, "candidate_limit")
		}
	}
	var raw []documentExcerpt
	rawBytes := 0
	for _, target := range targets {
		for _, excerpt := range target.excerpts {
			rawBytes += len(excerpt.Text)
			raw = append(raw, excerpt)
		}
	}
	var citations []documentExcerpt
	// Leave room for the coverage instruction, including in a narrow context.
	evidenceBudget := budget
	evidenceBudget.ContextWindow -= min(budget.inputLimit()/8, 1024)
	var data []byte
	if len(raw) > 0 && rawBytes <= maxDocumentEvidenceBytes {
		data, _ = marshalJSON(raw)
	}
	if len(data) > 0 && len(data) <= maxDocumentEvidenceBytes && addTurnEvidence(evidenceBudget, input, nil, attachmentContextPrefix+string(data)) {
		citations = raw
		for i := range targets {
			for j, e := range targets[i].excerpts {
				targets[i].ReadSegments++
				targets[i].ReadRanges = append(targets[i].ReadRanges, documentReadRange{Source: e.Source, Ordinal: e.ordinal, Index: j + 1})
			}
		}
	} else if len(raw) > 0 {
		if err := h.analyzeDocumentScopes(ctx, work, evidenceBudget, input, question, targets, &citations); err != nil {
			return err
		}
	}
	return h.finishDocumentScopes(ctx, budget, input, targets, citations)
}

func documentReadParts(excerpts []documentExcerpt, limit int) []documentReadPart {
	var parts []documentReadPart
	for i, excerpt := range excerpts {
		text := excerpt.Text
		start := 1
		for len(text) > 0 {
			n := min(len(text), limit)
			for n < len(text) && !utf8.RuneStart(text[n]) {
				n--
			}
			part := documentReadPart{excerpt: excerpt, location: documentReadRange{Source: excerpt.Source, Ordinal: excerpt.ordinal, Index: i + 1}, complete: start == 1 && n == len(text)}
			part.excerpt.Text = text[:n]
			if !part.complete {
				size := utf8.RuneCountInString(text[:n])
				part.location.Start, part.location.End = start, start+size-1
				start += size
			}
			parts = append(parts, part)
			text = text[n:]
		}
	}
	return parts
}

func (h *turnHarness) analyzeDocumentScopes(ctx, work context.Context, budget modelBudget, input *chatInput, question string, targets []documentReadTarget, citations *[]documentExcerpt) error {
	type batch struct {
		target int
		parts  []documentReadPart
		call   skillAnalysisInput
		cost   int
	}
	var planned []batch
	available := budget.inputLimit() - budget.inputTokens(input.Messages) - input.imageTokens()
	partLimit := min(maxDocumentEvidenceBytes/4, max(256, budget.inputLimit()/5))
	outputLimit := min(budget.summaryOutput(), available/(maxDocumentReadBatches+2))
	questionRunes := []rune(question)
	question = string(questionRunes[:min(len(questionRunes), 1000)])
	remaining := make([][]documentReadPart, len(targets))
	for i, t := range targets {
		remaining[i] = documentReadParts(t.excerpts, partLimit)
	}
	for len(planned) < maxDocumentReadBatches {
		progress := false
		for i := range targets {
			if len(remaining[i]) == 0 || len(planned) == maxDocumentReadBatches {
				continue
			}
			progress = true
			var next batch
			var excerpts []documentExcerpt
			for j, part := range remaining[i] {
				excerpts = append(excerpts, part.excerpt)
				data, _ := marshalJSON(object{"question": question, "task": "material-comparison", "scope": targets[i].documentReadScope, "excerpts": excerpts})
				cost := budget.count(string(data)) + outputLimit + 256
				if len(data) > maxDocumentEvidenceBytes || cost > budget.ContextWindow || outputLimit < 64 {
					break
				}
				next = batch{i, remaining[i][:j+1], skillAnalysisInput{summaryInput{input.contextInput, string(data), outputLimit}, "document_facts"}, cost}
			}
			if len(next.parts) == 0 {
				targets[i].Limits = append(targets[i].Limits, "input_budget")
				remaining[i] = nil
			} else {
				planned = append(planned, next)
				remaining[i] = remaining[i][len(next.parts):]
			}
		}
		if !progress {
			break
		}
	}
	for i, rest := range remaining {
		if len(rest) > 0 {
			targets[i].Limits = append(targets[i].Limits, "batch_budget")
		}
	}
	// Bound total auxiliary model work and preserve the final answer's context
	// and deadline. A failed batch still consumes its share of this turn.
	tokensLeft := maxDocumentReadBatches * min(maxDocumentEvidenceBytes, budget.inputLimit()/2)
	baseMessages := input.Messages
	readParts := make([]map[string]int, len(targets))
	for i := range readParts {
		readParts[i] = map[string]int{}
	}
	for _, batch := range planned {
		target := &targets[batch.target]
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if work.Err() != nil || batch.cost > tokensLeft {
			reason := "model_budget"
			if work.Err() != nil {
				reason = "time_budget"
			}
			target.Limits = append(target.Limits, reason)
			continue
		}
		tokensLeft -= batch.cost
		if err := authorizeSkillDispatch(work, h.db, h.turn); err != nil {
			if work.Err() != nil && ctx.Err() == nil {
				target.Limits = append(target.Limits, "time_budget")
				continue
			}
			return err
		}
		callCtx, cancel := context.WithTimeout(work, timeouts.Current().AuxLLM)
		analysis, err := h.client.skillAnalysis(callCtx, h.turn.requestID, batch.call)
		cancel()
		if err != nil {
			target.Limits = append(target.Limits, errorCodeOf(err))
			continue
		}
		var result documentFacts
		if len(analysis) > maxDocumentFactsBytes || json.Unmarshal(analysis, &result) != nil ||
			!result.valid(func(href string) bool {
				return slices.ContainsFunc(batch.parts, func(p documentReadPart) bool { return p.excerpt.URL == href })
			}) {
			target.Limits = append(target.Limits, "invalid_batch_analysis")
			continue
		}
		var facts []documentExcerpt
		for _, fact := range result.Facts {
			i := slices.IndexFunc(batch.parts, func(p documentReadPart) bool { return p.excerpt.URL == fact.SourceURL })
			excerpt := batch.parts[i].excerpt
			excerpt.Text, excerpt.Distilled = fact.Text, true
			facts = append(facts, excerpt)
		}
		if len(facts) > 0 {
			batchSpace := available / len(planned)
			accepted := 0
			for i := range facts {
				data, _ := marshalJSON(facts[:i+1])
				if budget.count(string(data)) > batchSpace {
					break
				}
				accepted++
			}
			if accepted < len(facts) {
				target.Limits = append(target.Limits, "answer_input_budget")
			}
			combined := append(*citations, facts[:accepted]...)
			data, _ := marshalJSON(combined)
			candidate := *input
			candidate.Messages = baseMessages
			if !addTurnEvidence(budget, &candidate, nil, attachmentContextPrefix+string(data)) {
				target.Limits = append(target.Limits, "answer_input_budget")
			} else {
				input.Messages = candidate.Messages
				*citations = combined
			}
		}
		for _, part := range batch.parts {
			target.ReadRanges = append(target.ReadRanges, part.location)
			if part.complete {
				target.ReadSegments++
			} else {
				readParts[batch.target][part.location.Source] += part.location.End - part.location.Start + 1
			}
		}
	}
	for i := range targets {
		for _, e := range targets[i].excerpts {
			if n := readParts[i][e.Source]; n > 0 && n == utf8.RuneCountInString(e.Text) {
				targets[i].ReadSegments++
			}
		}
	}
	return ctx.Err()
}

func (h *turnHarness) finishDocumentScopes(ctx context.Context, budget modelBudget, input *chatInput, targets []documentReadTarget, citations []documentExcerpt) error {
	var coverage []documentReadCoverage
	var report []string
	var sourcesRead, requested, read int
	partial := false
	for _, target := range targets {
		slices.Sort(target.Limits)
		target.Limits = slices.Compact(target.Limits)
		coverage = append(coverage, target.documentReadCoverage)
		read += target.ReadSegments
		requested += target.RequestedSegments
		if len(target.ReadRanges) > 0 {
			sourcesRead++
		}
		label := strings.NewReplacer("\n", " ", "\r", " ").Replace(target.File)
		if target.Page > 0 {
			label += fmt.Sprintf(" 第 %d 页", target.Page)
		}
		if target.Section != "" {
			label += "「" + target.Section + "」"
		}
		switch {
		case len(target.Limits) == 0:
			report = append(report, label+"已读完")
		case target.ReadSegments == target.RequestedSegments && target.ReadSegments > 0:
			report = append(report, label+"已读完，部分摘录未纳入回答")
			partial = true
		case len(target.ReadRanges) == 0:
			report = append(report, label+"未读到")
			partial = true
		default:
			report = append(report, fmt.Sprintf("%s读完 %d/%d 个片段（%s），其余未读完", label, target.ReadSegments, target.RequestedSegments, documentRangeLabel(target.ReadRanges)))
			partial = true
		}
	}
	// Keep the first locatable evidence for each scope ahead of extra excerpts.
	for _, target := range targets {
		for _, excerpt := range target.excerpts {
			if slices.ContainsFunc(citations, func(c documentExcerpt) bool { return c.URL == excerpt.URL }) {
				input.addAttachmentLink(excerpt.AttachmentID, excerpt.File, excerpt.URL, true)
				break
			}
		}
	}
	for _, excerpt := range citations {
		input.addAttachmentLink(excerpt.AttachmentID, excerpt.File, excerpt.URL, false)
	}
	if input.skillCoverage != nil {
		input.skillCoverage["sourcesRead"], input.skillCoverage["sourcesPlanned"] = sourcesRead, len(targets)
		input.skillCoverage["segmentsRead"], input.skillCoverage["segmentsPlanned"] = read, requested
	}
	notes := documentComparisonInstructions
	if partial {
		h.reasons = append(h.reasons, "attachment_partial")
		input.documentReadNotice = "附件读取范围 · " + strings.Join(report, "；")
		notes += "\n" + input.documentReadNotice
	}
	addTurnEvidence(budget, input, nil, notes)
	status, code := "completed", ""
	if sourcesRead == 0 {
		status, code = "failed", "ATTACHMENT_CONTEXT_UNAVAILABLE"
	}
	summary, err := marshalJSON(object{"scopes": coverage})
	if err != nil {
		return err
	}
	return recordStep(ctx, h.db, h.turn, executionStep{key: "attachment-context", kind: "document"}, status, string(summary), code)
}

func documentRangeLabel(ranges []documentReadRange) string {
	var labels []string
	for i := 0; i < len(ranges); i++ {
		read := ranges[i]
		if read.Start > 0 {
			labels = append(labels, fmt.Sprintf("片段 %d 的第 %d–%d 个字符", read.Index, read.Start, read.End))
			continue
		}
		last := i
		for last+1 < len(ranges) && ranges[last+1].Start == 0 && ranges[last+1].Index == ranges[last].Index+1 {
			last++
		}
		if last == i {
			labels = append(labels, fmt.Sprintf("片段 %d", read.Index))
		} else {
			labels = append(labels, fmt.Sprintf("片段 %d–%d", read.Index, ranges[last].Index))
		}
		i = last
	}
	return strings.Join(labels, "、")
}
