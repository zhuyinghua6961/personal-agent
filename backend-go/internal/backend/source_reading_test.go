package backend

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"unicode/utf8"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"

	"personal-agent/backend-go/internal/prompts"
	"personal-agent/backend-go/internal/timeouts"
)

func TestSelectedSourceReading(t *testing.T) {
	for _, tc := range []struct {
		name, question                                                             string
		quote, tail, lines, clipped, crossFile, chapters, failBatch, failRemainder bool
	}{
		{name: "two pages exceed 24 KiB", question: "对比合同第 1 页和第 2 页"},
		{name: "cross file page qualifiers fit in one call", question: "对比 A.pdf 第 1 页和 B.pdf 第 2 页", crossFile: true},
		{name: "comparison selected by skill", question: "比较合同第 1 页和第 2 页。只根据附件。"},
		{name: "requested chapters", question: "对比第 1 章和第 2 章", chapters: true},
		{name: "late batch leaves a partially read page", question: "对比合同第 1 页和第 2 页", failRemainder: true},
		{name: "second batch fails", question: "对比合同第 1 页和第 2 页", failBatch: true},
		{name: "saved text past preview", question: "逐字引用我第 17 轮的原话", quote: true},
		{name: "quote only requested tail range", question: "逐字引用我第 17 轮的原话最后 14 字符", quote: true, tail: true},
		{name: "quote requested lines", question: "逐字引用我第 17 轮的原话第 2 到第 3 行", quote: true, lines: true},
		{name: "overlong quote reports returned range", question: "逐字引用我第 17 轮的原话", quote: true, clipped: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			db := integrationDB(t)
			ctx := t.Context()
			exec := func(sql string, args ...any) {
				t.Helper()
				if _, err := db.Exec(ctx, sql, args...); err != nil {
					t.Fatal(err)
				}
			}
			exec("INSERT INTO accounts (id) VALUES ($1)", evalAccount)
			fixture := harnessEvalCase{ID: "source-reading"}
			fixture.Input.Query = tc.question
			const firstFact = "退款期为 14 天"
			const secondFact = "退款期为 30 天"
			repeat := 510
			if tc.clipped || tc.tail {
				repeat = 3400
			}
			original := "第十七轮的记录：" + strings.Repeat("正🙂文 segment. ", repeat) + "\n原始编号 QUOTE-END-17"
			if tc.lines {
				original += "\n保留空白  \n排除这一行"
			}
			if tc.quote {
				for i := 1; i < 17; i++ {
					fixture.Input.History = append(fixture.Input.History, message{"user", fmt.Sprintf("历史消息 %d", i)}, message{"assistant", "已收到"})
				}
				fixture.Input.History = append(fixture.Input.History, message{"user", original}, message{"assistant", "已记录"})
			} else {
				fixture.Input.Attachment = &struct {
					Type, Text string
					OCRPages   []string
				}{Type: "document", Text: firstFact}
			}
			version, err := prompts.DefaultVersion()
			if err != nil {
				t.Fatal(err)
			}
			ids := seedEvalTurn(t, db, fixture, version)
			if tc.name == "comparison selected by skill" {
				exec("UPDATE conversation_turns SET skill_catalog=$2 WHERE id=$1", ids.TurnID, snapshotSkillCatalog())
			}
			var conversation string
			if err := db.QueryRow(ctx, "SELECT conversation_id FROM conversation_turns WHERE id=$1", ids.TurnID).Scan(&conversation); err != nil {
				t.Fatal(err)
			}
			var file, secondFile, sourceMessage string
			if tc.quote {
				if err := db.QueryRow(ctx, "SELECT id FROM conversation_messages WHERE conversation_id=$1 AND content=$2", conversation, original).Scan(&sourceMessage); err != nil {
					t.Fatal(err)
				}
			} else {
				if err := db.QueryRow(ctx, "SELECT attachment_ids[1] FROM conversation_turns WHERE id=$1", ids.TurnID).Scan(&file); err != nil {
					t.Fatal(err)
				}
				secondFile = file
				if tc.crossFile {
					secondFile = uuid.NewString()
					exec("UPDATE stored_objects SET filename='A.pdf' WHERE id=$1", file)
					exec(`INSERT INTO stored_objects (id,object_key,filename,content_type,size_bytes) VALUES ($1,$1::uuid::text,'B.pdf','application/pdf',1)`, secondFile)
					exec("INSERT INTO conversation_files (object_id,conversation_id) VALUES ($1,$2)", secondFile, conversation)
					exec("UPDATE conversation_turns SET attachment_ids=array_append(attachment_ids,$2::uuid) WHERE id=$1", ids.TurnID, secondFile)
					exec("INSERT INTO attachment_documents (attachment_id,status,page_count,segment_count) VALUES ($1,'ready',2,2)", secondFile)
					exec(`INSERT INTO attachment_document_segments (attachment_id,ordinal,source_id,page,content) VALUES
						($1,1,'p1-1',1,'EXCLUDE-B'),($1,2,'p2-1',2,$2),($3,2,'p2-1',2,'EXCLUDE-A')`, secondFile, secondFact, file)
					exec("UPDATE attachment_documents SET page_count=2,segment_count=2 WHERE attachment_id=$1", file)
				} else if tc.chapters {
					exec("UPDATE stored_objects SET filename='合同.docx',content_type='application/vnd.openxmlformats-officedocument.wordprocessingml.document' WHERE id=$1", file)
					exec(`UPDATE attachment_document_segments SET page=NULL,line_start=1,line_end=1,source_id='l1-1',location='{"heading":["第一章 适用范围"]}' WHERE attachment_id=$1`, file)
					exec(`INSERT INTO attachment_document_segments (attachment_id,ordinal,source_id,line_start,line_end,content,location) VALUES
						($1,2,'l2-2',2,2,$2,'{"heading":["第二章 退款","子标题"]}'),
						($1,3,'l3-3',3,3,'EXCLUDE-SECTION','{"heading":["附录"]}')`, file, secondFact)
					exec("UPDATE attachment_documents SET page_count=NULL,segment_count=3 WHERE attachment_id=$1", file)
				} else {
					exec("UPDATE attachment_documents SET page_count=2,segment_count=10 WHERE attachment_id=$1", file)
					exec("UPDATE attachment_document_segments SET content=$2 WHERE attachment_id=$1", file, firstFact+" 对比合同第 1 页 "+strings.Repeat("a ", 1560))
					exec(`INSERT INTO attachment_document_segments (attachment_id,ordinal,source_id,page,content)
					SELECT $1,n,CASE WHEN n<=7 THEN 'p1-'||n ELSE 'p2-'||(n-7) END,
					CASE WHEN n<=7 THEN 1 ELSE 2 END, CASE WHEN n<=7 THEN '对比合同第 1 页 ' ELSE $2 END||repeat('b ',1560)
					FROM generate_series(2,10) n`, file, secondFact)
					if tc.failRemainder {
						exec("UPDATE attachment_documents SET segment_count=12 WHERE attachment_id=$1", file)
						exec(`INSERT INTO attachment_document_segments (attachment_id,ordinal,source_id,page,content) VALUES
							($1,11,'p1-8',1,repeat('a ',1560)),($1,12,'p1-9',1,repeat('a ',1560))`, file)
					}
				}
			}

			var batches, answers atomic.Int32
			adapter := harnessEvalAdapter{model: modelSummary{ID: evalIntentModel, Name: "Intent", ProviderID: "eval", ProviderName: "Fixture", IntentPriority: 1}}
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/internal/v1/llm/context":
					budget := modelBudget{ContextWindow: 110000, OutputReserve: 8000, Tokenizer: "utf8", UpstreamModel: evalModel, SystemPrompt: "System", SummaryPrompt: "Summary"}
					if tc.quote {
						budget.ContextWindow, budget.OutputReserve = 6400, 800
					}
					_ = json.NewEncoder(w).Encode(budget)
				case "/internal/v1/llm/intent":
					intent := turnIntent{Web: "none", Links: []int{}, Attachment: !tc.quote}
					if tc.name == "comparison selected by skill" {
						intent.Skill = &skillSelection{ID: "material-comparison"}
					}
					if tc.quote {
						t.Error("numbered quote was routed through Intent previews")
					}
					data, _ := json.Marshal(intent)
					_ = json.NewEncoder(w).Encode(object{"text": string(data)})
				case "/internal/v1/llm/skill-analysis":
					batches.Add(1)
					var call skillAnalysisInput
					_ = json.NewDecoder(r.Body).Decode(&call)
					var payload struct {
						Scope    documentReadScope
						Excerpts []documentExcerpt
					}
					_ = json.Unmarshal([]byte(call.Content), &payload)
					if tc.failBatch && payload.Scope.Page == 2 ||
						tc.failRemainder && slices.ContainsFunc(payload.Excerpts, func(e documentExcerpt) bool { return e.Source == "p1-8" }) {
						w.WriteHeader(http.StatusBadGateway)
						return
					}
					facts := []sourcedSkillFact{}
					for _, excerpt := range payload.Excerpts {
						for _, fact := range []string{firstFact, secondFact} {
							if strings.Contains(excerpt.Text, fact) && len(facts) == 0 {
								facts = append(facts, sourcedSkillFact{Text: fact, SourceURL: excerpt.URL})
							}
						}
					}
					data, _ := json.Marshal(object{"facts": facts})
					_ = json.NewEncoder(w).Encode(object{"analysis": string(data)})
				case "/internal/v1/llm/stream":
					answers.Add(1)
					var input chatInput
					_ = json.NewDecoder(r.Body).Decode(&input)
					var answer []string
					for _, excerpt := range evidenceFrom[documentExcerpt](input.Messages, "Attachment excerpts") {
						if strings.Contains(excerpt.Text, "EXCLUDE-") {
							t.Error("answer input contained text outside the requested scope")
						}
						for _, fact := range []string{firstFact, secondFact} {
							if strings.Contains(excerpt.Text, fact) && !slices.ContainsFunc(answer, func(s string) bool { return strings.Contains(s, fact) }) {
								label := excerpt.File
								if excerpt.Page != nil {
									label = fmt.Sprintf("第 %d 页", *excerpt.Page)
								}
								answer = append(answer, fmt.Sprintf("[%s](%s) %s", label, excerpt.URL, fact))
							}
						}
					}
					for _, m := range input.Messages {
						if strings.HasPrefix(m.Content, "Earlier messages from this conversation") {
							_, data, _ := strings.Cut(m.Content, "\n")
							var item sessionMessage
							_ = json.Unmarshal([]byte(data), &item)
							answer = append(answer, item.Text)
						}
					}
					if len(answer) == 0 {
						answer = append(answer, "Fixture answer")
					}
					w.Header().Set("Content-Type", "text/event-stream")
					delta, _ := json.Marshal(object{"text": strings.Join(answer, "\n")})
					_, _ = fmt.Fprintf(w, "event: delta\ndata: %s\n\nevent: done\ndata: {}\n\n", delta)
				default:
					adapter.serve(w, r)
				}
			}))
			defer server.Close()
			client := &runtimeClient{base: server.URL, timeout: timeouts.Current().LLM, client: *server.Client()}
			claimed, err := claimTurn(ctx, db, turnLease())
			if err != nil || claimed.turn == nil || claimed.turn.TurnID != ids.TurnID {
				t.Fatalf("claim: %v", err)
			}
			if err := generateTurn(ctx, db, client, nil, claimed.turn); err != nil {
				t.Fatal(err)
			}
			var answer, status string
			if err := db.QueryRow(ctx, "SELECT m.content,t.status FROM conversation_turns t JOIN conversation_messages m ON m.id=t.assistant_message_id WHERE t.id=$1", ids.TurnID).Scan(&answer, &status); err != nil {
				t.Fatal(err)
			}
			if status != "completed" {
				t.Fatalf("status = %s", status)
			}
			if tc.quote {
				want := []rune(original)
				first, last := 1, len(want)
				if tc.tail {
					first = len(want) - 14 + 1
				}
				if tc.clipped {
					last = maxQuotedMessageChars
				}
				if tc.lines {
					lines := strings.Split(original, "\n")
					first = utf8.RuneCountInString(lines[0]) + 2
					last = first + utf8.RuneCountInString(strings.Join(lines[1:3], "\n")) - 1
				}
				if !strings.Contains(answer, fencedMessageQuote(string(want[first-1:last]))) || !strings.Contains(answer, "&message="+sourceMessage) {
					t.Fatalf("saved quote incomplete: tail=%v, original link=%v, answer bytes=%d", strings.Contains(answer, "QUOTE-END-17"), strings.Contains(answer, "&message="+sourceMessage), len(answer))
				}
				var trace struct{ Coverage messageQuoteCoverage }
				if err := db.QueryRow(ctx, `SELECT summary::jsonb FROM conversation_turn_steps WHERE turn_id=$1 AND step_key='message-context'`, ids.TurnID).Scan(&trace); err != nil {
					t.Fatal(err)
				}
				if got := trace.Coverage; got.MessageID != sourceMessage || got.ReadStart != first || got.ReadEnd != last ||
					got.TotalCharacters != utf8.RuneCountInString(original) || (got.Reason == "quote_limit") != tc.clipped {
					t.Fatalf("wrong message coverage: %+v", got)
				}
				if (tc.tail || tc.clipped || tc.lines) && !strings.Contains(answer, fmt.Sprintf("第 %d–%d 个字符", first, last)) {
					t.Fatal("partial quote does not label the returned range")
				}
				if answers.Load() != 0 {
					t.Fatal("exact quote was generated by a model")
				}
				return
			}
			if tc.name == "comparison selected by skill" {
				var skillStatus string
				if err := db.QueryRow(ctx, "SELECT skill->>'status' FROM conversation_turns WHERE id=$1", ids.TurnID).Scan(&skillStatus); err != nil || skillStatus != "completed" {
					t.Fatalf("comparison skill status = %q: %v", skillStatus, err)
				}
			}
			if answers.Load() != 1 {
				t.Fatalf("got %d synthesis calls", answers.Load())
			}
			expectedBatches := int32(2)
			if tc.crossFile || tc.chapters {
				expectedBatches = 0
			}
			if tc.failRemainder {
				expectedBatches = 3
			}
			if batches.Load() != expectedBatches {
				t.Fatalf("got %d analysis calls, want %d", batches.Load(), expectedBatches)
			}
			for i, fact := range []string{firstFact, secondFact} {
				sourceFile := file
				if i == 1 {
					sourceFile = secondFile
				}
				sourceID, label := fmt.Sprintf("p%d-1", i+1), fmt.Sprintf("第 %d 页", i+1)
				if tc.chapters {
					sourceID, label = fmt.Sprintf("l%d-%d", i+1, i+1), "合同.docx"
				}
				href := documentSourceURL(conversation, sourceFile, sourceID)
				expected := fmt.Sprintf("[%s](%s) %s", label, href, fact)
				if tc.failBatch && i == 1 {
					if strings.Contains(answer, fact) || !strings.Contains(answer, "fixture.pdf 第 2 页未读到") || !strings.Contains(answer, "fixture.pdf 第 1 页已读完") {
						t.Fatalf("failed page coverage incorrect in %q", answer)
					}
				} else {
					if !strings.Contains(answer, expected) {
						t.Errorf("missing evidence and link for source %d in %q", i+1, answer)
					}
					link, err := url.Parse(href)
					if err != nil {
						t.Fatal(err)
					}
					q := link.Query()
					route := chi.NewRouteContext()
					route.URLParams.Add("id", q.Get("conversation"))
					route.URLParams.Add("fileID", q.Get("attachment"))
					route.URLParams.Add("sourceID", q.Get("source"))
					req := httptest.NewRequest(http.MethodGet, "/", nil)
					res := httptest.NewRecorder()
					service := Service{db: db}
					req = req.WithContext(context.WithValue(ctx, chi.RouteCtxKey, route))
					if err := service.getAttachmentSegments(&request{Request: req, ResponseWriter: res, account: account{ID: evalAccount}}); err != nil {
						t.Fatal(err)
					}
					var located struct{ Segment documentSegment }
					if err := json.Unmarshal(res.Body.Bytes(), &located); err != nil || located.Segment.SourceID != sourceID ||
						!strings.Contains(located.Segment.Text, fact) || (!tc.chapters && (located.Segment.Page == nil || *located.Segment.Page != i+1)) {
						t.Fatalf("source link did not locate the supporting excerpt: %s", res.Body.String())
					}
				}
			}
			var trace struct{ Scopes []documentReadCoverage }
			if err := db.QueryRow(ctx, `SELECT summary::jsonb FROM conversation_turn_steps WHERE turn_id=$1 AND step_key='attachment-context'`, ids.TurnID).Scan(&trace); err != nil {
				t.Fatal(err)
			}
			if len(trace.Scopes) != 2 {
				t.Fatalf("wrong requested scopes: %+v", trace.Scopes)
			}
			for i, scope := range trace.Scopes {
				want := []int{7, 3}[i]
				if tc.crossFile || tc.chapters {
					want = 1
				}
				if tc.failRemainder && i == 0 {
					want = 9
				}
				if scope.RequestedSegments != want || (!tc.chapters && scope.Page != i+1) || (tc.chapters && scope.Section == "") {
					t.Fatalf("wrong requested scope: %+v", scope)
				}
				if tc.failBatch && i == 1 {
					if scope.ReadSegments != 0 || len(scope.ReadRanges) != 0 || !slices.Contains(scope.Limits, "UPSTREAM_ERROR") {
						t.Fatalf("failed read should be traced without claiming coverage: %+v", scope)
					}
				} else if tc.failRemainder && i == 0 {
					if scope.ReadSegments != 7 || len(scope.ReadRanges) != 7 || scope.ReadRanges[6].Source != "p1-7" ||
						!slices.Contains(scope.Limits, "UPSTREAM_ERROR") || !strings.Contains(answer, "第 1 页读完 7/9 个片段（片段 1–7），其余未读完") {
						t.Fatalf("partial page coverage: %+v, answer=%q", scope, answer)
					}
				} else if scope.ReadSegments != want || len(scope.ReadRanges) != want || len(scope.Limits) > 0 {
					t.Fatalf("wrong actual scope: %+v", scope)
				}
			}
		})
	}
}
