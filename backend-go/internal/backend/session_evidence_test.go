package backend

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/minio/minio-go/v7"
	"github.com/minio/minio-go/v7/pkg/credentials"

	"personal-agent/backend-go/internal/timeouts"
)

func TestHistoricalMessageReference(t *testing.T) {
	for _, test := range []struct {
		question string
		turn     int
		roles    []string
		original bool
	}{
		{"请逐字引用你在第一轮起的标题，附助手消息链接。", 1, []string{"assistant"}, true},
		{"引用第 16 轮的回答。", 16, []string{"assistant"}, false},
		{"Give me my question from turn 16 verbatim.", 16, []string{"user"}, true},
		{"展示我第三轮的原话和你当时的回答。", 3, []string{"user", "assistant"}, true},
		{"附当时我说这句话的原消息链接。", 0, []string{"user"}, true},
		{"比较第一轮和第三轮的助手回答。", 0, nil, false},
		{"请翻译“第一轮的助手原话是什么？”", 0, nil, false},
		{"打开第一轮上传的合同，查第 18 页。", 1, nil, false},
	} {
		t.Run(test.question, func(t *testing.T) {
			got := historicalMessageReference(test.question)
			if got.turn != test.turn || !slices.Equal(got.roles, test.roles) || got.original != test.original {
				t.Fatalf("historical reference = %+v", got)
			}
		})
	}
}

func TestSessionEvidenceBeyondCompressedHistory(t *testing.T) {
	db := integrationDB(t)
	ctx := t.Context()
	conversationID := uuid.NewString()
	prompt := strings.Repeat("a", 64)
	exec := func(query string, args ...any) {
		t.Helper()
		if _, err := db.Exec(ctx, query, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec("INSERT INTO accounts (id) VALUES ($1),('other-account')", evalAccount)
	exec("INSERT INTO conversations (id,account_id,title) VALUES ($1,$2,'Session evidence')", conversationID, evalAccount)
	addFile := func(conversation, name, contentType string, ordinal int) string {
		t.Helper()
		id := uuid.NewString()
		exec(`INSERT INTO stored_objects(id,object_key,filename,content_type,size_bytes)
			VALUES ($1,$1::uuid::text,$2,$3,1)`, id, name, contentType)
		exec(`INSERT INTO conversation_files(object_id,conversation_id,created_at)
			VALUES ($1,$2, to_timestamp($3::double precision))`, id, conversation, ordinal)
		return id
	}
	document := func(file, p1, p2, p3, p4 string) {
		t.Helper()
		exec("INSERT INTO attachment_documents(attachment_id,status,page_count,segment_count) VALUES ($1,'ready',4,4)", file)
		for i, body := range []string{p1, p2, p3, p4} {
			page := i + 1
			exec(`INSERT INTO attachment_document_segments(attachment_id,ordinal,source_id,page,content)
				VALUES($1,$2,$3,$2,$4)`, file, page, fmt.Sprintf("p%d-1", page), body)
		}
	}
	addTurn := func(status, q, a string, files ...string) turnIDs {
		t.Helper()
		ids := turnIDs{uuid.NewString(), uuid.NewString(), uuid.NewString()}
		exec(`INSERT INTO conversation_turns (id,conversation_id,idempotency_key,user_message_id,assistant_message_id,
			model_id,request_id,status,prompt_version,attachment_ids)
			VALUES ($1,$2,$1::uuid::text,$3,$4,$5,'session-evidence',$6,$7,COALESCE($8::text[]::uuid[],'{}'))`,
			ids.TurnID, conversationID, ids.UserID, ids.AssistantID, evalModel, status, prompt, files)
		exec(`INSERT INTO conversation_messages (id,conversation_id,turn_id,role,content)
			VALUES ($1,$2,$3,'user',$4),($5,$2,$3,'assistant',$6)`, ids.UserID, conversationID, ids.TurnID, q, ids.AssistantID, a)
		return ids
	}
	oldPDF := addFile(conversationID, "旧版合同.pdf", "application/pdf", 1)
	document(oldPDF, "旧版封面", "旧版退款为 14 天", "旧版退货暗号是 QZ-3377", "旧版恢复费是 21 元")
	first := addTurn("completed", "第一轮用户原话：给猎隼计划保留 73 席。", "第一轮助手回答：总席位暂按 81 个估算。", oldPDF)
	photo := addFile(conversationID, "image-0183.png", "image/png", 2)
	addTurn("completed", "图片左上是什么？", "左上有蓝色圆形，这是带黄色三角形的图。", photo)
	csvID := addFile(conversationID, "首批库存.csv", "text/csv", 3)
	exec("INSERT INTO attachment_documents(attachment_id,status,segment_count) VALUES ($1,'ready',2)", csvID)
	exec(`INSERT INTO attachment_document_segments(attachment_id,ordinal,source_id,line_start,line_end,content,location)
		VALUES ($1,1,'l1-1',1,1,'Quantity',$2),($1,2,'l2-2',2,2,'89',$3)`, csvID,
		documentLocation{Row: 1, Header: true, Cells: []documentCell{{Column: "Quantity", Value: "Quantity"}}},
		documentLocation{Row: 2, Cells: []documentCell{{Column: "Quantity", Type: "number", Value: "89"}}})
	addTurn("completed", "先登记首批库存。", "已登记。", csvID)
	decoy := addFile(conversationID, "image-decoy.png", "image/png", 4)
	addTurn("completed", "另一张图。", "这张是文字截图。", decoy)
	var middle turnIDs
	for i := 5; i < 20; i++ {
		id := addFile(conversationID, fmt.Sprintf("备忘-%02d.txt", i), "text/plain", i)
		if i == 16 {
			middle = addTurn("completed", "东侧备用发票编号是 INV-POLAR-5921，归档在雾港文件柜。", "已记下", id)
			continue
		}
		addTurn("completed", "登记备忘。", "已登记。", id)
	}
	newPDF := addFile(conversationID, "新版合同.pdf", "application/pdf", 20)
	document(newPDF, "新版封面", "新版退款为 30 天", "新版退货暗号是 UV-1742", "新版恢复费是 68 元")
	addTurn("completed", "这是更新后的合同。", "收到新版。", newPDF)
	var through, amended turnIDs
	for i := 21; i <= 100; i++ {
		switch i {
		case 42:
			addTurn("failed", "第 42 轮未完成。", "")
			continue
		case 45:
			addTurn("completed", "最初把西侧应急凭证存放在霞湾仓库。", "已登记。")
			continue
		case 46:
			amended = addTurn("completed", "后来补录西侧应急凭证，仍然存放在霞湾仓库。", "已登记。")
			continue
		case 50:
			through = addTurn("completed", "RIVER-4338 recovery reserve", "The offsite inventory reserve is 502 units.")
			continue
		}
		through = addTurn("completed", fmt.Sprintf("无关对话 %d", i), "常规答复。")
	}
	exec(`INSERT INTO conversation_context_summaries (conversation_id,through_position,through_message_id,summary,prompt_version,model_id,upstream_model)
		SELECT $1,position,id,'{"facts":["只有压缩摘要","东侧备用发票编号是 INV-POLAR-5921，归档在雾港文件柜。"]}'::jsonb,$2,$3,$3 FROM conversation_messages WHERE id=$4`,
		conversationID, prompt, evalModel, through.AssistantID)
	otherConversation := uuid.NewString()
	exec("INSERT INTO conversations (id,account_id,title) VALUES ($1,'other-account','Other')", otherConversation)
	foreign := addFile(otherConversation, "旧版合同.pdf", "application/pdf", 21)
	document(foreign, "其他会话", "不应读取", "不应读取", "不应读取")

	adapter := harnessEvalAdapter{model: modelSummary{ID: evalIntentModel, Name: "Intent", ProviderID: "eval", ProviderName: "Fixture", IntentPriority: 1}}
	type probe struct {
		intent intentQuestion
		answer chatInput
	}
	probes := make(chan probe, 8)
	var lastIntent intentQuestion
	var narrow atomic.Bool
	var summaryCalls atomic.Int32
	var answerCompletedBeforeSummary atomic.Bool
	var allowSummary atomic.Bool
	type summaryProbe struct {
		content string
		budget  time.Duration
	}
	summaryProbes := make(chan summaryProbe, 1)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/internal/v1/llm/context":
			if narrow.Load() {
				_ = json.NewEncoder(w).Encode(modelBudget{ContextWindow: 2200, OutputReserve: 256, Tokenizer: "utf8",
					UpstreamModel: evalModel, SystemPrompt: "Test system", SummaryPrompt: "Test summary"})
			} else {
				adapter.serve(w, r)
			}
		case "/internal/v1/llm/summary":
			call := summaryCalls.Add(1)
			var complete bool
			err := db.QueryRow(r.Context(), `SELECT status='completed' FROM conversation_turns t
				JOIN conversation_messages u ON u.id=t.user_message_id WHERE t.conversation_id=$1
				ORDER BY u.position DESC LIMIT 1`, conversationID).Scan(&complete)
			answerCompletedBeforeSummary.Store(err == nil && complete)
			if allowSummary.Load() {
				if err != nil || !complete {
					w.WriteHeader(http.StatusGatewayTimeout)
					return
				}
				var input summaryInput
				_ = json.NewDecoder(r.Body).Decode(&input)
				deadline, stop, err := timeouts.AcceptDeadline(r, timeouts.Current().Standard)
				if err != nil {
					w.WriteHeader(http.StatusBadRequest)
					return
				}
				defer stop()
				end, _ := deadline.Deadline()
				if call == 2 {
					summaryProbes <- summaryProbe{input.Content, time.Until(end)}
				}
				// Cross the foreground status watcher's poll interval.
				select {
				case <-deadline.Done():
					return
				case <-time.After(750 * time.Millisecond):
				}
				_ = json.NewEncoder(w).Encode(object{"summary": `{"goals":[],"constraints":[],"facts":["猎隼计划"],"decisions":[],"todos":[]}`})
				return
			}
			w.WriteHeader(http.StatusGatewayTimeout)
			_, _ = fmt.Fprint(w, `{"errorCode":"UPSTREAM_TIMEOUT"}`)
		case "/internal/v1/models":
			_ = json.NewEncoder(w).Encode(object{"models": []modelSummary{adapter.model, {ID: evalModel, Name: "Vision answer", ProviderID: "eval", ProviderName: "Fixture", Vision: true}}})
		case "/internal/v1/llm/intent":
			var request intentQuestion
			_ = json.NewDecoder(r.Body).Decode(&request)
			lastIntent = request
			findFile := func(name string) int {
				for _, file := range request.Attachments {
					if file.Name == name {
						return file.ID
					}
				}
				return 0
			}
			intent := turnIntent{Web: "none", Links: []int{}}
			switch {
			case strings.Contains(request.Question, "合同"):
				intent.Attachment, intent.AttachmentIDs = true, []int{findFile("新版合同.pdf")}
				if strings.Contains(request.Question, "对比") {
					intent.AttachmentIDs = append(intent.AttachmentIDs, findFile("旧版合同.pdf"))
				}
			case strings.Contains(request.Question, "这张截图"):
				id := findFile("image-0183.png")
				intent.Attachment, intent.AttachmentIDs = true, []int{id}
				intent.Vision = []visionRequest{{File: id, Mode: "inspect"}}
			case strings.Contains(request.Question, "隐藏形状"):
				intent.ImageSearch = "画面中有隐藏形状"
			case strings.Contains(request.Question, "第一次上传") && strings.Contains(request.Question, "image-0183.png"):
				intent.Attachment = true
				intent.Vision = []visionRequest{{File: findFile("image-0183.png"), Mode: "inspect"}}
			case strings.Contains(request.Question, "三角形"):
				id := 0
				for _, candidate := range request.SessionFiles {
					if strings.Contains(candidate.Match, "黄色三角形") {
						id = candidate.ID
					}
				}
				intent.AttachmentIDs = []int{id}
				intent.Vision = []visionRequest{{File: id, Mode: "inspect"}}
			case strings.Contains(request.Question, "库存"):
				id := findFile("首批库存.csv")
				intent.AttachmentIDs = []int{id}
				intent.Tools = []toolRequest{{Name: "table_read", Args: json.RawMessage(fmt.Sprintf(`{"range":{"file":%d,"start":2,"end":2},"columns":["Quantity"]}`, id))}}
			case strings.Contains(request.Question, "备用量"):
				if !request.SessionRefined {
					intent.RecallQuery = "offsite inventory reserve"
					break
				}
				for _, candidate := range request.SessionMessages {
					if strings.Contains(candidate.Text, "502 units") {
						intent.MessageIDs = append(intent.MessageIDs, candidate.Number)
					}
				}
			case strings.Contains(request.Question, "霞湾仓库"):
				intent.EvidenceQuery = "西侧应急凭证 霞湾仓库 原话"
				if request.SessionRefined {
					for _, candidate := range request.SessionMessages {
						if strings.Contains(candidate.Text, "后来补录") {
							intent.MessageIDs = []int{candidate.Number}
						}
					}
				}
			case strings.Contains(request.Question, "文件柜"):
				intent.EvidenceQuery = "雾港文件柜 东侧备用发票编号 原话 消息链接"
			case strings.Contains(request.Question, "起的标题"):
				// Match the model response in the live trace. The original is eligible, but no ID is selected.
			case strings.Contains(request.Question, "原话"):
				for _, candidate := range request.SessionMessages {
					if strings.Contains(candidate.Text, "第一轮") {
						intent.MessageIDs = append(intent.MessageIDs, candidate.Number)
					}
				}
			}
			data, _ := json.Marshal(intent)
			_ = json.NewEncoder(w).Encode(object{"text": string(data)})
		case "/internal/v1/llm/vision":
			var input struct {
				Image []byte `json:"image"`
			}
			_ = json.NewDecoder(r.Body).Decode(&input)
			match := "NO"
			if bytes.Equal(input.Image, builtinOCRSample) {
				match = "MATCH"
			}
			_ = json.NewEncoder(w).Encode(object{"text": match})
		case "/internal/v1/llm/stream":
			var answer chatInput
			_ = json.NewDecoder(r.Body).Decode(&answer)
			probes <- probe{lastIntent, answer}
			w.Header().Set("Content-Type", "text/event-stream")
			_, _ = fmt.Fprint(w, "event: delta\ndata: {\"text\":\"Fixture answer\"}\n\nevent: done\ndata: {}\n\n")
		default:
			adapter.serve(w, r)
		}
	}))
	defer server.Close()
	decoyImage, err := os.ReadFile("../../scripts/fixtures/attachment-qa/error.png")
	if err != nil {
		t.Fatal(err)
	}
	images := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var data []byte
		switch {
		case strings.HasSuffix(r.URL.Path, "/"+photo):
			data = builtinOCRSample
		case strings.HasSuffix(r.URL.Path, "/"+decoy):
			data = decoyImage
		default:
			http.NotFound(w, r)
			return
		}
		w.Header().Set("ETag", `"early-image"`)
		http.ServeContent(w, r, "image-0183.png", time.Unix(1, 0), bytes.NewReader(data))
	}))
	defer images.Close()
	core, err := minio.NewCore(strings.TrimPrefix(images.URL, "http://"), &minio.Options{
		Creds: credentials.NewStaticV4("fixture", "fixture", ""), Region: "us-east-1", BucketLookup: minio.BucketLookupPath,
	})
	if err != nil {
		t.Fatal(err)
	}
	storage := &objectStorage{Core: *core, bucket: "fixture"}
	client := &runtimeClient{base: server.URL, timeout: timeouts.Current().LLM, client: *server.Client()}

	run := func(question string, attachments ...string) (turnIDs, probe) {
		t.Helper()
		ids := addTurn("queued", question, "", attachments...)
		claimed, err := claimTurn(ctx, db, turnLease())
		if err != nil || claimed.turn == nil || claimed.turn.TurnID != ids.TurnID {
			t.Fatalf("claim: %#v %v", claimed, err)
		}
		if err := generateTurn(ctx, db, client, storage, claimed.turn); err != nil {
			t.Fatal(err)
		}
		select {
		case result := <-probes:
			return ids, result
		default:
			t.Fatal("turn did not submit an answer")
			return ids, probe{}
		}
	}
	evidenceHas := func(t *testing.T, answer chatInput, facts ...string) {
		t.Helper()
		for _, fact := range facts {
			if !slices.ContainsFunc(answer.Messages, func(m message) bool { return strings.Contains(m.Content, fact) }) {
				t.Errorf("submitted answer input missing %q", fact)
			}
		}
	}
	_, documents := run("不要联网。对比旧版合同.pdf 和新版合同.pdf 第 2 至 4 页。")
	if len(documents.intent.Attachments) != 20 || !strings.Contains(documents.intent.SessionSummary, "压缩摘要") {
		t.Fatalf("Intent should see 20 eligible files and the summary, got %d and %q", len(documents.intent.Attachments), documents.intent.SessionSummary)
	}
	evidenceHas(t, documents.answer, "QZ-3377", "UV-1742", "p2-1", "p3-1", "p4-1", oldPDF, newPDF)

	namedTurn, namedVersion := run("不要联网。旧版合同.pdf 第 2 页的退款期是多少？")
	namedExcerpts := evidenceFrom[documentExcerpt](namedVersion.answer.Messages, "Attachment excerpts")
	if !slices.ContainsFunc(namedExcerpts, func(excerpt documentExcerpt) bool {
		return excerpt.AttachmentID == oldPDF && excerpt.Source == "p2-1"
	}) {
		t.Fatal("explicit version did not retrieve the old source")
	}

	var namedSources []string
	if err := db.QueryRow(ctx, "SELECT session_attachment_ids::text[] FROM conversation_turns WHERE id=$1", namedTurn.TurnID).Scan(&namedSources); err != nil ||
		!slices.Equal(namedSources, []string{oldPDF}) {
		t.Fatalf("explicit version selected %v, error=%v", namedSources, err)
	}

	recalledTurn, recalled := run("不要联网。给我第一轮的原话，以及你当时的回答。")
	evidenceHas(t, recalled.answer, "给猎隼计划保留 73 席", "总席位暂按 81 个估算", "&message="+first.UserID, "&message="+first.AssistantID)

	var recalledContent string
	if err := db.QueryRow(ctx, "SELECT content FROM conversation_messages WHERE id=$1", recalledTurn.AssistantID).Scan(&recalledContent); err != nil {
		t.Fatal(err)
	}
	for _, source := range []string{first.UserID, first.AssistantID} {
		if !strings.Contains(recalledContent, "](/?conversation="+conversationID+"&message="+source+")") {
			t.Errorf("missing clickable source %s in %q", source, recalledContent)
		}
	}

	assertAttachmentLink := func(ids turnIDs, href string) {
		t.Helper()
		var content string
		if err := db.QueryRow(ctx, "SELECT content FROM conversation_messages WHERE id=$1", ids.AssistantID).Scan(&content); err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(content, "]("+href+")") {
			t.Errorf("missing clickable attachment %s in %q", href, content)
		}
	}
	assertAttachmentLink(namedTurn, documentSourceURL(conversationID, oldPDF, "p2-1"))

	imageTurn, recalledImage := run("不要联网。最早那张有黄色三角形的图，右下角是什么？")
	if len(recalledImage.answer.Images) != 1 || recalledImage.answer.Images[0].Image != base64.StdEncoding.EncodeToString(builtinOCRSample) {
		t.Fatal("selected original image was not submitted to the answer model")
	}
	evidenceHas(t, recalledImage.answer, "&attachment="+photo)
	assertAttachmentLink(imageTurn, documentSourceURL(conversationID, photo, ""))

	searchTurn, locatedImage := run("不要联网。找那张带隐藏形状的早期图片，再看右下角。")
	if len(locatedImage.answer.Images) != 1 || locatedImage.answer.Images[0].Image != base64.StdEncoding.EncodeToString(builtinOCRSample) {
		t.Fatal("visual source discovery could not locate the original image")
	}
	var matches int
	if err := db.QueryRow(ctx, `SELECT (summary::jsonb->>'matches')::int FROM conversation_turn_steps
		WHERE turn_id=$1 AND step_key='session-image-search'`, searchTurn.TurnID).Scan(&matches); err != nil || matches != 1 {
		t.Fatalf("image search matches=%d error=%v", matches, err)
	}

	_, refined := run("不要联网。我们之前确认的仓库备用量是多少？")
	if !refined.intent.SessionRefined {
		t.Fatal("historical keyword reformulation did not use a second Intent pass")
	}
	evidenceHas(t, refined.answer, "502 units")

	recalledTableTurn, recalledTable := run("不要联网。重查首批库存.csv 第一条数据的 Quantity。")
	evidenceHas(t, recalledTable.answer, "Actual tool results", "\"89\"", "&attachment="+csvID)
	assertAttachmentLink(recalledTableTurn, documentSourceURL(conversationID, csvID, "l2-2"))

	_, unrelated := run("不要联网。给我写一个问候句。")
	if len(unrelated.answer.Images) != 0 || len(unrelated.intent.Attachments) != 20 {
		t.Fatal("unrelated turn should still receive candidates in Intent without dispatching image reads")
	}
	_, currentImage := run("不要联网。请用一句话描述这张截图整体是什么。", decoy)
	if len(currentImage.answer.Images) != 1 || currentImage.answer.Images[0].Image != base64.StdEncoding.EncodeToString(decoyImage) {
		t.Fatal("the current screenshot was replaced with a historical image")
	}

	numberedTurn, numbered := run("不要联网。请逐字引用你在第一轮给计划起的标题，附第一轮助手消息链接。")
	evidenceHas(t, numbered.answer, "总席位暂按 81 个估算", "&message="+first.AssistantID)
	middleTurn, recovered := run("不要联网。我前面提到过雾港文件柜，放在那里的是哪一个东侧备用发票编号？请附当时我说这句话的原消息链接。")
	evidenceHas(t, recovered.answer, "INV-POLAR-5921", "&message="+middle.UserID)
	ambiguousTurn, amendedSource := run("我之前说过西侧应急凭证在霞湾仓库。把后来补录那条的原消息链接发给我。")
	if !amendedSource.intent.SessionRefined {
		t.Fatal("tied message sources should go through the refined intent path")
	}
	evidenceHas(t, amendedSource.answer, "&message="+amended.UserID)
	for _, pair := range [][2]string{{numberedTurn.AssistantID, first.AssistantID}, {middleTurn.AssistantID, middle.UserID}, {ambiguousTurn.AssistantID, amended.UserID}} {
		var content string
		if err := db.QueryRow(ctx, "SELECT content FROM conversation_messages WHERE id=$1", pair[0]).Scan(&content); err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(content, "](/?conversation="+conversationID+"&message="+pair[1]+")") {
			t.Errorf("missing clickable source %s in %q", pair[1], content)
		}
	}

	var before int64
	if err := db.QueryRow(ctx, "SELECT position FROM conversation_messages WHERE id=$1", ambiguousTurn.UserID).Scan(&before); err != nil {
		t.Fatal(err)
	}
	owned := turnExecution{db: db, turn: &turn{conversationID: conversationID, accountID: evalAccount}}
	messages, err := owned.numberedSessionMessages(ctx, before, messageReference{turn: 46, roles: []string{"user"}})
	if err != nil || len(messages) != 1 || messages[0].ID != amended.UserID {
		t.Fatalf("failed turns must keep their place in the conversation: got %d messages, error=%v", len(messages), err)
	}
	outsider := turnExecution{db: db, turn: &turn{conversationID: conversationID, accountID: "other-account"}}
	messages, err = outsider.numberedSessionMessages(ctx, before, messageReference{turn: 1, roles: []string{"user"}})
	if err != nil || len(messages) != 0 {
		t.Fatalf("numbered recall exposed another account's messages: got %d messages, error=%v", len(messages), err)
	}
	anchors := []string{"雾港文件柜"}
	matchesOutside, err := outsider.searchSessionMessages(ctx, before, []string{"user"}, anchors, anchors)
	if err != nil || len(matchesOutside) != 0 {
		t.Fatalf("focused search exposed another account's messages: got %d messages, error=%v", len(matchesOutside), err)
	}

	duplicate := addFile(conversationID, "image-0183.png", "image/png", 40)
	addTurn("completed", "重传同名图片。", "已登记。", duplicate)
	orderedTurn, ordered := run("有两张都叫 image-0183.png。请看第一次上传的那张，右下角是什么？")
	if len(ordered.intent.Attachments) != 1 || len(ordered.answer.Images) != 1 ||
		ordered.answer.Images[0].Image != base64.StdEncoding.EncodeToString(builtinOCRSample) {
		t.Fatal("same-name upload order did not select the first original")
	}
	assertAttachmentLink(orderedTurn, documentSourceURL(conversationID, photo, ""))

	for range 10 {
		addTurn("completed", strings.Repeat("Pending history to compress. ", 30), "OK")
	}
	narrow.Store(true)
	deferredTurn, _ := run("不要联网。旧版合同.pdf 第 2 页的退款期是多少？")
	var firstStage, deferredStatus string
	if err := db.QueryRow(ctx, `SELECT context_budget->>'summaryStatus',context_budget->>'deferredSummaryStatus'
		FROM conversation_turns WHERE id=$1`, deferredTurn.TurnID).Scan(&firstStage, &deferredStatus); err != nil {
		t.Fatal(err)
	}
	if firstStage != "deferred" || deferredStatus != "fallback" || !answerCompletedBeforeSummary.Load() || summaryCalls.Load() != 1 {
		t.Fatalf("summary must run after answering and record failure: first=%s deferred=%s answer=%t calls=%d",
			firstStage, deferredStatus, answerCompletedBeforeSummary.Load(), summaryCalls.Load())
	}
	backoffTurn, _ := run("不要联网。旧版合同.pdf 第 3 页的退货暗号是什么？")
	var backoff string
	if err := db.QueryRow(ctx, "SELECT context_budget->>'summaryStatus' FROM conversation_turns WHERE id=$1", backoffTurn.TurnID).Scan(&backoff); err != nil {
		t.Fatal(err)
	}
	if backoff != "backoff" || summaryCalls.Load() != 1 {
		t.Fatalf("failed summary should observe backoff: status=%s calls=%d", backoff, summaryCalls.Load())
	}
	exec("DELETE FROM conversation_context_summaries WHERE conversation_id=$1", conversationID)
	excerpt, err := marshalJSON([]documentExcerpt{{File: "旧版合同.pdf", AttachmentID: oldPDF, Source: "p2-1",
		URL: documentSourceURL(conversationID, oldPDF, "p2-1"), Text: strings.Repeat("raw document excerpt ", 600)}})
	if err != nil {
		t.Fatal(err)
	}
	exec(`UPDATE conversation_turns SET submitted_messages=$2 WHERE id=$1`, first.TurnID,
		[]message{{"user", attachmentContextPrefix + string(excerpt)}, {"user", "第一轮用户原话：给猎隼计划保留 73 席。"}})
	allowSummary.Store(true)
	initialTurn, _ := run("不要联网。旧版合同.pdf 第 2 页的退款期是多少？")
	if err := db.QueryRow(ctx, `SELECT context_budget->>'summaryStatus',COALESCE(context_budget->>'deferredSummaryStatus','')
		FROM conversation_turns WHERE id=$1`, initialTurn.TurnID).Scan(&firstStage, &deferredStatus); err != nil {
		t.Fatal(err)
	}
	if firstStage != "deferred" || deferredStatus != "updated" || !answerCompletedBeforeSummary.Load() || summaryCalls.Load() != 2 {
		t.Fatalf("first summary should be saved after answering: first=%s deferred=%s answer=%t calls=%d",
			firstStage, deferredStatus, answerCompletedBeforeSummary.Load(), summaryCalls.Load())
	}
	saved, err := readSummary(ctx, db, conversationID)
	if err != nil || saved.Through == 0 || !strings.Contains(string(saved.Content), "猎隼计划") {
		t.Fatalf("first summary was not persisted: %+v, error=%v", saved, err)
	}
	request := <-summaryProbes
	settings := timeouts.Current()
	if request.budget > settings.Standard || (settings.Standard > settings.AuxLLM && request.budget <= settings.AuxLLM) {
		t.Fatalf("deferred summary received the wrong stage budget: %v", request.budget)
	}
	for _, want := range []string{"旧版合同.pdf", oldPDF, "p2-1", "保留 73 席", "暂按 81 个估算"} {
		if !strings.Contains(request.content, want) {
			t.Errorf("summary request missing %q", want)
		}
	}
	if strings.Contains(request.content, "raw document excerpt") {
		t.Fatal("summary request replayed the large raw document excerpt")
	}
	exec("DELETE FROM conversation_context_summaries WHERE conversation_id=$1", conversationID)
	plainTurn, _ := run("记下今天的对话，简短确认即可。")
	if err := db.QueryRow(ctx, `SELECT context_budget->>'summaryStatus',COALESCE(context_budget->>'deferredSummaryStatus','')
		FROM conversation_turns WHERE id=$1`, plainTurn.TurnID).Scan(&firstStage, &deferredStatus); err != nil {
		t.Fatal(err)
	}
	if firstStage != "fallback" || deferredStatus != "updated" || !answerCompletedBeforeSummary.Load() || summaryCalls.Load() != 4 {
		t.Fatalf("foreground timeout should recover after answering: first=%s deferred=%s answer=%t calls=%d",
			firstStage, deferredStatus, answerCompletedBeforeSummary.Load(), summaryCalls.Load())
	}
	narrow.Store(false)

	var reread []string
	if err := db.QueryRow(ctx, "SELECT session_attachment_ids::text[] FROM conversation_turns WHERE id=$1", imageTurn.TurnID).Scan(&reread); err != nil ||
		!slices.Equal(reread, []string{photo}) {
		t.Fatalf("recorded image sources=%v error=%v", reread, err)
	}
	tx, err := db.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	if _, err := tx.Exec(ctx, "DELETE FROM conversation_files WHERE conversation_id=$1 AND object_id=$2", conversationID, photo); err != nil {
		t.Fatal(err)
	}
	if err := invalidateAttachmentContext(ctx, tx, conversationID, photo); err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	var invalidated bool
	if err := db.QueryRow(ctx, "SELECT skill_evidence_invalid AND submitted_messages IS NULL FROM conversation_turns WHERE id=$1", imageTurn.TurnID).Scan(&invalidated); err != nil || !invalidated {
		t.Fatalf("deleted image evidence still active: %t, %v", invalidated, err)
	}
}

func TestSessionTableGroupFiltersAllSourceRows(t *testing.T) {
	var rows []tableRow
	for i := range 60 {
		region := "南区"
		if i >= 40 {
			region = "北区"
		}
		rows = append(rows, tableRow{documentSegment: documentSegment{Location: &documentLocation{
			Row: i + 2,
			Cells: []documentCell{
				{Column: "Region", Type: "text", Value: region},
				{Column: "Month", Type: "text", Value: "2026-12"},
				{Column: "Amount", Type: "number", Value: "2.5"},
			},
		}}})
	}
	call := toolRequest{Name: "table_group", Args: json.RawMessage(`{
		"range":{"file":1,"start":2,"end":61},
		"key":"Month","amount":"Amount",
		"filters":[{"column":"Region","operator":"eq","value":"南区"}]
	}`)}
	_, result, err := executeTableTool(call, func(tableRange) ([]tableRow, error) { return rows, nil })
	if err != nil {
		t.Fatal(err)
	}
	output := result.(object)
	groups := output["groups"].([]object)
	if len(groups) != 1 || groups[0]["sum"] != "100" || output["matchedRows"] != 40 {
		t.Fatalf("expected all 40 matching rows, got %+v", output)
	}
}
