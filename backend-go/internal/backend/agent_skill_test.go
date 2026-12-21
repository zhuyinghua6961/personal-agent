package backend

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime/multipart"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"personal-agent/backend-go/internal/prompts"
	"personal-agent/backend-go/internal/skills"
)

func TestAgentSkillUsesCommittedResultAndCurrentPermission(t *testing.T) {
	db := integrationDB(t)
	parent := startAgentTestTurn(t, db, insertAgentTestConversation(t, db))
	ctx, stop := context.WithDeadline(t.Context(), *parent.agentDeadline)
	defer stop()
	skillID := uuid.NewString()
	parent.requestedSkill = skillID
	const instruction = "Check the invoice total in the provided data."
	if _, err := db.Exec(ctx, `INSERT INTO marketplace_skills (id,owner_id,version,name,description,input_hint,instructions)
		VALUES ($1,$2,'fixture','Invoice check','Compare actual totals','Supply totals',$3)`, skillID, parent.accountID, instruction); err != nil {
		t.Fatal(err)
	}
	if err := writeSkillState(ctx, db, parent.accountID, skillID, skillEnabled); err != nil {
		t.Fatal(err)
	}
	pinned, _, err := queuedSkillCatalog(ctx, db, parent.accountID, turnSubmission{skillID: skillID, content: "Check the total."})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(ctx, "UPDATE conversation_turns SET skill_catalog=$2 WHERE id=$1", parent.TurnID, pinned); err != nil {
		t.Fatal(err)
	}
	file := turnAttachment{id: uuid.NewString(), name: "invoice.pdf", mime: "application/pdf", status: "ready"}
	for _, statement := range []string{
		`INSERT INTO stored_objects(id,object_key,filename,content_type,size_bytes) VALUES($1,$1::uuid::text,'invoice.pdf','application/pdf',128)`,
		`INSERT INTO conversation_files(object_id,conversation_id) VALUES($1,$2)`,
		`INSERT INTO attachment_documents(attachment_id,status,segment_count,page_count) VALUES($1,'ready',1,1)`,
		`INSERT INTO attachment_document_segments(attachment_id,ordinal,source_id,page,content)
			VALUES($1,1,'p1-1',1,'The audited balance is five.')`,
	} {
		args := []any{file.id}
		if strings.Contains(statement, "$2") {
			args = append(args, parent.conversationID)
		}
		if _, err := db.Exec(ctx, statement, args...); err != nil {
			t.Fatal(err)
		}
	}
	var calls atomic.Int32
	runtime := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var input chatInput
		if err := json.NewDecoder(r.Body).Decode(&input); err != nil || input.AgentStep == nil ||
			input.BillingPurpose != "platform" || input.BillingAttempt != "" {
			t.Errorf("unexpected Skill request: %+v %v", input, err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		var output string
		switch calls.Add(1) {
		case 1:
			output = `{"kind":"tool","tool":{"name":"calculator","args":{"expression":"2+3"}}}`
		case 2:
			output = fmt.Sprintf(`{"kind":"skill","skill":{"id":%q}}`, skillID)
		case 3:
			last := input.Messages[len(input.Messages)-1]
			if input.AgentStep.Kind != "report" || input.SkillInstructions != customSkillInstructions ||
				!strings.Contains(last.Content, instruction) || last.Role != "user" ||
				!slices.ContainsFunc(input.Messages, func(m message) bool { return strings.Contains(m.Content, `"value":"5"`) }) {
				t.Errorf("Skill did not receive the committed result and user-level instruction: %+v", input)
			}
			output = "Invoice total verified at 5."
		case 4:
			if !slices.ContainsFunc(input.Messages, func(m message) bool { return strings.Contains(m.Content, "Invoice total verified at 5.") }) {
				t.Error("next decision did not receive the committed Skill result")
			}
			if err := writeSkillState(r.Context(), db, parent.accountID, skillID, skillDisabled); err != nil {
				t.Error(err)
			}
			output = fmt.Sprintf(`{"kind":"skill","skill":{"id":%q}}`, skillID)
		case 5:
			if !slices.ContainsFunc(input.Messages, func(m message) bool { return strings.Contains(m.Content, skillUnavailable.Code) }) {
				t.Error("next decision did not receive the permission failure")
			}
			output = `{"kind":"skill","skill":{"id":"document-summary"}}`
		case 6:
			if input.AgentStep.Kind != "report" || input.SkillInstructions == customSkillInstructions ||
				!slices.ContainsFunc(input.Messages, func(m message) bool {
					return strings.HasPrefix(m.Content, attachmentContextPrefix) && strings.Contains(m.Content, "The audited balance is five.")
				}) {
				t.Error("built-in Skill did not receive the authorized attachment")
			}
			output = "Document summary completed."
		case 7:
			if !slices.ContainsFunc(input.Messages, func(m message) bool { return strings.Contains(m.Content, "Document summary completed.") }) {
				t.Error("next decision did not receive the built-in Skill output")
			}
			output = `{"kind":"finalize"}`
		default:
			t.Error("disabled Skill was dispatched or a committed step was repeated")
			w.WriteHeader(http.StatusConflict)
			return
		}
		writeAgentSkillFixtureReply(w, output)
	}))
	defer runtime.Close()

	e := agentDecisionRun{turnExecution: turnExecution{db: db, turn: parent, client: &runtimeClient{base: runtime.URL, token: "fixture", timeout: 4 * time.Second}}}
	input := chatInput{contextInput: contextInput{ModelID: "mock/chat"}, Messages: []message{{"user", "Calculate and check the total."}}}
	budget := modelBudget{ContextWindow: 16000, OutputReserve: 1024}
	for range 2 {
		result, err := e.runAgentDecisions(ctx, input, budget, []turnAttachment{file})
		if err != nil || !result.Final || calls.Load() != 7 {
			t.Fatalf("Skill loop: %+v requests=%d error=%v", result, calls.Load(), err)
		}
		if !slices.ContainsFunc(result.input.Messages, func(m message) bool { return strings.Contains(m.Content, "Invoice total verified at 5.") }) {
			t.Fatal("committed Skill output missing from the main answer")
		}
	}
}

func TestAgentSkillReviewUsesMainChatConfirmations(t *testing.T) {
	for _, mode := range []string{"postgres", "rabbitmq"} {
		for _, id := range []string{skills.TableTransformID, skills.CreatorID} {
			t.Run(mode+"/"+id, func(t *testing.T) {
				runAgentSkillReviewFixture(t, mode, id)
			})
		}
	}
}

func runAgentSkillReviewFixture(t *testing.T, mode, skillID string) {
	t.Helper()
	broker := os.Getenv("TEST_RABBITMQ_URL")
	if mode == "rabbitmq" && broker == "" {
		t.Skip("set TEST_RABBITMQ_URL to an isolated virtual host")
	}
	t.Setenv("CONVERSATION_DISPATCH_MODE", mode)
	t.Setenv("BILLING_METERING_TOKEN", "")
	db := integrationDB(t)
	ctx, stop := context.WithTimeout(t.Context(), 15*time.Second)
	defer stop()
	conversation := insertAgentTestConversation(t, db)
	prompt, err := prompts.DefaultVersion()
	if err != nil {
		t.Fatal(err)
	}
	var storage *objectStorage
	var published bytes.Buffer
	var confirmed atomic.Bool
	var fileIDs []string
	var inspected, preflight, executions atomic.Int32
	source, template := uuid.NewString(), uuid.NewString()
	content := "Draft an inventory audit skill with a concise checklist."
	if skillID == skills.TableTransformID {
		content = "Map the source inventory CSV to the XLSX template after the delegated check."
		storage = newEvalStorage(t, &published)
		for _, file := range []struct{ id, name, mime string }{
			{source, "orders.csv", "text/csv"},
			{template, "template.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"},
		} {
			if _, err := db.Exec(ctx, "INSERT INTO stored_objects(id,object_key,filename,content_type,size_bytes,cleanup_after) VALUES($1,$1::uuid::text,$2,$3,128,clock_timestamp()+interval '1 hour')",
				file.id, file.name, file.mime); err != nil {
				t.Fatal(err)
			}
			if _, err := db.Exec(ctx, "INSERT INTO draft_attachments(object_id,account_id,upload_id,checksum) VALUES($1,$2,$1,'fixture')", file.id, agentTestAccount); err != nil {
				t.Fatal(err)
			}
			fileIDs = append(fileIDs, file.id)
		}

		dir, err := os.MkdirTemp("/tmp", "agent-tw-")
		if err != nil {
			t.Fatal(err)
		}
		defer os.RemoveAll(dir)
		sock := filepath.Join(dir, "worker.sock")
		listener, err := net.Listen("unix", sock)
		if err != nil {
			t.Fatal(err)
		}
		t.Setenv("TABLE_WORKER_SOCKET", sock)
		t.Setenv("TABLE_TRANSFORM_ENABLED", "true")
		server := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if _, err := io.Copy(io.Discard, r.Body); err != nil {
				t.Error(err)
			}
			w.Header().Set("Content-Type", "application/json")
			switch r.URL.Path {
			case "/v1/inspect":
				inspected.Add(1)
				_, _ = fmt.Fprintf(w, `{"status":"PASS","files":[{"fileId":%q},{"fileId":%q}]}`, source, template)
			case "/v1/dry-run":
				preflight.Add(1)
				_, _ = fmt.Fprint(w, `{"status":"PASS","preview":[],"warnings":[],"preflightChecks":[],"schemaErrors":[]}`)
			case "/v1/execute":
				executions.Add(1)
				if !confirmed.Load() {
					t.Error("Worker attempted to execute before user confirmation")
					w.WriteHeader(http.StatusConflict)
					return
				}
				writer := multipart.NewWriter(w)
				w.Header().Set("Content-Type", "multipart/mixed; boundary="+writer.Boundary())
				report, _ := writer.CreateFormField("report")
				_, _ = io.WriteString(report, `{"status":"PASS","gates":{"L1_schema":{"status":"PASS"},"L2_formulas":{"status":"PASS"},"L3_reconciliation":{"status":"PASS"},"L4_written_values":{"status":"PASS"}}}`)
				workbook, _ := writer.CreateFormFile("workbook", "out.xlsx")
				_, _ = io.WriteString(workbook, "PK\x03\x04fixture-workbook")
				_ = writer.Close()
			default:
				t.Errorf("Unexpected table Worker call: %s", r.URL.Path)
				w.WriteHeader(http.StatusNotFound)
			}
		})}
		go func() { _ = server.Serve(listener) }()
		defer server.Close()
	}
	if skillID == skills.CreatorID {
		catalog, _, err := queuedSkillCatalog(ctx, db, agentTestAccount, turnSubmission{content: content})
		if err != nil || slices.ContainsFunc(catalog, func(item pinnedSkill) bool { return item.ID == skills.CreatorID }) {
			t.Fatalf("Creator available without opt-in: %v %v", catalog, err)
		}
	}
	ids, err := transaction(ctx, db, pgx.TxOptions{}, func(tx pgx.Tx) (turnIDs, error) {
		return queueTurn(ctx, tx, agentTestAccount, conversation, "agent-skill-review",
			turnSubmission{key: uuid.NewString(), content: content, model: "mock/chat", skillID: skillID,
				attachments: fileIDs, thinkingMode: "default", timeZone: "UTC"}, turnConfig{promptVersion: prompt})
	})
	if err != nil {
		t.Fatal(err)
	}

	foreignAttachment := uuid.NewString()
	var mainSteps, childSteps atomic.Int32
	runtime := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/internal/v1/models":
			_, _ = fmt.Fprint(w, `{"models":[{"id":"mock/chat","name":"Chat","providerId":"mock","providerName":"Mock","intentPriority":1}]}`)
		case "/internal/v1/llm/context":
			_, _ = fmt.Fprint(w, `{"contextWindow":32000,"outputReserve":1024,"skillDraftOutputReserve":4096,"tokenizer":"utf8","upstreamModel":"chat","systemPrompt":"system","summaryPrompt":"summary"}`)
		case "/internal/v1/llm/intent":
			_ = json.NewEncoder(w).Encode(object{"text": `{"web":"none","attachment":false,"clarify":false,"links":[],"topic":"","delegate":true}`})
		case "/internal/v1/llm/skill-analysis":
			var input skillAnalysisInput
			if err := json.NewDecoder(r.Body).Decode(&input); err != nil || input.Operation != "table_mapping" ||
				!strings.Contains(input.Content, "The checked quantity is 42.") || !strings.Contains(input.Content, "inventory by SKU") {
				t.Errorf("Table Skill missing the accepted report or adopted guidance: %+v %v", input, err)
			}
			analysis := fmt.Sprintf(`{"clarify":false,"summary":"SKU mapping checked","outputFilename":"SKU mapping.xlsx","mappingSpec":{"spec_version":"1.0","sources":[{"alias":"orders","file_id":%q,"kind":"csv"}],"pipeline":[],"target":{"template_file_id":%q,"regions":[{"sheet":"Orders","write_mode":"expand_rows","source_table":"orders","start_row":2,"template_style_row":2,"column_mappings":[{"target_col":"A","from_col":"ID"}]}]},"checks":{}}}`, source, template)
			_ = json.NewEncoder(w).Encode(object{"analysis": analysis})
		case "/internal/v1/llm/stream":
			var input chatInput
			if err := json.NewDecoder(r.Body).Decode(&input); err != nil {
				t.Error(err)
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			if input.AgentStep != nil && input.AgentStep.MaxOutputTokens != 1024 {
				t.Errorf("skill draft budget leaked into an Agent step: %+v", input.AgentStep)
			}
			var output string
			switch {
			case input.AgentStep == nil:
				if skillID != skills.CreatorID || input.SkillInstructions == "" ||
					!slices.ContainsFunc(input.Messages, func(m message) bool { return strings.Contains(m.Content, "inventory by SKU") }) {
					t.Errorf("unexpected final model call: %+v", input)
				}
				if input.OutputContract == nil || input.OutputContract.ID != "skill_draft" {
					t.Errorf("Creator final answer missing skill_draft contract: %+v", input.OutputContract)
				}
				output = `{"name":"Inventory audit","description":"Audit inventory by SKU","inputHint":"Provide the source list","instructions":"Check inventory totals by SKU."}`
			case input.AgentStep.Kind == "report":
				output = `{"reportVersion":1,"report":"The checked quantity is 42.","sourceCallIds":[],"unresolved":[]}`
			case strings.Contains(input.AgentStep.Instructions, "assigned task"):
				step := childSteps.Add(1)
				if skillID == skills.TableTransformID {
					if step == 1 {
						output = fmt.Sprintf(`{"kind":"skill","skill":{"id":%q,"attachmentIds":[%q]}}`, skillID, foreignAttachment)
						break
					}
					step--
					if step == 1 && !slices.ContainsFunc(input.Messages, func(m message) bool { return strings.Contains(m.Content, transformSourceMissing.Code) }) {
						t.Error("child review could use an unauthorized attachment")
					}
				}
				switch step {
				case 1:
					output = fmt.Sprintf(`{"kind":"skill","skill":{"id":%q,"focus":"inventory by SKU"}}`, skillID)
				case 2:
					output = `{"kind":"report"}`
				default:
					t.Error("duplicate child Skill decision")
					w.WriteHeader(http.StatusConflict)
					return
				}
			default:
				step := mainSteps.Add(1)
				if step == 1 {
					authorized, _ := marshalJSON(fileIDs)
					if len(fileIDs) == 0 {
						authorized = []byte("[]")
					}
					output = fmt.Sprintf(`{"kind":"command","command":{"kind":"create","spec":{"goal":"Check inventory and request the review draft","reportFormat":"One sentence","attachmentIds":%s}}}`, authorized)
					break
				}
				var taskID string
				if err := db.QueryRow(r.Context(), "SELECT id FROM agent_tasks WHERE turn_id=$1", ids.TurnID).Scan(&taskID); err != nil {
					t.Error(err)
					w.WriteHeader(http.StatusInternalServerError)
					return
				}
				switch step {
				case 2:
					output = fmt.Sprintf(`{"kind":"wait_all","tasks":[{"taskId":%q,"version":1}]}`, taskID)
				case 3, 4:
					var callID string
					err := db.QueryRow(r.Context(), `SELECT model_call_id FROM agent_decisions
						WHERE turn_id=$1 AND action_result ? 'skillReview' AND attempt_id IS NOT NULL`, ids.TurnID).Scan(&callID)
					if err != nil {
						t.Error(err)
						w.WriteHeader(http.StatusInternalServerError)
						return
					}
					if step == 3 {
						output = fmt.Sprintf(`{"kind":"finalize","skillCallId":%q}`, callID)
					} else {
						if !slices.ContainsFunc(input.Messages, func(m message) bool { return strings.Contains(m.Content, agentSkillReviewMissing.Code) }) {
							t.Error("unselected child review was accepted")
						}
						output = fmt.Sprintf(`{"kind":"finalize","skillCallId":%q,"tasks":[{"taskId":%q,"version":1}]}`, callID, taskID)
					}
				default:
					t.Error("duplicate main Skill decision")
					w.WriteHeader(http.StatusConflict)
					return
				}
			}
			writeAgentSkillFixtureReply(w, output)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer runtime.Close()

	client := &runtimeClient{base: runtime.URL, token: "fixture", timeout: 4 * time.Second}
	var workers sync.WaitGroup
	workers.Go(func() {
		if mode == "postgres" {
			runPostgresConversations(ctx, db, client, storage, 1)
		} else if err := runRabbitConversations(ctx, db, client, storage, broker, 1); err != nil && ctx.Err() == nil {
			t.Error(err)
		}
	})
	if mode == "rabbitmq" {
		workers.Go(func() { runPublisher(ctx, db, broker) })
	}
	defer func() {
		stop()
		workers.Wait()
	}()
	for ctx.Err() == nil {
		var state, code string
		if err := db.QueryRow(ctx, "SELECT status,COALESCE(failure_code,'') FROM conversation_turns WHERE id=$1",
			ids.TurnID).Scan(&state, &code); err != nil {
			t.Fatal(err)
		}
		if state == "failed" {
			t.Fatalf("worker failed: %s", code)
		}
		if state == "completed" {
			break
		}
		pause(ctx, 50*time.Millisecond)
	}
	expectedChildSteps := int32(2)
	if skillID == skills.TableTransformID {
		expectedChildSteps++
	}
	if ctx.Err() != nil || mainSteps.Load() != 4 || childSteps.Load() != expectedChildSteps {
		t.Fatalf("turn did not finish: main=%d child=%d %v", mainSteps.Load(), childSteps.Load(), ctx.Err())
	}
	if skillID == skills.TableTransformID {
		var draftID string
		if err := db.QueryRow(ctx, `SELECT d.id FROM table_transform_drafts d JOIN conversation_turns t ON t.id=d.turn_id
			WHERE d.turn_id=$1 AND d.status='pending' AND t.skill->'transformDraft'->>'draftId'=d.id::text`, ids.TurnID).Scan(&draftID); err != nil {
			var metadata, answer string
			_ = db.QueryRow(ctx, `SELECT COALESCE(t.skill::text,''),m.content FROM conversation_turns t
				JOIN conversation_messages m ON m.id=t.assistant_message_id WHERE t.id=$1`, ids.TurnID).Scan(&metadata, &answer)
			t.Fatalf("table draft missing: skill=%s answer=%q inspect=%d dry-run=%d %v", metadata, answer, inspected.Load(), preflight.Load(), err)
		}
		var adopted int
		if err := db.QueryRow(ctx, `SELECT count(*) FROM agent_report_uses u
			JOIN agent_answer_calls a ON a.call_id=u.answer_call_id
			WHERE a.turn_id=$1 AND a.completed_at IS NOT NULL AND a.provider_request_id IS NULL`, ids.TurnID).Scan(&adopted); err != nil || adopted != 1 {
			t.Fatalf("table preview report adoption: %d %v", adopted, err)
		}
		if inspected.Load() != 1 || preflight.Load() != 1 || executions.Load() != 0 {
			t.Fatalf("unexpected table Worker calls: inspect=%d preflight=%d execute=%d", inspected.Load(), preflight.Load(), executions.Load())
		}
		confirmed.Store(true)
		params := chi.NewRouteContext()
		params.URLParams.Add("id", conversation)
		requestBody := fmt.Sprintf(`{"modelId":"mock/chat","transformConfirm":{"draftId":%q}}`, draftID)
		req := httptest.NewRequest(http.MethodPost, "/v1/conversations/"+conversation+"/turns", strings.NewReader(requestBody)).
			WithContext(context.WithValue(ctx, chi.RouteCtxKey, params))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Idempotency-Key", uuid.NewString())
		out := httptest.NewRecorder()
		service := &Service{db: db}
		err := service.enqueueTurn(&request{Request: req, ResponseWriter: out, account: account{ID: agentTestAccount}})
		var confirmation turnIDs
		if err != nil || out.Code != http.StatusAccepted || json.Unmarshal(out.Body.Bytes(), &confirmation) != nil {
			t.Fatalf("regular table confirmation rejected the adopted draft: HTTP %d %v %s", out.Code, err, out.Body.String())
		}
		for ctx.Err() == nil {
			var state, code string
			var publishedHere bool
			err := db.QueryRow(ctx, `SELECT t.status,COALESCE(t.failure_code,''),EXISTS(
				SELECT FROM table_transform_drafts d JOIN conversation_files f
				ON f.object_id=d.result_object_id AND f.message_id=t.assistant_message_id AND f.generated
				WHERE d.id=$2 AND d.status='executed' AND d.result_turn_id=t.id
			) FROM conversation_turns t WHERE t.id=$1`, confirmation.TurnID, draftID).Scan(&state, &code, &publishedHere)
			if err != nil {
				t.Fatal(err)
			}
			if state == "failed" {
				t.Fatalf("confirmed mapping failed: %s", code)
			}
			if state == "completed" {
				if executions.Load() != 1 || !publishedHere {
					t.Fatalf("confirmed work not published: execute=%d file=%v", executions.Load(), publishedHere)
				}
				break
			}
			pause(ctx, 50*time.Millisecond)
		}
		if ctx.Err() != nil {
			t.Fatal(ctx.Err())
		}
	} else {
		var draft skillDraft
		var installed bool
		var outputReserve int
		if err := db.QueryRow(ctx, `SELECT a.skill_draft,EXISTS(SELECT FROM marketplace_skills WHERE id=t.id),
			(t.context_budget->>'outputReserve')::integer
			FROM conversation_turns t JOIN agent_answer_calls a ON a.call_id=t.agent_answer_call_id
			WHERE t.id=$1 AND t.skill->'draft'=a.skill_draft`, ids.TurnID).Scan(&draft, &installed, &outputReserve); err != nil || installed || !draft.valid() || outputReserve != 4096 {
			t.Fatalf("Creator did not checkpoint its unsaved draft with the draft reserve: %+v installed=%v reserve=%d %v", draft, installed, outputReserve, err)
		}
		requestContext := chi.NewRouteContext()
		requestContext.URLParams.Add("turnID", ids.TurnID)
		req := httptest.NewRequest(http.MethodPost, "/v1/skill-drafts/"+ids.TurnID+"/save", nil).
			WithContext(context.WithValue(ctx, chi.RouteCtxKey, requestContext))
		out := httptest.NewRecorder()
		service := &Service{db: db}
		if _, err := db.Exec(ctx, "INSERT INTO accounts(id) VALUES('different-account')"); err != nil {
			t.Fatal(err)
		}
		if err := service.saveSkillDraft(&request{Request: req, ResponseWriter: out, account: account{ID: "different-account"}}); !errors.Is(err, skillDraftMissing) {
			t.Fatalf("another account could save the skill: %v", err)
		}
		if err := service.saveSkillDraft(&request{Request: req, ResponseWriter: out, account: account{ID: agentTestAccount}}); err != nil || out.Code != 200 {
			t.Fatalf("regular Creator save rejected the adopted draft: HTTP %d %v", out.Code, err)
		}
		if err := checkAvailableSkill(ctx, db, agentTestAccount, ids.TurnID); err != nil {
			t.Fatal(err)
		}
	}
}

func writeAgentSkillFixtureReply(w http.ResponseWriter, value string) {
	frame, _ := marshalJSON(object{"text": value})
	w.Header().Set("Content-Type", "text/event-stream")
	_, _ = fmt.Fprintf(w, "event: delta\ndata: %s\n\nevent: done\ndata: {}\n\n", frame)
}
