package backend

import (
	"context"
	"encoding/json"
	"regexp"
	"slices"
	"strings"
	"unicode/utf8"

	"personal-agent/backend-go/internal/timeouts"
)

var (
	messageTurnReference      = regexp.MustCompile(`(?i)第\s*([0-9]{1,4}|[零〇一二两三四五六七八九十百千]{1,8})\s*(?:轮|回合)|\b(?:turn\s+([0-9]{1,4})|(?:the\s+)?(first)\s+turn)\b`)
	numberedReplyReference    = regexp.MustCompile(`(?:` + messageTurnReference.String() + `)\s*(?:的)?(?:回答|回复|答复|answer\b|reply\b|response\b)`)
	userMessageReference      = regexp.MustCompile(`(?i)(?:用户|我)(?:当时|前面|之前|先前|当初|(?:在)?第\s*[零〇一二两三四五六七八九十百千0-9]+\s*轮(?:里|中)?)*(?:的)?(?:原话|原文|消息|问题|提问|写|说|问|提到)|\b(?:user message|my (?:message|question|exact words)|what i (?:said|asked|wrote))\b`)
	assistantMessageReference = regexp.MustCompile(`(?i)助手(?:的)?(?:原话|原文|消息|答复|回答)|你(?:当时|前面|之前|先前|当初|(?:在)?第\s*[零〇一二两三四五六七八九十百千0-9]+\s*轮(?:里|中)?)*(?:的)?(?:原话|原文|消息|回答|回复|答复|说|写|提到|给|起的标题)|\b(?:assistant (?:message|answer|reply)|your (?:answer|reply|message)|what you (?:said|answered|wrote))\b`)
	originalMessageRequest    = regexp.MustCompile(`(?i)原话|逐字|原(?:始)?(?:用户|助手)?消息|(?:用户|助手)消息链接|对话原文|\b(?:verbatim|original (?:user |assistant )?(?:message|reply)|message (?:link|permalink)|link to (?:my|your|the) (?:message|reply|answer))\b`)
	historicalMessageRequest  = regexp.MustCompile(`(?i)之前|前面|当时|先前|早先|历史|刚才|上次|(?:我|你)说(?:过|的)?|我提到|\b(?:previous|earlier|past|before|at the time|(?:i|you) (?:said|wrote|asked))\b`)
	anchorTerm                = regexp.MustCompile(`[\p{L}\p{N}][\p{L}\p{N}_-]*`)
	messageTextTarget         = regexp.MustCompile(`(?i)原话|原文|标题|回答|回复|答复|问题|提问|消息|\b(?:title|answer|reply|response|question|message)\b`)
	messageCode               = regexp.MustCompile(`(?i)\b(?:[a-z]{2,}[a-z0-9]*[-_]){1,4}[a-z0-9]{2,}\b`)
)

type messageReference struct {
	turn     int
	roles    []string
	original bool
}

func historicalMessageReference(question string) messageReference {
	plain := quotedText.ReplaceAllString(question, " ")
	matches := messageTurnReference.FindAllStringSubmatch(plain, -1)
	var ref messageReference
	for _, match := range matches {
		turn := documentPageNumber(match[1] + match[2])
		if match[3] != "" {
			turn = 1
		}
		if turn == 0 || ref.turn != 0 && turn != ref.turn {
			// Requests spanning multiple turns need the full intent path.
			return messageReference{}
		}
		ref.turn = turn
	}
	if userMessageReference.MatchString(plain) {
		ref.roles = append(ref.roles, "user")
	}
	if assistantMessageReference.MatchString(plain) || numberedReplyReference.MatchString(plain) {
		ref.roles = append(ref.roles, "assistant")
	}
	ref.original = originalMessageRequest.MatchString(plain) &&
		(ref.turn != 0 || historicalMessageRequest.MatchString(plain))
	return ref
}

func scanSessionMessage(row rowScanner) (sessionMessage, error) {
	var item sessionMessage
	err := row.Scan(&item.ID, &item.Role, &item.Text, &item.Snippet, &item.Attachments, &item.Partial)
	return item, err
}

func (e turnExecution) numberedSessionMessages(ctx context.Context, before int64, ref messageReference) ([]sessionMessage, error) {
	// Count user turns in conversation order, including failed or attachment-only
	// turns. A missing answer in that round must never shift the numbering.
	return queryRows(ctx, e.db, `WITH target AS (
		SELECT m.turn_id FROM conversation_messages m JOIN conversations c
			ON c.id=m.conversation_id AND c.account_id=$2
		WHERE m.conversation_id=$1 AND m.position<$3 AND m.role='user'
		ORDER BY m.position OFFSET $4 LIMIT 1
	), visible AS (`+sessionVisibleMessages+`)
	SELECT id,role,left(content,3200),left(content,360),files::text[],length(content)>3200
	FROM visible JOIN target USING(turn_id)
	WHERE role=ANY($5::text[]) ORDER BY position`, scanSessionMessage,
		e.turn.conversationID, e.turn.accountID, before, ref.turn-1, ref.roles)
}

func addRecallAnchor(anchors []string, word string) []string {
	if slices.ContainsFunc(anchors, func(anchor string) bool { return strings.Contains(anchor, word) }) {
		return anchors
	}
	return append(slices.DeleteFunc(anchors, func(anchor string) bool { return strings.Contains(word, anchor) }), word)
}

func recallAnchors(query string) []string {
	var anchors []string
	for _, word := range anchorTerm.FindAllString(strings.ToLower(query), -1) {
		size := utf8.RuneCountInString(word)
		if size < 4 || size > 48 || oneOf(word, "message", "reply", "answer", "link", "permalink", "original",
			"verbatim", "quote", "recall", "earlier", "before", "previous", "assistant", "previously",
			"消息链接", "原话链接", "原始消息", "原消息链接", "助手回答", "用户消息", "历史消息", "不要联网", "当时我说的原话") {
			continue
		}
		anchors = addRecallAnchor(anchors, word)
		if len(anchors) == 8 {
			break
		}
	}
	return anchors
}

func addSummaryRecallCodes(anchors []string, background []message) []string {
	if len(anchors) == 0 || len(background) == 0 {
		return anchors
	}
	queryAnchors := slices.Clone(anchors)
	content, _ := strings.CutPrefix(background[0].Content, conversationSummaryPrefix)
	var entries map[string][]string
	if json.Unmarshal([]byte(content), &entries) != nil {
		return anchors
	}
	for _, key := range []string{"facts", "decisions", "goals", "constraints", "todos"} {
		for _, entry := range entries[key] {
			lower := strings.ToLower(entry)
			if !slices.ContainsFunc(queryAnchors, func(anchor string) bool { return strings.Contains(lower, anchor) }) {
				continue
			}
			for _, code := range messageCode.FindAllString(lower, 4) {
				if strings.ContainsAny(code, "0123456789") {
					anchors = addRecallAnchor(anchors, code)
				}
				if len(anchors) == 12 {
					return anchors
				}
			}
		}
	}
	return anchors
}

type sessionMessageMatch struct {
	sessionMessage
	anchors int
}

func (e turnExecution) searchSessionMessages(ctx context.Context, before int64, roles, anchors, terms []string) ([]sessionMessageMatch, error) {
	return queryRows(ctx, e.db, `WITH visible AS (`+sessionVisibleMessages+`), matches AS (
		SELECT v.*,m.score,m.anchor,m.anchors FROM visible v CROSS JOIN LATERAL (
			SELECT count(*) AS score,
				min(strpos(lower(v.content),term)) FILTER (WHERE term=ANY($5::text[])) AS anchor,
				count(*) FILTER (WHERE term=ANY($5::text[])) AS anchors
			FROM unnest($6::text[]) term WHERE strpos(lower(v.content),term)>0
		) m
		WHERE (cardinality($4::text[])=0 OR role=ANY($4::text[])) AND m.anchors>0
	)
	SELECT id,role,substring(content FROM greatest(1,anchor-220) FOR 3200),
		substring(content FROM greatest(1,anchor-55) FOR 360),files::text[],
		length(content)>3200 OR anchor>221,anchors
	FROM matches ORDER BY anchors DESC,score DESC,position DESC LIMIT $7`, func(row rowScanner) (sessionMessageMatch, error) {
		var m sessionMessageMatch
		err := row.Scan(&m.ID, &m.Role, &m.Text, &m.Snippet, &m.Attachments, &m.Partial, &m.anchors)
		return m, err
	}, e.turn.conversationID, e.turn.accountID, before, roles, anchors, terms, maxSessionMessages)
}

func (e turnExecution) resolveSessionMessages(ctx context.Context, question string, before int64, answers *clarificationContext,
	background []message, evidence *sessionEvidence, intent *turnIntent) (string, error) {
	if e.turn.dispatchKind != "interactive" || intent.Clarify {
		return "", nil
	}
	ref := historicalMessageReference(question)
	submit := func(messages []sessionMessage) {
		evidence.messages = e.numberSessionMessages(messages)
		intent.MessageIDs = nil
		for _, message := range evidence.messages {
			intent.MessageIDs = append(intent.MessageIDs, message.Number)
		}
	}
	if ref.turn > 0 && len(ref.roles) > 0 && messageTextTarget.MatchString(quotedText.ReplaceAllString(question, " ")) {
		messages, err := e.numberedSessionMessages(ctx, before, ref)
		if err != nil {
			return "", err
		}
		submit(messages)
		return "turn_number", nil
	}
	if !ref.original || len(intent.MessageIDs) > 0 || intent.Attachment || len(intent.Vision) > 0 {
		return "", nil
	}

	// Give local retrieval and optional disambiguation one shared auxiliary budget.
	search, cancel := context.WithTimeout(ctx, timeouts.Current().AuxLLM)
	defer cancel()
	phrases := intent.RecallQuery
	if phrases == "" {
		phrases = intent.EvidenceQuery
	}
	anchors := recallAnchors(phrases)
	if len(anchors) == 0 {
		anchors = recallAnchors(question)
	}
	anchors = addSummaryRecallCodes(anchors, background)
	if len(anchors) == 0 {
		return "", nil
	}
	terms := slices.Clone(anchors)
	for _, term := range documentSearchTerms(phrases + "\n" + question) {
		if !slices.Contains(terms, term) {
			terms = append(terms, term)
		}
	}
	roles := ref.roles
	if len(roles) == 0 {
		roles = []string{}
	}
	matches, err := e.searchSessionMessages(search, before, roles, anchors, terms)
	if err != nil {
		if search.Err() != nil && ctx.Err() == nil {
			return "search", nil
		}
		return "", err
	}
	if len(matches) == 0 {
		return "search", nil
	}
	if matches[0].anchors >= 2 && (len(matches) == 1 || matches[0].anchors > matches[1].anchors) {
		submit([]sessionMessage{matches[0].sessionMessage})
		return "search", nil
	}

	// Reuse Intent for multiple plausible hits. Keep the existing attachment and
	// tool plan, whose candidate numbering has not changed.
	var messages []sessionMessage
	for _, match := range matches {
		messages = append(messages, match.sessionMessage)
	}
	refined := *evidence
	refined.messages, refined.refined = e.numberSessionMessages(messages), true
	followup, _, _, err := e.classifyTurn(search, question, refined, before, answers)
	if err != nil && !(search.Err() != nil && ctx.Err() == nil) {
		return "", err
	}
	if err == nil {
		switch {
		case followup.Clarify && len(followup.Questions) > 0 && oneOf(intent.Web, "", "none"):
			intent.Clarify, intent.Questions = true, followup.Questions
		case !followup.Clarify && len(followup.MessageIDs) > 0:
			evidence.messages, intent.MessageIDs = refined.messages, followup.MessageIDs
		}
	}
	return "search", nil
}
