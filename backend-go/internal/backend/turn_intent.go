package backend

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"personal-agent/backend-go/internal/skills"
	"personal-agent/backend-go/internal/timeouts"
)

const maxSearchTopic = 128
const maxFetches = 3

var explicitPageRead = regexp.MustCompile(`(?i)^(?:(?:请|麻烦|帮我|再|重新)\s*)*(?:打开|读取|访问)|^(?:(?:please|(?:can|could|would) you)\s+)?(?:open|reopen|fetch|read|visit)\b`)
var historicalPageVersion = regexp.MustCompile(`(?i)快照|旧版|历史版本|之前的版本|当时的版本|\b(?:snapshot|(?:earlier|old|previous|saved) version)\b`)

var invalidIntent = problem(502, "INTENT_INVALID", "Invalid structured intent")
var urlPattern = regexp.MustCompile(`(?i)[a-z][a-z0-9+.-]*://[^\s<>"“”‘’）。，；！、？！\x{3000}]+`)
var quotedText = regexp.MustCompile(`「[^」]*」|“[^”]*”|"[^"]*"|«[^»]*»|『[^』]*』|‘[^’]*’`)
var explicitAgentDelegation = regexp.MustCompile(`(?i)(?:^|[，。！？；：,.;:!\n]|\s)(?:(?:请|帮我|麻烦|明确|现在)\s*)*(?:开|开启|启用|启动|创建|派|安排|让|委派|唤醒)\s*[^，。！？；：,.;:!\n]{0,28}(?:子\s*agents?\b|子智能体|子代理)|(?:^|[;.!?\n])\s*(?:please\s+)?(?:spawn|launch|start|create|assign|wake|delegate to|have)\s+[^;.!?\n]{0,35}\b(?:sub[- ]?agents?|child agents?)\b`)
var noAgentDelegation = regexp.MustCompile(`(?i)(?:不要|不需要|无需|不必|不能|请勿|别|禁止|不用)(?:[^，。！？；,.;!?\n]{0,16})(?:委派|子\s*agents?\b|子智能体|子代理)|\b(?:do not|don't|no need to|never|without)\s+[^;.!?\n]{0,35}(?:delegat|sub[- ]?agent|child agent)`)
var noWeb = regexp.MustCompile(`(?i)(?:请勿|请不要|别|不用|不要|禁止|无需|不必|不能|不允许|避免)(?:再|使用|进行任何|进行|调用|主动)?\s*(?:联网|搜索|上网|查网|在线查|查阅网页|访问网页|使用网页|网页搜索|浏览网页|网络检索|网上查找)|仅(?:使用|根据)(?:附件|我提供的|下文|以下)|\b(?:do not|don't|never|without|no need to|please refrain from|no)\s+(?:use (?:the )?(?:internet|web)|brows(?:e|ing)|go online|search(?: the web)?|web (?:search|access)|browsing|internet access|access (?:the )?(?:web|internet))\b`)
var broadWebQuestion = regexp.MustCompile(`(?i)最新进展|最新动态|近期进展|行业动态|综合对比|综合比较|多个(?:来源|信源)|多方(?:来源|信源|对比)|\b(?:latest developments|recent developments|recent advances|industry trends|compare across|multiple sources)\b`)
var privateSearchText = regexp.MustCompile(`(?i)https?://|www\.|[^\s@]+@[^\s@]+|\b[0-9]{3}[-‐‑–][0-9]{4}\b|\b[0-9]{3}[-‐‑– ][0-9]{3}[-‐‑– ][0-9]{4}\b|\b[0-9]{7,}\b|(?:密码|令牌|api\s*key|password|secret|bearer)\s*[:：=]|\bsk-[a-z0-9_-]{8,}`)

type intentLink struct {
	ID              int    `json:"id"`
	Label           string `json:"label"`
	Current         bool   `json:"current"`
	URL             string `json:"-"`
	SnapshotKind    string `json:"snapshotKind,omitempty"`
	SnapshotTitle   string `json:"snapshotTitle,omitempty"`
	SnapshotSummary string `json:"snapshotSummary,omitempty"`
	SnapshotDate    string `json:"snapshotDate,omitempty"`
	LastUsedDate    string `json:"lastUsedDate,omitempty"`
	SnapshotID      string `json:"-"`
}

type intentQuestion struct {
	mcpRefresh        bool
	CanDelegate       bool                  `json:"canDelegate,omitempty"`
	MCP               []mcpIntentTool       `json:"mcpTools,omitempty"`
	MCPAuto           bool                  `json:"mcpAuto,omitempty"`
	Clarification     *clarificationContext `json:"clarification,omitempty"`
	ExportFormats     []string              `json:"exportFormats,omitempty"`
	ExportRange       *exportTableRange     `json:"exportRange,omitempty"`
	HasExportSource   bool                  `json:"hasExportSource,omitempty"`
	PriorExportFormat string                `json:"priorExportFormat,omitempty"`
	Question          string                `json:"question"`
	HasAttachments    bool                  `json:"hasAttachments"`
	WebAllowed        bool                  `json:"webAllowed"`
	Links             []intentLink          `json:"linkCandidates"`
	Date              string                `json:"date"`
	ReferenceTime     string                `json:"referenceTime,omitempty"`
	TimeZone          string                `json:"timeZone,omitempty"`
	Attachments       []intentAttachment    `json:"attachments,omitempty"`
	SessionFiles      []intentSessionFile   `json:"sessionFiles,omitempty"`
	SessionRefined    bool                  `json:"sessionRefined,omitempty"`
	SessionSummary    string                `json:"sessionSummary,omitempty"`
	SessionMessages   []sessionMessage      `json:"sessionMessages,omitempty"`
	Skills            []skillCandidate      `json:"skills,omitempty"`
	PriorSkill        string                `json:"priorSkill,omitempty"`
	RequestedSkill    string                `json:"requestedSkill,omitempty"`

	LocalWorkspace *localIntentCapabilities `json:"localWorkspace,omitempty"`
}

type localIntentCapabilities struct {
	Bound       bool `json:"bound"`
	Files       bool `json:"files"`
	Commands    bool `json:"commands"`
	BrowserRead bool `json:"browserRead,omitempty"`
	BrowserPage bool `json:"browserPage,omitempty"`
}

type turnIntent struct {
	Delegate      bool                    `json:"delegate,omitempty"`
	MCP           []toolRequest           `json:"mcp,omitempty"`
	MCPNeeded     bool                    `json:"mcpNeeded,omitempty"`
	Questions     []clarificationQuestion `json:"questions,omitempty"`
	Export        *intentExport           `json:"export,omitempty"`
	Skill         *skillSelection         `json:"skill,omitempty"`
	Web           string                  `json:"web"`
	Attachment    bool                    `json:"attachment"`
	AttachmentIDs []int                   `json:"attachmentIds,omitempty"`
	RecallQuery   string                  `json:"recallQuery,omitempty"`
	ImageSearch   string                  `json:"imageSearch,omitempty"`
	MessageIDs    []int                   `json:"messageIds,omitempty"`
	Clarify       bool                    `json:"clarify"`
	Links         []int                   `json:"links"`
	Topic         string                  `json:"topic"`
	EvidenceQuery string                  `json:"evidenceQuery,omitempty"`
	Tools         []toolRequest           `json:"tools,omitempty"`
	Vision        []visionRequest         `json:"vision,omitempty"`

	NeedsLocalWorkspace *bool `json:"needsLocalWorkspace,omitempty"`
	ListSkills          bool  `json:"listSkills,omitempty"`
}

func normalizeWebURL(raw string) string {
	if len(raw) > 8192 || strings.ContainsAny(raw, "\\") || strings.ContainsFunc(raw, unicode.IsSpace) {
		return ""
	}
	u, err := url.Parse(raw)
	if err != nil || !oneOf(u.Scheme, "http", "https") || u.User != nil || u.Hostname() == "" {
		return ""
	}
	u.Host = strings.ToLower(u.Host)
	if (u.Scheme == "https" && u.Port() == "443") || (u.Scheme == "http" && u.Port() == "80") {
		u.Host = strings.TrimSuffix(u.Host, ":"+u.Port())
	}
	if u.Path == "" {
		u.Path = "/"
	}
	u.Fragment, u.RawFragment, u.ForceQuery = "", "", false
	return u.String()
}

func linkCandidates(question string, history []string) ([]intentLink, bool) {
	links := make([]intentLink, 0, 12)
	unsupported := false
	seen := make(map[string]bool)
	add := func(text string, current bool) {
		for _, raw := range urlPattern.FindAllString(text, -1) {
			value := normalizeWebURL(strings.TrimRight(raw, ".,;!)]?"))
			if value == "" {
				unsupported = unsupported || current
				continue
			}
			if seen[value] || len(links) == cap(links) {
				continue
			}
			seen[value] = true
			label, _, _ := strings.Cut(value, "?")
			// The model receives numbered candidates with the query string removed.
			runes := []rune(label)
			links = append(links, intentLink{ID: len(links) + 1, Label: string(runes[:min(256, len(runes))]), Current: current, URL: value})
		}
	}
	add(question, true)
	if len(links) == 0 && !unsupported {
		for _, prior := range history {
			add(prior, false)
		}
	}
	return links, unsupported
}

func (i turnIntent) searches() bool {
	return oneOf(i.Web, "search", "search_then_read", "search_then_read_multiple", "read_then_search")
}
func (i turnIntent) usesSnapshot() bool {
	return oneOf(i.Web, "reuse_snapshot", "supplement_snapshot", "refresh_snapshot")
}
func (i turnIntent) reads() bool { return oneOf(i.Web, "read", "read_then_search") }

func parseTurnIntent(raw string, question intentQuestion) (turnIntent, error) {
	var i turnIntent
	raw = strings.TrimSpace(raw)
	decoder := json.NewDecoder(strings.NewReader(raw))
	if first, err := decoder.Token(); len(raw) > 16384 || err != nil || first != json.Delim('{') {
		return i, invalidIntent
	}
	fields := map[string]any{"web": &i.Web, "attachment": &i.Attachment, "clarify": &i.Clarify, "links": &i.Links, "topic": &i.Topic}
	optional := map[string]any{"delegate": &i.Delegate, "needsLocalWorkspace": &i.NeedsLocalWorkspace, "listSkills": &i.ListSkills, "attachmentIds": &i.AttachmentIDs, "messageIds": &i.MessageIDs, "imageSearch": &i.ImageSearch, "recallQuery": &i.RecallQuery, "evidenceQuery": &i.EvidenceQuery, "tools": &i.Tools, "vision": &i.Vision, "skill": &i.Skill, "export": &i.Export, "questions": &i.Questions, "mcp": &i.MCP, "mcpNeeded": &i.MCPNeeded}
	for decoder.More() {
		key, err := decoder.Token()
		if err != nil {
			return i, invalidIntent
		}
		name := key.(string)
		target, exists := fields[name]
		if !exists {
			target, exists = optional[name]
		}
		var value json.RawMessage
		if !exists || decoder.Decode(&value) != nil || string(value) == "null" {
			return i, invalidIntent
		}
		fieldDecoder := json.NewDecoder(bytes.NewReader(value))
		fieldDecoder.DisallowUnknownFields()
		if fieldDecoder.Decode(target) != nil {
			return i, invalidIntent
		}
		delete(fields, name)
		delete(optional, name)
	}
	if len(fields) != 0 || !json.Valid([]byte(raw)) || !oneOf(i.Web, "none", "search", "read", "search_then_read", "search_then_read_multiple", "read_then_search", "reuse_snapshot", "supplement_snapshot", "refresh_snapshot") ||
		(i.Attachment && !question.HasAttachments) || len(i.Links) > maxFetches {
		return i, invalidIntent
	}
	if !validCandidateIDs(i.AttachmentIDs, len(question.Attachments)) ||
		len(i.MessageIDs) > maxSessionMessages || !validCandidateIDs(i.MessageIDs, len(question.SessionMessages)) || !validEvidenceQuery(i.ImageSearch) || !validEvidenceQuery(i.RecallQuery) {
		return i, invalidIntent
	}
	if len(i.AttachmentIDs) > 0 {
		i.Attachment = true
	}
	if len(i.Questions) > 0 && (!i.Clarify || !validClarificationQuestions(i.Questions) ||
		slices.ContainsFunc(i.Questions, func(item clarificationQuestion) bool { return item.ID == "session_image" })) {
		i.Questions = []clarificationQuestion{}
	}
	if question.ExportRange != nil || question.LocalWorkspace != nil {
		// The submitted range or desktop local workspace takes precedence over cloud export proposals.
		i.Export = nil
		if question.ExportRange != nil && i.Skill != nil && i.Skill.ID == skills.TableTransformID && question.RequestedSkill != skills.TableTransformID {
			i.Skill = nil
		}
	}
	if i.Export != nil && (len(question.ExportFormats) == 0 || !i.Export.valid(question)) {
		return i, invalidIntent
	}
	if i.Skill != nil && !validSkillSelection(i.Skill, question) {
		return i, invalidIntent
	}
	if len(i.Tools) > 6 || len(i.Vision) > 6 || slices.ContainsFunc(i.Tools, func(call toolRequest) bool { return !validateToolRequest(call) }) {
		return i, invalidIntent
	}
	vision, valid := validateVisionRequests(i.Vision, question.Attachments)
	if !valid {
		return i, invalidIntent
	}
	i.Vision = vision
	if !question.WebAllowed || !question.MCPAuto && len(question.MCP) == 0 {
		i.MCP = nil
		i.MCPNeeded = false
	}
	directive := quotedText.ReplaceAllString(question.Question, "")
	i.Delegate = question.CanDelegate && !i.Clarify && !noAgentDelegation.MatchString(directive) &&
		(i.Delegate || explicitAgentDelegation.MatchString(directive))
	if len(i.MCP) > 4 {
		i.MCP = nil
	}
	// Respect the current user's instruction even if a model proposes a web route.
	if !question.WebAllowed {
		switch {
		case i.usesSnapshot():
			i.Web = "reuse_snapshot"
		default:
			i.Web, i.Topic, i.Links = "none", "", []int{}
		}
	}
	if strings.ContainsFunc(i.Topic, unicode.IsControl) {
		return i, invalidIntent
	}
	i.Topic = strings.Join(strings.Fields(i.Topic), " ")
	if utf8.RuneCountInString(i.Topic) > maxSearchTopic ||
		privateSearchText.MatchString(i.Topic) || (!i.searches() && i.Topic != "") || (!i.reads() && !i.usesSnapshot() && len(i.Links) != 0) || !validEvidenceQuery(i.EvidenceQuery) {
		return i, invalidIntent
	}
	for n, id := range i.Links {
		if id < 1 || id > len(question.Links) || slices.Contains(i.Links[:n], id) {
			return i, invalidIntent
		}
	}
	if i.usesSnapshot() && slices.ContainsFunc(i.Links, func(id int) bool { return question.Links[id-1].SnapshotID == "" }) {
		text := quotedText.ReplaceAllString(question.Question, "")
		switch {
		case !question.WebAllowed:
			i.Web, i.Links = "none", []int{}
		case len(i.Links) == 1 && !i.Clarify && explicitPageRead.MatchString(text) && !historicalPageVersion.MatchString(text):
			i.Web = "read"
		default:
			i.Links, i.Clarify = []int{}, true
			if i.Questions == nil {
				i.Questions = []clarificationQuestion{}
			}
		}
	}
	// A narrow search remains fast. A validated search on an explicitly broad topic
	// also asks the existing research path to open independent results.
	if oneOf(i.Web, "search", "search_then_read") && !i.Clarify && broadWebQuestion.MatchString(quotedText.ReplaceAllString(question.Question, "")) {
		i.Web = "search_then_read_multiple"
	}
	return i, nil
}

func validEvidenceQuery(query string) bool {
	return utf8.RuneCountInString(query) <= 256 && !strings.ContainsFunc(query, unicode.IsControl)
}

func (e turnExecution) recognizeIntent(ctx context.Context, question intentQuestion, models []modelSummary) (turnIntent, error) {
	candidates := orderedCandidates(models, func(m modelSummary) int { return m.IntentPriority })
	runes := []rune(question.Question)
	question.Question = string(runes[:min(len(runes), 8000)])
	var intent turnIntent
	var rejected bool
	key := "intent"
	if question.SessionRefined {
		key = "session-refine-intent"
	}
	if question.mcpRefresh {
		key = "mcp-refresh-intent"
	}
	_, err := e.auxiliary(ctx, "intent", key, "", candidates, func(attempt context.Context, input contextInput) (string, error) {
		var result struct{ Text, ModelID string }
		err := e.client.postJSON(attempt, "/internal/v1/llm/intent", e.turn.requestID, struct {
			contextInput
			intentQuestion
		}{input, question}, &result)
		if err != nil {
			if errors.Is(err, modelOutputInvalid) {
				rejected = true
				return "", invalidIntent
			}
			return "", err
		}
		next, err := parseTurnIntent(result.Text, question)
		if err != nil {
			rejected = true
			return "", err
		}
		intent = next
		// The outbound topic may contain sensitive user data. Trace its length only.
		summary := object{"web": intent.Web, "attachment": intent.Attachment,
			"clarify": intent.Clarify, "delegate": intent.Delegate, "links": intent.Links, "topicLength": utf8.RuneCountInString(intent.Topic), "toolCount": len(intent.Tools), "visionCount": len(intent.Vision)}
		if intent.NeedsLocalWorkspace != nil && question.LocalWorkspace != nil {
			summary["needsLocalWorkspace"] = *intent.NeedsLocalWorkspace
		}
		if intent.ListSkills && question.LocalWorkspace != nil {
			summary["listSkills"] = true
		}
		if modelIDPattern.MatchString(result.ModelID) && result.ModelID != input.ModelID {
			summary["actualModelId"] = result.ModelID
		}
		data, _ := marshalJSON(summary)
		return string(data), nil
	}, nil)
	if intent.Web == "" && rejected {
		intent.Web = "unknown"
	}
	return intent, err
}

func (e turnExecution) classifyTurn(ctx context.Context, question string, evidence sessionEvidence, position int64, clarification *clarificationContext) (turnIntent, []intentLink, bool, error) {
	var history []string
	linkQuestion := question
	if clarification != nil {
		var extra []string
		for _, answer := range clarification.Resolved {
			extra = append(extra, answer.Text)
		}
		extra = append(extra, clarification.Notes...)
		// Prefer a URL supplied as an answer over URLs already in the task.
		if provided, _ := linkCandidates(strings.Join(extra, "\n"), nil); len(provided) > 0 {
			linkQuestion = strings.Join(extra, "\n")
		}
	}
	links, unsupported := linkCandidates(linkQuestion, nil)
	if len(links) == 0 && !unsupported {
		var err error
		history, err = queryRows(ctx, e.db, `SELECT m.content FROM conversation_messages m
			JOIN conversation_turns t ON t.id=m.turn_id AND t.status='completed'
			WHERE m.conversation_id=$1 AND m.role='user' AND m.position<$2 AND m.content LIKE '%://%'
			ORDER BY m.position DESC LIMIT 12`, func(row rowScanner) (string, error) {
			var content string
			err := row.Scan(&content)
			return content, err
		}, e.turn.conversationID, position)
		if err != nil {
			return turnIntent{}, nil, false, err
		}
		links, _ = linkCandidates(linkQuestion, history)
	}
	if !unsupported {
		var err error
		links, err = e.addSnapshotCandidates(ctx, links, position)
		if err != nil {
			return turnIntent{}, nil, false, err
		}
	}
	modelsCtx, stop := context.WithTimeout(ctx, timeouts.Current().Control)
	models, _ := e.client.list(modelsCtx, e.turn.requestID, e.turn.version)
	stop()
	intentCtx, cancel := context.WithTimeout(ctx, timeouts.Current().AuxLLM)
	defer cancel()
	attachments, err := e.intentAttachments(ctx, evidence.files)
	for i := range attachments {
		attachments[i].Current = i < evidence.current
	}
	if err != nil {
		return turnIntent{}, nil, false, err
	}
	loc, _ := loadToolZone(questionToolZone(question, e.turn.timeZone))
	now := e.turn.queuedAt.In(loc)
	var previous *string
	err = e.db.QueryRow(ctx, `SELECT skill->>'id' FROM conversation_turns
		WHERE conversation_id=$1 AND status='completed' AND skill IS NOT NULL AND NOT skill_evidence_invalid
		ORDER BY queued_at DESC,id DESC LIMIT 1`, e.turn.conversationID).Scan(&previous)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return turnIntent{}, nil, false, err
	}
	skillCatalog, err := e.skillCandidates(ctx)
	if err != nil {
		return turnIntent{}, nil, false, err
	}
	prior := ""
	if previous != nil && slices.ContainsFunc(skillCatalog, func(item skillCandidate) bool { return item.ID == *previous }) {
		prior = *previous
	}
	var formats []string
	if e.turn.localWorkspace == nil && e.turn.dispatchKind == "interactive" && (e.turn.exportPlan == nil || e.turn.exportPlan.Format == "xlsx" && e.turn.exportPlan.Table == nil) {
		formats, err = availableExportFormats(ctx, e.db)
		if err != nil {
			return turnIntent{}, nil, false, err
		}
	}
	hasSource := false
	priorExportFormat := ""
	if len(formats) > 0 {
		_, lookupErr := latestExportSource(ctx, e.db, e.turn.conversationID, position)
		if lookupErr != nil && !errors.Is(lookupErr, pgx.ErrNoRows) {
			return turnIntent{}, nil, false, lookupErr
		}
		hasSource = lookupErr == nil
		if e.turn.exportPlan == nil {
			var previousExport *string
			lookupErr = e.db.QueryRow(ctx, `SELECT CASE WHEN t.export_result->>'status'='completed' THEN t.export_plan->>'format' END
				FROM conversation_turns t JOIN conversation_messages u ON u.id=t.user_message_id
				WHERE t.conversation_id=$1 AND t.status='completed' AND u.position<$2 AND t.clarification IS NULL
				ORDER BY u.position DESC LIMIT 1`, e.turn.conversationID, position).Scan(&previousExport)
			if lookupErr != nil && !errors.Is(lookupErr, pgx.ErrNoRows) {
				return turnIntent{}, nil, false, lookupErr
			}
			if previousExport != nil && slices.Contains(formats, *previousExport) {
				priorExportFormat = *previousExport
			}
		}
	}
	mcpTools, err := e.mcpCatalog(intentCtx, question, clarification)
	if err != nil {
		return turnIntent{}, nil, false, err
	}
	mcpAuto := e.turn.mcpMode == "auto"
	var exportRange *exportTableRange
	if e.turn.exportPlan != nil {
		exportRange = e.turn.exportPlan.Table
	}
	var local *localIntentCapabilities
	if workspace := e.turn.localWorkspace; workspace != nil {
		local = &localIntentCapabilities{
			Bound:       workspace.isBound(),
			Files:       workspace.Files,
			Commands:    workspace.Commands,
			BrowserRead: workspace.BrowserRead,
			BrowserPage: workspace.BrowserPage != nil,
		}
	}
	intent, err := e.recognizeIntent(intentCtx, intentQuestion{
		LocalWorkspace: local,
		CanDelegate:    e.turn.dispatchKind == "interactive",
		MCP:            mcpTools, MCPAuto: mcpAuto,
		ExportFormats: formats, ExportRange: exportRange, HasExportSource: hasSource, PriorExportFormat: priorExportFormat, Clarification: clarification,
		Question: question, HasAttachments: len(evidence.files) > 0, WebAllowed: !noWeb.MatchString(quotedText.ReplaceAllString(question, "")) && clarificationAllowsWeb(clarification),
		Skills: skillCatalog, RequestedSkill: e.turn.requestedSkill, PriorSkill: prior,
		Links: links, Date: now.Format(time.DateOnly), ReferenceTime: now.Format(time.RFC3339), TimeZone: loc.String(), Attachments: attachments,
		SessionFiles: evidence.history, SessionMessages: evidence.intentMessages(), SessionSummary: evidence.summary, SessionRefined: evidence.refined,
	}, models)
	if err == nil {
		if e.turn.localWorkspace == nil && e.turn.exportPlan == nil {
			resolveExportRequest(question, formats, &intent)
			if shouldInheritPriorExport(question, e.turn.requestedSkill, priorExportFormat, intent) {
				intent.Export = &intentExport{Format: priorExportFormat, Target: "current", Compose: priorExportFormat == "xlsx"}
			}
		}
		err = ctx.Err()
	}
	return intent, links, unsupported, err
}
