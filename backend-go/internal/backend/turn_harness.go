package backend

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5"
	"personal-agent/backend-go/internal/skills"

	"personal-agent/backend-go/internal/timeouts"
)

type harnessCall struct {
	ID        string   `json:"id"`
	Action    string   `json:"action"`
	Status    string   `json:"status"`
	ErrorCode string   `json:"errorCode"`
	DependsOn []string `json:"dependsOn,omitempty"`
	From      string   `json:"from,omitempty"`
	RetryOf   string   `json:"retryOf,omitempty"`
	reason    string
}

type turnHarness struct {
	turnExecution
	calls             []harnessCall
	sources           []webEvidence
	reasons           []string
	priorClarify      turnClarification
	answers           *clarificationContext
	agentSkillContext *agentTableSkillContext
}

func clarification(intent turnIntent, links []intentLink, unsupported bool) string {
	if intent.usesSnapshot() && (intent.Clarify || len(intent.Links) != 1) {
		return "ambiguous_snapshot"
	}
	if intent.reads() {
		switch {
		case unsupported && len(links) == 0:
			return "unsupported_url"
		case len(links) == 0:
			return "missing_link"
		case !links[0].Current && len(links) > 1 && len(intent.Links) != 1:
			return "ambiguous_link"
		case len(intent.Links) == 0:
			return "ambiguous_link"
		}
	}
	if intent.searches() && intent.Topic == "" {
		return "missing_topic"
	}
	if intent.Clarify {
		return "missing_details"
	}
	return ""
}

func (e turnExecution) runHarness(ctx context.Context, storage *objectStorage, budget modelBudget, input *chatInput,
	question message, position int64, background []message) error {
	h := turnHarness{turnExecution: e, calls: []harnessCall{}}
	e.turn.directReply = ""
	e.turn.clarification = nil
	if e.turn.mcpSelection != nil && e.turn.mcpSelection.Reply != nil {
		reply := e.turn.mcpSelection.Reply
		plan, err := readMCPPlan(ctx, e.db, e.turn.accountID, e.turn.conversationID, reply.TurnID, true)
		if err != nil {
			return err
		}
		if plan.Attachments {
			files, err := turnAttachments(ctx, h.db, h.turn)
			if err != nil {
				return err
			}
			if err := h.attachments(ctx, storage, budget, input, question, files, nil); err != nil {
				return err
			}
		}
		return h.runMCP(ctx, budget, input, background, plan, reply.Decision)
	}
	var prior turnClarification
	var answers *clarificationContext
	if e.turn.clarificationReply != nil {
		request, response, original, err := e.resumeClarification(ctx, question.Content)
		if err != nil {
			return err
		}
		prior, answers = request, &response
		h.priorClarify, h.answers = prior, answers
		question.Content = original
		input.Messages[len(input.Messages)-1] = question
	}
	definition, _, activation, err := h.selectedSkill(ctx, nil)
	if err != nil {
		return err
	}
	if e.turn.dispatchKind == "interactive" && definition.ID == "" && e.turn.exportPlan == nil && answers == nil {
		ref := historicalMessageReference(question.Content)
		if ref.quotesWholeMessage(question.Content) {
			selected, err := e.numberedSessionMessages(ctx, position, ref)
			if err != nil {
				return err
			}
			return h.quoteNumberedMessage(ctx, input, selected, ref, position, question.Content)
		}
	}
	customSkill := definition.ID != "" && !knownSkill(definition.ID)
	if definition.ID == skills.CreatorID || customSkill {
		revision, _ := ctx.Value(skillRevisionKey{}).(int64)
		metadata := object{"id": definition.ID, "name": definition.Name, "version": definition.Version, "activation": activation, "status": "running"}
		if err := h.saveSkill(ctx, metadata, nil, revision); err != nil {
			return err
		}
		if definition.ID == skills.CreatorID {
			input.createSkill = true
			input.SkillInstructions = definition.Instructions
		} else {
			input.SkillInstructions = customSkillInstructions
		}
	}
	chosenImages := selectedSessionFiles(answers, "session_image", "image_")
	chosenFiles := selectedSessionFiles(answers, "session_file", "file_")
	files, err := conversationAttachments(ctx, e.db, e.turn.conversationID, e.turn.TurnID, append(append(slices.Clone(prior.AttachmentIDs), chosenImages...), chosenFiles...))
	if err != nil {
		return err
	}
	if definition.ID != skills.TableTransformID && slices.ContainsFunc(files, func(f turnAttachment) bool { return oneOf(documentKind(f.name, f.mime), "xlsx", "csv", "pptx") }) {
		files, err = h.prepareAttachments(ctx, files)
		if err != nil {
			return err
		}
	}
	evidence, err := e.sessionEvidence(ctx, files, question.Content, position, answers, background, "")
	if err != nil {
		return err
	}
	var resolvedFile bool
	var sourceQuestion *clarificationQuestion
	if e.turn.dispatchKind == "interactive" && len(chosenImages) == 0 {
		resolvedFile, sourceQuestion = evidence.focusAttachment(question.Content, chosenFiles)
	}
	intent, links, unsupported, err := e.classifyTurn(ctx, question.Content, evidence, position, answers)
	if err != nil {
		return err
	}
	if sourceQuestion != nil {
		intent.Clarify, intent.Questions = true, []clarificationQuestion{*sourceQuestion}
	}
	if resolvedFile {
		intent.Attachment, intent.AttachmentIDs = true, []int{1}
	}
	messageRecall, err := e.resolveSessionMessages(ctx, question.Content, position, answers, background, &evidence, &intent)
	if err != nil {
		return err
	}
	if sourceQuestion == nil && messageRecall == "" && e.turn.dispatchKind == "interactive" && intent.RecallQuery != "" && len(intent.AttachmentIDs) == 0 && len(intent.MessageIDs) == 0 {
		refine, stop := context.WithTimeout(ctx, timeouts.Current().AuxLLM)
		next, err := e.sessionEvidence(refine, files, question.Content, position, answers, background, intent.RecallQuery)
		if err == nil {
			var refined turnIntent
			var refinedLinks []intentLink
			var refinedUnsupported bool
			refined, refinedLinks, refinedUnsupported, err = e.classifyTurn(refine, question.Content, next, position, answers)
			if err == nil && refined.Web != "" && refined.Web != "unknown" {
				evidence, intent, links, unsupported = next, refined, refinedLinks, refinedUnsupported
			}
		}
		expired := refine.Err() != nil
		stop()
		if err != nil && (!expired || ctx.Err() != nil) {
			return err
		}
	}
	if answers == nil && !resolvedFile {
		evidence.bindCurrentImage(question.Content, &intent)
	}
	if !intent.Clarify && len(chosenImages) == 0 && intent.ImageSearch != "" && len(intent.AttachmentIDs) == 0 && len(intent.Vision) == 0 {
		if err := h.findSessionImage(ctx, storage, evidence, &intent); err != nil {
			return err
		}
	}
	for _, id := range chosenImages {
		index := slices.IndexFunc(files, func(file turnAttachment) bool { return file.id == id && rasterImage(file.mime) })
		if index < 0 {
			intent.Clarify = true
			intent.Questions = []clarificationQuestion{{ID: "session_image", Required: true,
				Prompt: "选中的图片已经不可用。请选择另一张图片或重新上传。"}}
			continue
		}
		if !intent.Clarify && len(intent.Vision) == 0 && len(chosenImages) == 1 {
			intent.Attachment = true
			intent.AttachmentIDs = []int{index + 1}
			intent.Vision = []visionRequest{{File: index + 1, Mode: "inspect"}}
		}
	}
	tableTransform := definition.ID == skills.TableTransformID || intent.Skill != nil && intent.Skill.ID == skills.TableTransformID
	if tableTransform {
		intent.Export = nil
	}
	request := documentRequestFor(question.Content)
	if request.identify && len(files) == 1 && oneOf(intent.Web, "none", "", "unknown") &&
		(documentKind(files[0].name, files[0].mime) != "" || rasterImage(files[0].mime)) {
		// The demonstrative refers to the single uploaded attachment.
		intent.Web, intent.Attachment, intent.Clarify, intent.Questions = "none", true, false, nil
	}
	if e.turn.localWorkspace != nil && e.turn.localWorkspace.Files && sourceQuestion == nil && answers == nil &&
		intent.Clarify && intent.Web == "none" && len(intent.Links) == 0 && len(intent.MCP) == 0 && !intent.MCPNeeded {
		// Let the desktop local agent inspect the bound workspace (or tell the user
		// to bind one) instead of blocking the turn with a cloud-attachment prompt.
		intent.Clarify, intent.Questions = false, nil
	}
	if e.turn.dispatchKind == "interactive" && !input.createSkill {
		if answers != nil && oneOf(intent.Web, "", "unknown") {
			intent.Questions = answers.Pending
		}
		reason := ""
		if intent.Questions != nil || answers != nil {
			reason = clarification(intent, links, unsupported)
		}
		if e.turn.localWorkspace == nil && e.turn.exportPlan == nil && (intent.Export != nil || definition.ID == skills.GenerateID) {
			formats, err := availableExportFormats(ctx, e.db)
			if err != nil {
				return err
			}
			if clarifyExportFormat(&intent, definition.ID, answers, formats) {
				reason = exportFormatQuestionID
			}
		}
		next := nextClarification(e.turn.TurnID, prior, answers, intent, reason, files)
		if next != nil {
			e.turn.clarification = next
			stage := executionStep{key: "harness", kind: "harness"}
			summary, _ := marshalJSON(object{"terminal": "clarify", "reason": reason, "questionCount": len(next.Questions)})
			if err := recordStep(ctx, e.db, e.turn, stage, "running", "", ""); err != nil {
				return err
			}
			return h.finish(ctx, stage, string(summary), false)
		}
	}
	if answers != nil {
		data, err := marshalJSON(answers)
		if err != nil {
			return err
		}
		input.Messages = append(input.Messages[:len(input.Messages)-1],
			message{"user", "Use the following user-provided clarifications for the final request. A skipped optional item can use a reasonable stated assumption. If essential information is unavailable, explain the limitation and answer the parts that are possible. Clarifications: " + string(data)},
			question)
	}
	if intent.Export != nil && definition.ID != "" && definition.ID != skills.GenerateID {
		intent.Export.Target, intent.Export.Table = "current", nil
	}
	if err := h.pinExport(ctx, intent.Export, position, evidence.files); err != nil {
		return err
	}
	if e.turn.exportPlan != nil && e.turn.exportPlan.SourceMessageID != "" {
		return nil
	}
	documentFiles := evidence.documentFiles(intent, request)
	if e.turn.exportPlan != nil {
		revision, _ := ctx.Value(skillRevisionKey{}).(int64)
		e.turn.exportRevision = &revision
		configuredSkill := definition.ID
		if configuredSkill == "" && intent.Skill != nil {
			configuredSkill = intent.Skill.ID
		}
		plan := e.turn.exportPlan
		e.turn.exportFromAnswer = configuredSkill != "" && configuredSkill != skills.GenerateID
		if plan.Format == "xlsx" {
			e.turn.exportFromAnswer = plan.Table == nil && (e.turn.exportFromAnswer || plan.Compose ||
				len(documentFiles) > 0 && !slices.ContainsFunc(documentFiles, func(file turnAttachment) bool {
					return oneOf(documentKind(file.name, file.mime), "xlsx", "csv")
				}))
		}
		e.turn.exportCanKeepAnswer = e.turn.exportPlan.Format != "xlsx" || e.turn.exportFromAnswer
		if e.turn.exportPlan.Format == "xlsx" && !e.turn.exportFromAnswer && intent.Clarify {
			return problem(422, "EXPORT_SELECT_TABLE", "请指定要导出的来源、工作表和行列范围。")
		}
	}
	agentCreatorChain := input.createSkill && (intent.Delegate || len(intent.Tools) > 0 || len(intent.MCP) > 0 || e.turn.agentDeadline != nil)
	if input.createSkill && !agentCreatorChain {
		return nil
	}
	agentFileChain := e.turn.agentDeadline != nil || e.turn.dispatchKind == "interactive" && e.turn.exportPlan != nil &&
		e.turn.exportPlan.Table == nil && e.turn.exportPlan.SourceMessageID == "" &&
		oneOf(definition.ID, "", skills.GenerateID) && (intent.Skill == nil || intent.Skill.ID == skills.GenerateID) &&
		(intent.Delegate || len(intent.MCP) > 0 || intent.MCPNeeded)
	selectedSkillID := definition.ID
	if selectedSkillID == "" && intent.Skill != nil {
		selectedSkillID = intent.Skill.ID
	}
	hasAgentSteps := intent.Delegate || len(intent.Tools) > 0 || len(intent.MCP) > 0
	agentSkillChain := e.turn.dispatchKind == "interactive" && agentInlineSkill(selectedSkillID) && hasAgentSteps
	agentTableChain := e.turn.dispatchKind == "interactive" && tableTransform && hasAgentSteps
	if agentSkillChain || agentTableChain || agentCreatorChain {
		input.agentPreferredSkill = selectedSkillID
	}
	input.exportRangeReview = e.turn.dispatchKind == "interactive" && !input.createSkill &&
		e.turn.exportPlan != nil && e.turn.exportPlan.Table != nil && (len(intent.MCP) > 0 || intent.MCPNeeded || e.turn.agentDeadline != nil)
	localWorkspace := e.turn.localWorkspace
	// An absent decision preserves desktop tool discovery when intent is unavailable
	// or an older Runtime did not return the field. MCP still uses the agent path.
	localAgentChain := localWorkspace != nil &&
		(localWorkspace.Files || localWorkspace.Commands) &&
		(intent.NeedsLocalWorkspace == nil || *intent.NeedsLocalWorkspace || len(intent.MCP) > 0 || intent.MCPNeeded)
	browserDevice := localWorkspace.allows(localBrowserTool)
	webPermitted := !prohibitsWeb(question.Content) && clarificationAllowsWeb(answers)
	browserCapable := browserDevice && webPermitted
	refresh := intent.Web == "refresh_snapshot" || intent.Web == "supplement_snapshot" &&
		len(intent.Links) == 1 && intent.Links[0] > 0 && intent.Links[0] <= len(links) &&
		links[intent.Links[0]-1].SnapshotKind == "search_summary"
	browserChain := browserCapable && (intent.searches() || intent.reads() || refresh)
	agentCapabilityChain := localAgentChain || browserChain || agentFileChain || agentSkillChain || agentCreatorChain || agentTableChain || input.exportRangeReview
	if !agentCapabilityChain && (definition.ID != "" || intent.Skill != nil || e.turn.exportPlan != nil) && len(intent.MCP) > 0 {
		if err := h.noteMCPFailure(ctx, budget, input, background, "MCP_SKILL_UNSUPPORTED"); err != nil {
			return err
		}
		intent.MCP = nil
	}
	if len(documentFiles) > 0 && !intent.Clarify && (intent.Attachment || request.referencesAttachment || len(intent.Vision) > 0 ||
		slices.ContainsFunc(intent.Tools, func(call toolRequest) bool { return strings.HasPrefix(call.Name, "table_") })) {
		input.sessionAttachmentIDs = turnAttachmentIDs(documentFiles)
	}
	reopened := slices.ContainsFunc(documentFiles, func(file turnAttachment) bool {
		return !slices.ContainsFunc(files, func(current turnAttachment) bool { return current.id == file.id })
	})
	if (reopened || len(chosenImages) > 0 || len(chosenFiles) > 0) && !intent.Clarify {
		intent.Attachment = true
		e.turn.recalledAttachments = turnAttachmentIDs(documentFiles)
		input.reusedAttachmentIDs = append(input.reusedAttachmentIDs, e.turn.recalledAttachments...)
	}
	var recalledMessages []string
	if !intent.Clarify {
		recalledMessages, err = h.addSessionMessages(ctx, budget, input, evidence, intent.MessageIDs)
		if err != nil {
			return err
		}
	}
	if !customSkill && !agentCapabilityChain {
		if e.turn.exportPlan != nil && definition.ID == "" && intent.Skill == nil {
			intent.Skill = &skillSelection{ID: skills.GenerateID}
		}
		skillQuestion := question
		if !clarificationAllowsWeb(answers) {
			skillQuestion.Content += "\n不要联网。"
		}
		if handled, err := h.trySkill(ctx, storage, budget, input, skillQuestion, documentFiles, links, intent, background); handled || err != nil {
			return err
		}
	}
	terminal, reason := "answer", ""
	if e.turn.exportPlan != nil && len(files) > 0 {
		intent.Attachment = true
	}
	if intent.Web == "" || intent.Web == "unknown" {
		// When Intent is unavailable, preserve local document Q&A and ask for
		// clarification on underspecified requests. Never infer web permissions.
		if intent.Web == "unknown" {
			terminal = "clarify"
		}
		intent = turnIntent{Web: "unknown", Attachment: len(documentFiles) > 0}
		reason = "intent_invalid"
	} else if reason = clarification(intent, links, unsupported); reason != "" {
		terminal = "clarify"
	}
	search := terminal == "answer" && intent.searches()
	read := terminal == "answer" && intent.reads()
	plan := object{"web": intent.Web, "attachment": intent.Attachment, "attachmentReread": reopened, "candidateIds": intent.Links,
		"attachmentIds": turnAttachmentIDs(documentFiles), "messageIds": recalledMessages,
		"toolCount": len(intent.Tools), "visionCount": len(intent.Vision), "search": search, "read": read || (search && oneOf(intent.Web, "search_then_read", "search_then_read_multiple"))}
	if messageRecall != "" {
		plan["messageRecall"] = messageRecall
	}
	planJSON, _ := marshalJSON(plan)
	stage := executionStep{key: "harness", kind: "harness"}
	if err := recordStep(ctx, e.db, e.turn, stage, "running", string(planJSON), ""); err != nil {
		return err
	}
	if reopened && terminal == "answer" {
		documentFiles, err = h.prepareAttachments(ctx, documentFiles)
		if err != nil {
			return err
		}
		for _, file := range documentFiles {
			index := slices.IndexFunc(evidence.files, func(candidate turnAttachment) bool { return candidate.id == file.id })
			evidence.files[index] = file
		}
	}
	explicitLocalImages := e.turn.localWorkspace != nil && len(files) > 0
	visionRequests := intent.Vision
	if len(visionRequests) == 0 {
		visionRequests = remapVisionRequests(h.resolveVisionRequests(ctx, documentFiles, nil, request.identify || reopened || explicitLocalImages), documentFiles, evidence.files)
	}
	if intent.Attachment || ((terminal == "answer" || reason == "intent_invalid") && (len(visionRequests) > 0 || slices.ContainsFunc(intent.Tools, func(call toolRequest) bool { return strings.HasPrefix(call.Name, "table_") }))) {
		if err := h.attachments(ctx, storage, budget, input, question, documentFiles, remapVisionRequests(visionRequests, evidence.files, documentFiles)); err != nil {
			return err
		}
	}
	browserAgent := false
	if terminal == "answer" {
		if localWorkspace != nil && intent.ListSkills {
			if err := h.addDesktopSkillCatalog(ctx, budget, input, background); err != nil {
				return err
			}
		}
		// Tool results are obtained in the execution loop for delegated turns.
		// Existing skill/export and web preparation retain their own entry paths.
		delegated := agentCapabilityChain || intent.Delegate && input.SkillInstructions == "" &&
			!intent.usesSnapshot() && e.turn.exportPlan == nil
		browserAgent = delegated && browserCapable
		if delegated {
			if input.exportRangeReview {
				e.turn.exportFromAnswer, e.turn.exportCanKeepAnswer = false, false
			}
			input.agentFiles = append([]turnAttachment{}, evidence.files...)
			for _, call := range intent.MCP {
				if _, valid := prepareMCPInvocation(e.turn.mcpCatalog, call); valid {
					input.agentMCPPlan = append(input.agentMCPPlan, call)
				}
			}
			if webPermitted {
				e.turn.agentWeb = &agentWebScope{links: links}
			}
			input.agentClarification, input.agentClarificationAnswers = prior, answers
			input.agentEvidenceRevision, _ = ctx.Value(skillRevisionKey{}).(int64)
		}
		if !delegated && len(intent.MCP) > 0 {
			mcpPlan, err := h.planMCP(ctx, intent)
			if err != nil || h.turn.mcpPlan != nil {
				return err
			}
			if err := h.runMCP(ctx, budget, input, background, mcpPlan, ""); err != nil {
				return err
			}
		} else if !delegated && intent.MCPNeeded {
			if err := h.noteMCPUnavailable(ctx, budget, input, background); err != nil {
				return err
			}
		}
		if !delegated || localWorkspace != nil {
			if err := h.runTools(ctx, budget, input, background, evidence.files, intent.Tools, questionToolZone(question.Content, h.turn.timeZone)); err != nil {
				return err
			}
		}
		if err := h.runVision(ctx, storage, budget, input, background, question.Content, evidence.files, visionRequests, visionExecution{}); err != nil {
			return err
		}
	} else if reason == "intent_invalid" && len(visionRequests) > 0 {
		if err := h.runVision(ctx, storage, budget, input, background, question.Content, evidence.files, visionRequests, visionExecution{}); err != nil {
			return err
		}
	}
	snapshot := terminal == "answer" && intent.usesSnapshot()
	if snapshot {
		selected := links[intent.Links[0]-1]
		source, err := readWebSnapshot(e.db.QueryRow(ctx, `SELECT `+snapshotMetadata+`,s.content
			FROM conversation_web_snapshots s WHERE s.conversation_id=$1 AND s.id=$2`, e.turn.conversationID, selected.SnapshotID))
		if err != nil {
			return err
		}
		h.sources = append(h.sources, source)
	}
	fetchSnapshot := snapshot && (intent.Web == "refresh_snapshot" || (intent.Web == "supplement_snapshot" && h.sources[0].Kind == "search_summary"))
	if !browserAgent && (!browserDevice || webPermitted) && (search || read || fetchSnapshot) {
		configured, err := builtinCredentialStatus(ctx, e.db)
		if err != nil {
			return err
		}
		if configured {
			if err := h.research(ctx, intent, links); err != nil {
				return err
			}
		} else {
			h.reasons = append(h.reasons, "missing_key")
		}
	}
	if !browserAgent && fetchSnapshot && len(h.sources) == 1 {
		issue := "snapshot_unverified"
		if intent.Web == "refresh_snapshot" {
			issue = "latest_unverified"
		}
		h.reasons = append([]string{issue}, h.reasons...)
	}
	if len(h.reasons) > 0 && terminal == "answer" {
		terminal, reason = "degraded", h.reasons[0]
	}
	if reason != "" && terminal != "answer" {
		notes := append([]string{reason}, h.reasons...)
		addHarnessNotes(budget, input, background, terminal, notes)
	}
	webUsed := search || read || snapshot
	if webUsed {
		evidence := preferredWebSources(h.sources, intent.Web == "refresh_snapshot")
		query := intent.EvidenceQuery
		if intent.Web == "refresh_snapshot" || broadWebQuestion.MatchString(quotedText.ReplaceAllString(question.Content, "")) {
			query = ""
		}
		// Leave room for the answer to be replayed with the next question.
		webBudget := budget
		webBudget.ContextWindow -= min(512, budget.inputLimit()/8)
		input.webSubmissions = append([]webSubmission{}, selectWebContext(webBudget, input, background, evidence, query)...)
		if len(input.webSubmissions) == 0 && len(evidence) > 0 {
			input.webSubmissions = append(input.webSubmissions, selectWebContext(budget, input, background, evidence, query)...)
		}
		if len(input.webSubmissions) < len(evidence) {
			h.reasons = append(h.reasons, "context_limit")
			if terminal == "answer" {
				terminal, reason = "degraded", "context_limit"
				addHarnessNotes(budget, input, background, terminal, []string{reason})
			}
		}
	}
	if customSkill && !agentSkillChain {
		input.Messages[len(input.Messages)-1].Content = question.Content
		if err := applyCustomSkill(input, definition); err != nil {
			return err
		}
	}
	summary, _ := marshalJSON(object{"plan": json.RawMessage(planJSON), "terminal": terminal, "reason": reason, "issues": h.reasons})
	return h.finish(ctx, stage, string(summary), webUsed)
}

func (h *turnHarness) attachments(ctx context.Context, storage *objectStorage, budget modelBudget, input *chatInput, question message, files []turnAttachment, vision []visionRequest) error {
	if len(files) == 0 {
		return nil
	}
	files, err := h.prepareAttachments(ctx, files)
	if err != nil {
		return err
	}
	request := documentRequestFor(question.Content)
	ocrCtx, cancel := context.WithTimeout(ctx, timeouts.Current().Recognition)
	ocrFiles := slices.DeleteFunc(slices.Clone(files), func(file turnAttachment) bool {
		return visualOnlyAttachment(file, files, vision)
	})
	err = h.recognizeAttachments(ocrCtx, storage, ocrFiles, request.pages)
	expired := errors.Is(ocrCtx.Err(), context.DeadlineExceeded)
	cancel()
	if err != nil && !(expired && ctx.Err() == nil) {
		return err
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if h.answers != nil {
		input.reusedAttachmentIDs = append(input.reusedAttachmentIDs, turnAttachmentIDs(files)...)
	}
	textFiles := slices.DeleteFunc(slices.Clone(files), func(file turnAttachment) bool {
		return visualOnlyAttachment(file, files, vision)
	})
	if scopes := scopedDocumentReading(question.Content, textFiles); len(scopes) > 0 {
		return h.readDocumentScopes(ctx, budget, input, question.Content, textFiles, scopes)
	}
	excerpts, coverage, err := attachedDocumentExcerpts(ctx, h.db, h.turn, files, question.Content, request)
	if err != nil {
		return err
	}
	var ocrFailed bool
	if err := h.db.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM conversation_turn_steps s
		WHERE s.turn_id=$1 AND s.kind IN ('ocr','document') AND s.status='failed'
        AND NOT EXISTS (SELECT 1 FROM conversation_turn_steps retry WHERE retry.turn_id=s.turn_id
            AND retry.step_key=s.step_key||':retry' AND retry.status='completed'))`, h.turn.TurnID).Scan(&ocrFailed); err != nil {
		return err
	}
	messages, selected, err := documentQuestion(budget, *input, excerpts, request.identify)
	budgetLimited := errors.Is(err, contextTooLarge)
	if err != nil && !budgetLimited {
		return err
	}
	if !budgetLimited {
		input.Messages = messages
		for _, excerpt := range selected {
			input.addAttachmentLink(excerpt.AttachmentID, excerpt.File, excerpt.URL, false)
		}
	}
	return h.recordDocumentCoverage(ctx, budget, input, files, vision, request, coverage, selected, expired || ocrFailed, budgetLimited)
}

func visualOnlyAttachment(file turnAttachment, files []turnAttachment, vision []visionRequest) bool {
	return rasterImage(file.mime) && slices.ContainsFunc(vision, func(request visionRequest) bool {
		return !request.OCR && files[request.File-1].id == file.id
	})
}

func (h *turnHarness) recordDocumentCoverage(ctx context.Context, budget modelBudget, input *chatInput, files []turnAttachment, vision []visionRequest,
	request documentRequest, coverage []documentCoverage, selected []documentExcerpt, recognitionFailed, budgetLimited bool) error {
	coverage = slices.DeleteFunc(coverage, func(item documentCoverage) bool {
		i := slices.IndexFunc(files, func(file turnAttachment) bool { return item.AttachmentID == file.id })
		return i >= 0 && visualOnlyAttachment(files[i], files, vision)
	})
	if len(coverage) == 0 {
		return nil
	}
	missing, partial := false, false
	for i := range coverage {
		item := &coverage[i]
		for _, excerpt := range selected {
			if excerpt.AttachmentID != item.AttachmentID {
				continue
			}
			item.SubmittedSegments++
			if excerpt.Page != nil && !slices.Contains(item.SubmittedPages, *excerpt.Page) {
				item.SubmittedPages = append(item.SubmittedPages, *excerpt.Page)
			}
			if excerpt.shortened {
				item.ShortenedSegments++
			}
		}
		slices.Sort(item.SubmittedPages)
		if item.RequestedSegments == 0 {
			missing = true
			item.Limits = append(item.Limits, "no_text_in_requested_scope")
		}
		if item.CandidateSegments < item.RequestedSegments {
			item.Limits = append(item.Limits, "candidate_limit")
		}
		if item.SubmittedSegments < item.CandidateSegments {
			item.Limits = append(item.Limits, "input_budget")
		}
		if item.ShortenedSegments > 0 {
			item.Limits = append(item.Limits, "shortened_segments")
		}
		missingPage := slices.ContainsFunc(request.pages, func(page int) bool {
			return !slices.Contains(item.SubmittedPages, page)
		})
		if missingPage || (request.overview && len(request.pages) == 0 && len(item.SubmittedPages) < item.ParsedPages) {
			item.Limits = append(item.Limits, "incomplete_page_coverage")
		}
		partial = partial || ((request.overview || len(request.pages) > 0) && len(item.Limits) > 0)
	}
	if recognitionFailed || missing {
		h.reasons = append(h.reasons, "attachment_unavailable")
	}
	if budgetLimited {
		h.reasons = append(h.reasons, "context_limit")
	} else if partial {
		h.reasons = append(h.reasons, "attachment_partial")
	}
	status, code := "completed", ""
	if len(selected) == 0 {
		status, code = "failed", "ATTACHMENT_CONTEXT_UNAVAILABLE"
		if budgetLimited {
			code = "CONTEXT_LIMIT"
		}
	}
	summary, err := marshalJSON(object{"requestedPages": request.pages, "overview": request.overview, "files": coverage})
	if err != nil {
		return err
	}
	if request.overview || len(request.pages) > 0 {
		addTurnEvidence(budget, input, nil, attachmentCoveragePrefix+string(summary))
	}
	return recordStep(ctx, h.db, h.turn, executionStep{key: "attachment-context", kind: "document"}, status, string(summary), code)
}

type webRead struct {
	url, from string
}

func (h *turnHarness) research(ctx context.Context, intent turnIntent, links []intentLink) error {
	webCtx, stop := context.WithTimeout(ctx, timeouts.Current().Standard)
	defer stop()
	var reads []string
	var searchWithoutText bool
	if intent.usesSnapshot() {
		source := h.sources[0]
		if _, err := h.readPages(ctx, webCtx, []webRead{{source.URL, "snapshot:" + source.SnapshotID}}, nil); err != nil {
			return err
		}
	}
	if intent.reads() {
		targets := make([]webRead, 0, len(intent.Links))
		for _, candidate := range intent.Links {
			link := links[candidate-1]
			targets = append(targets, webRead{link.URL, fmt.Sprintf("candidate:%d", link.ID)})
		}
		var err error
		reads, err = h.readPages(ctx, webCtx, targets, nil)
		if err != nil {
			return err
		}
	}
	if intent.searches() && webCtx.Err() == nil {
		input := builtinSearchInput{Query: intent.Topic, Count: 10}
		search, sources, err := h.call(ctx, webCtx, webSearch, input, reads, "", "")
		if err != nil {
			return err
		}
		if retryableWebFailure(search.ErrorCode) && waitBuiltinRetry(webCtx, timeouts.Current().Control) {
			search, sources, err = h.call(ctx, webCtx, webSearch, input, reads, "", search.ID)
			if err != nil {
				return err
			}
		}
		searchWithoutText = len(sources) > 0 && !slices.ContainsFunc(sources, func(source builtinSource) bool { return trim(source.Text) != "" })
		if oneOf(intent.Web, "search_then_read", "search_then_read_multiple") {
			limit := 1
			if intent.Web == "search_then_read_multiple" {
				limit = maxFetches
			}
			selected := diverseSources(sources, func(source builtinSource) string { return source.URL })
			targets := make([]webRead, 0, min(len(selected), limit))
			for _, source := range selected[:min(len(selected), limit)] {
				targets = append(targets, webRead{source.URL, "search"})
			}
			before := len(h.sources)
			if _, err := h.readPages(ctx, webCtx, targets, []string{search.ID}); err != nil {
				return err
			}
			// Search titles are sufficient to locate a page when its body was retrieved.
			searchWithoutText = searchWithoutText && len(h.sources) == before
		}
	} else if intent.searches() {
		h.reasons = append(h.reasons, "tool_timeout")
	}

	// A recovered attempt stays in the trace without reporting a limitation to the answer model.
	retried := make(map[string]bool)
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
	if searchWithoutText {
		h.reasons = append(h.reasons, "no_results")
	}
	return ctx.Err()
}

func retryableWebFailure(code string) bool {
	return oneOf(code, "BUILTIN_TIMEOUT", "BUILTIN_UNAVAILABLE")
}

func (h *turnHarness) readPages(ctx, webCtx context.Context, targets []webRead, dependencies []string) ([]string, error) {
	var ids []string
	retryIndex := -1
	for index, target := range targets {
		if webCtx.Err() != nil {
			h.reasons = append(h.reasons, "tool_timeout")
			break
		}
		call, _, err := h.call(ctx, webCtx, webFetch, builtinFetchInput{URL: target.url}, dependencies, target.from, "")
		if err != nil {
			return nil, err
		}
		if retryIndex < 0 && retryableWebFailure(call.ErrorCode) {
			retryIndex = index
		}
		ids = append(ids, call.ID)
	}
	if retryIndex >= 0 && waitBuiltinRetry(webCtx, timeouts.Current().Control) {
		target := targets[retryIndex]
		call, _, err := h.call(ctx, webCtx, webFetch, builtinFetchInput{URL: target.url}, dependencies, target.from, ids[retryIndex])
		if err != nil {
			return nil, err
		}
		ids[retryIndex] = call.ID
	}
	return ids, nil
}

func (h *turnHarness) call(ctx, webCtx context.Context, kind builtinKind, input any, dependencies []string, from, retryOf string) (harnessCall, []builtinSource, error) {
	if err := ctx.Err(); err != nil {
		return harnessCall{}, nil, err
	}
	id := fmt.Sprintf("builtin:%s:%d", kind, len(h.calls)+1)
	step := executionStep{key: id, kind: string(kind), provider: builtinProvider}
	action := "search"
	if kind == webFetch {
		action = "read_link"
	}
	call := harnessCall{ID: id, Action: action, Status: "running", DependsOn: dependencies, From: from, RetryOf: retryOf}
	details := object{}
	if retryOf != "" {
		details["retryOf"] = retryOf
	}
	trace := func(result string) string {
		fields := object{"dependsOn": dependencies, "from": from, "result": result}
		if retryOf != "" {
			fields["retryOf"] = retryOf
		}
		data, _ := marshalJSON(fields)
		return string(data)
	}
	if fetch, ok := input.(builtinFetchInput); ok {
		details["sources"] = []object{{"url": fetch.URL, "title": fetch.URL}}
	}
	if err := recordStep(ctx, h.db, h.turn, step, "running", trace(""), "", details); err != nil {
		return harnessCall{}, nil, err
	}
	callCtx := webCtx
	if retryOf == "" {
		var stop context.CancelFunc
		callCtx, stop = timeouts.Reserve(webCtx, timeouts.Current().Standard)
		defer stop()
	}
	result := h.client.builtinTool(callCtx, h.turn.requestID, kind, input)
	if err := ctx.Err(); err != nil {
		return harnessCall{}, nil, err
	}
	var address string
	if fetch, ok := input.(builtinFetchInput); ok {
		address = fetch.URL
	}
	sources := normalizeBuiltinWebSources(kind, address, result)
	call.Status, call.ErrorCode = "completed", result.ErrorCode
	outcome, reason := "ok", ""
	switch {
	case call.ErrorCode != "":
		outcome, call.Status = "error", "failed"
		switch call.ErrorCode {
		case "BUILTIN_KEY_REQUIRED", "BUILTIN_CREDENTIAL_UNAVAILABLE":
			reason = "missing_key"
		case "BUILTIN_TIMEOUT":
			reason = "tool_timeout"
		case "BUILTIN_EMPTY_PAGE":
			reason, outcome = "fetch_failed", "title_only"
		default:
			if kind == webFetch {
				reason = "fetch_failed"
			} else {
				reason = "search_failed"
			}
		}
	case len(sources) == 0:
		outcome, reason = "empty", "no_results"
	case kind == webFetch && trim(sources[0].Text) == "":
		outcome, reason = "title_only", "fetch_failed"
		call.Status, call.ErrorCode = "failed", "BUILTIN_EMPTY_PAGE"
	}
	call.reason = reason
	h.calls = append(h.calls, call)
	details["result"], details["returnedCount"] = outcome, len(result.Sources)
	if result.ReturnedCount != nil && *result.ReturnedCount >= len(result.Sources) {
		details["returnedCount"] = *result.ReturnedCount
	}
	saved, err := h.saveWebStep(ctx, step, call, trace(outcome), details, sources)
	h.sources = append(h.sources, saved...)
	return call, sources, err
}

func normalizeBuiltinWebSources(kind builtinKind, address string, result builtinResult) []builtinSource {
	sources := make([]builtinSource, 0, len(result.Sources))
	if result.ErrorCode == "" || result.ErrorCode == "BUILTIN_EMPTY_PAGE" {
		for _, source := range result.Sources {
			if kind == webSearch {
				source.URL = searchEvidenceURL(source.URL)
			} else {
				source.URL = normalizeWebURL(source.URL)
			}
			if source.URL == "" || (kind == webFetch && source.URL != address) ||
				slices.ContainsFunc(sources, func(prior builtinSource) bool { return prior.URL == source.URL }) {
				continue
			}
			sources = append(sources, source)
		}
	}
	return sources
}

func (h *turnHarness) finish(ctx context.Context, stage executionStep, summary string, webUsed bool) error {
	_, err := transaction(ctx, h.db, pgx.TxOptions{}, func(tx pgx.Tx) (struct{}, error) {
		var zero struct{}
		active, err := lockGenerating(ctx, tx, h.turn)
		if err != nil {
			return zero, err
		}
		if !active {
			return zero, generationInterrupted
		}
		if err := writeStep(ctx, tx, h.turn, stage, "completed", summary, ""); err != nil || !webUsed {
			return zero, err
		}
		web := object{"calls": h.calls, "sources": []object{}}
		if len(h.calls) == 0 && slices.Contains(h.reasons, "missing_key") {
			web["errorCode"] = "BUILTIN_KEY_REQUIRED"
		}
		var public json.RawMessage
		if err := tx.QueryRow(ctx, `UPDATE conversation_messages
			SET web=$2::jsonb||jsonb_build_object('sources',COALESCE(web->'sources','[]'::jsonb)) WHERE id=$1
			RETURNING web`, h.turn.AssistantID, web).Scan(&public); err != nil {
			return zero, err
		}
		payload := h.turn.event()
		payload["web"] = public
		return zero, appendEvent(ctx, tx, h.turn.accountID, "message.web", payload)
	})
	return err
}

func addHarnessNotes(budget modelBudget, input *chatInput, background []message, terminal string, issues []string) {
	guidance := map[string]string{
		"missing_link":           "Ask the user for the link.",
		"ambiguous_snapshot":     "Ask which saved source the user means in one short question. Do not guess or verify anything yet.",
		"snapshot_unverified":    "The original page could not be read. Clearly label the available saved search summary and identify what requested facts it does not verify.",
		"latest_unverified":      "The newest version could not be verified. Say so, cite and date the old snapshot if available, and do not infer whether the page changed.",
		"ambiguous_link":         "Ask the user to specify which link to read.",
		"unsupported_url":        "Ask for a public HTTP(S) URL or pasted text.",
		"missing_topic":          "Ask for the missing entity, location, or search topic.",
		"missing_details":        "Ask a brief question for the missing details, including any ambiguous columns, date conventions, units or time zones.",
		"basic_tool_failed":      "At least one requested tool did not return a result. Explain its error and ask for missing details when needed.",
		"vision_unavailable":     "Visual inspection of the requested attachment did not complete. State what can be verified from available text or source data.",
		"intent_invalid":         "No web verification was performed. Answer if possible using available context. Ask a short clarifying question if the subject is unclear.",
		"missing_key":            "Web verification was unavailable because the platform credential is missing or inaccessible.",
		"no_results":             "The search found no usable matching sources.",
		"fetch_failed":           "At least one page had no usable body or failed to load. Search summaries may still be available.",
		"search_failed":          "The web search provider could not complete the search.",
		"tool_timeout":           "A requested web tool timed out.",
		"context_limit":          "Some sources do not fit in the answer context.",
		"attachment_unavailable": "Some requested attachments or pages did not supply usable text. State the coverage limitation. Do not infer that unseen details are absent from the attachment.",
		"attachment_partial":     "Only part of the requested document was submitted. Explain which claims the available excerpts support. Do not infer what an unread section contains.",
	}
	content := "Turn execution status: " + terminal + ". "
	seen := make(map[string]bool)
	for _, issue := range issues {
		if !seen[issue] {
			content += guidance[issue] + " "
			seen[issue] = true
		}
	}
	content += "Explain what the available evidence supports and what remains unverified. Cite only available evidence."
	last := len(input.Messages) - 1
	messages := slices.Insert(slices.Clone(input.Messages), last, message{"user", content})
	candidate := *input
	candidate.Messages = append(slices.Clone(background), messages...)
	if budget.fits(candidate) {
		input.Messages = messages
	}
}
