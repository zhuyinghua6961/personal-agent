package backend

import (
	"context"
	"encoding/json"
	"errors"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
)

func TestConversationSearchScopePaginationAndDeletion(t *testing.T) {
	db := integrationDB(t)
	ctx := context.Background()
	for _, statement := range []string{
		"INSERT INTO accounts (id) VALUES ('search-alice'),('search-bob')",
	} {
		if _, err := db.Exec(ctx, statement); err != nil {
			t.Fatal(err)
		}
	}
	base := time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)
	insertConversation := func(account, title string, archived, execution bool, updated time.Time) string {
		t.Helper()
		id := uuid.NewString()
		if _, err := db.Exec(ctx, `INSERT INTO conversations (id,account_id,title,archived,pinned,scheduled_execution,updated_at)
			VALUES ($1,$2,$3,$4,false,$5,$6)`, id, account, title, archived, execution, updated); err != nil {
			t.Fatal(err)
		}
		return id
	}
	insertTurn := func(account, conversation, question, answer string, at time.Time) (string, string) {
		t.Helper()
		turnID, userID, assistantID := uuid.NewString(), uuid.NewString(), uuid.NewString()
		if _, err := db.Exec(ctx, `INSERT INTO conversation_turns
			(id,conversation_id,idempotency_key,user_message_id,assistant_message_id,model_id,request_id,status,queued_at)
			VALUES ($1,$2,$3,$4,$5,'mock/chat','req','completed',$6)`,
			turnID, conversation, uuid.NewString(), userID, assistantID, at); err != nil {
			t.Fatal(err)
		}
		if _, err := db.Exec(ctx, `INSERT INTO conversation_messages (id,conversation_id,turn_id,role,content)
			VALUES ($1,$2,$3,'user',$4),($5,$2,$3,'assistant',$6)`,
			userID, conversation, turnID, question, assistantID, answer); err != nil {
			t.Fatal(err)
		}
		return userID, assistantID
	}

	old := insertConversation("search-alice", "季度预算复盘", false, false, base)
	insertTurn("search-alice", old, "请整理项目预算明细", "最终答案是星河计划需要保留。", base.Add(time.Hour))
	archived := insertConversation("search-alice", "Budget Report 2025", true, false, base.Add(2*time.Hour))
	_, archivedAnswer := insertTurn("search-alice", archived, "show me revenue", `Revenue grew 42% in 2025. See Q1_summary in C:\Reports.`, base.Add(3*time.Hour))
	execution := insertConversation("search-alice", "内部执行", false, true, base.Add(4*time.Hour))
	insertTurn("search-alice", execution, "星河计划", "星河计划内部正文", base.Add(5*time.Hour))
	bob := insertConversation("search-bob", "星河计划", false, false, base.Add(6*time.Hour))
	insertTurn("search-bob", bob, "星河计划", "星河计划属于另一个账号", base.Add(7*time.Hour))

	search := func(accountID, query string) (int, []map[string]any, string, string) {
		t.Helper()
		rr := httptest.NewRecorder()
		req := httptest.NewRequest("GET", "/v1/conversations/search?q="+query, nil)
		err := (&Service{db: db}).searchConversations(&request{Request: req, ResponseWriter: rr, id: "test", account: account{ID: accountID}})
		if err != nil {
			var issue *apiError
			if errors.As(err, &issue) {
				return issue.Status, nil, "", issue.Code
			}
			t.Fatal(err)
		}
		var body struct {
			Items      []map[string]any `json:"items"`
			NextCursor *string          `json:"nextCursor"`
		}
		if err := json.Unmarshal(rr.Body.Bytes(), &body); err != nil {
			t.Fatal(err)
		}
		var cursor string
		if body.NextCursor != nil {
			cursor = *body.NextCursor
		}
		return rr.Code, body.Items, cursor, ""
	}

	status, items, _, code := search("search-alice", "%E6%98%9F%E6%B2%B3%E8%AE%A1%E5%88%92")
	if status != 200 || len(items) != 1 {
		t.Fatalf("Chinese answer search: status=%d code=%s items=%#v", status, code, items)
	}
	hit := items[0]
	if hit["type"] != "message" || hit["conversationId"] != old || hit["role"] != "assistant" ||
		hit["conversationTitle"] != "季度预算复盘" || !strings.Contains(hit["snippet"].(string), "星河计划") {
		t.Fatalf("unexpected answer hit: %#v", hit)
	}
	if hit["messageId"] == nil || hit["time"] == "" {
		t.Fatalf("answer hit lacks message id or time: %#v", hit)
	}

	status, items, _, code = search("search-alice", "%E9%A2%84%E7%AE%97")
	if status != 200 || code != "" || len(items) != 2 {
		t.Fatalf("title+message matches: status=%d code=%s items=%#v", status, code, items)
	}
	kinds := map[string]bool{}
	for _, item := range items {
		kinds[item["type"].(string)] = true
		if item["conversationId"] != old {
			t.Fatalf("unexpected conversation in matches: %#v", item)
		}
	}
	if !kinds["title"] || !kinds["message"] {
		t.Fatalf("expected both title and message hits: %#v", kinds)
	}

	status, items, _, code = search("search-alice", "BUDGET%20report")
	if status != 200 || code != "" || len(items) != 1 || items[0]["type"] != "title" ||
		items[0]["conversationId"] != archived || items[0]["conversationArchived"] != true {
		t.Fatalf("archived English title search: status=%d code=%s items=%#v", status, code, items)
	}
	status, items, _, code = search("search-alice", "REVENUE%2042")
	if status != 200 || code != "" || len(items) != 1 || items[0]["messageId"] != archivedAnswer ||
		items[0]["role"] != "assistant" || !strings.Contains(strings.ToLower(items[0]["snippet"].(string)), "revenue grew 42%") {
		t.Fatalf("case-insensitive English/number search: status=%d code=%s items=%#v", status, code, items)
	}
	status, items, _, code = search("search-alice", "show")
	if status != 200 || code != "" || len(items) != 1 || items[0]["role"] != "user" {
		t.Fatalf("user question search: status=%d code=%s items=%#v", status, code, items)
	}
	for _, term := range []string{"%", "_", "\\"} {
		status, items, _, code := search("search-alice", url.QueryEscape(term))
		if status != 200 || len(items) != 1 || items[0]["messageId"] != archivedAnswer {
			t.Fatalf("literal %q search: status=%d code=%s items=%#v", term, status, code, items)
		}
	}

	// Pagination must preserve both result kinds without duplicates.
	var firstPage []map[string]any
	var cursor string
	{
		rr := httptest.NewRecorder()
		req := httptest.NewRequest("GET", "/?q=%E9%A2%84%E7%AE%97&limit=1", nil)
		err := (&Service{db: db}).searchConversations(&request{Request: req, ResponseWriter: rr, id: "test", account: account{ID: "search-alice"}})
		if err != nil {
			t.Fatal(err)
		}
		var page struct {
			Items      []map[string]any `json:"items"`
			NextCursor *string          `json:"nextCursor"`
		}
		if err := json.Unmarshal(rr.Body.Bytes(), &page); err != nil || len(page.Items) != 1 || page.NextCursor == nil {
			t.Fatalf("first page: %#v %v", page, err)
		}
		firstPage, cursor = page.Items, *page.NextCursor
	}
	rr := httptest.NewRecorder()
	req := httptest.NewRequest("GET", "/?q=%E9%A2%84%E7%AE%97&limit=1&cursor="+cursor, nil)
	if err := (&Service{db: db}).searchConversations(&request{Request: req, ResponseWriter: rr, id: "test", account: account{ID: "search-alice"}}); err != nil {
		t.Fatal(err)
	}
	var second struct {
		Items      []map[string]any `json:"items"`
		NextCursor any              `json:"nextCursor"`
	}
	if err := json.Unmarshal(rr.Body.Bytes(), &second); err != nil || len(second.Items) != 1 || second.NextCursor != nil {
		t.Fatalf("second page: %#v %v", second, err)
	}
	if firstPage[0]["type"] == second.Items[0]["type"] {
		t.Fatalf("pagination repeated a result: %#v %#v", firstPage, second.Items)
	}

	// The other account sees only its own matching conversation, and a
	// scheduled-execution row never enters search.
	status, items, _, code = search("search-bob", "%E6%98%9F%E6%B2%B3%E8%AE%A1%E5%88%92")
	if status != 200 || code != "" || len(items) != 3 {
		t.Fatalf("other account search: status=%d code=%s items=%#v", status, code, items)
	}
	for _, item := range items {
		if item["conversationId"] != bob {
			t.Fatalf("cross-account leak: %#v", item)
		}
	}

	// Deleting a conversation removes its title without a search index cleanup
	// step because the index is on live rows and the query joins ownership.
	deleted := insertConversation("search-alice", "即将删除的独特标题词", false, false, base.Add(8*time.Hour))
	status, items, _, code = search("search-alice", "%E7%8B%AC%E7%89%B9%E6%A0%87%E9%A2%98%E8%AF%8D")
	if status != 200 || code != "" || len(items) != 1 || items[0]["conversationId"] != deleted {
		t.Fatalf("before deletion: status=%d code=%s items=%#v", status, code, items)
	}
	if _, err := db.Exec(ctx, "DELETE FROM conversations WHERE id=$1", deleted); err != nil {
		t.Fatal(err)
	}
	status, items, _, code = search("search-alice", "%E7%8B%AC%E7%89%B9%E6%A0%87%E9%A2%98%E8%AF%8D")
	if status != 200 || code != "" || len(items) != 0 {
		t.Fatalf("after deletion: status=%d code=%s items=%#v", status, code, items)
	}

	for _, target := range []string{"/?q=", "/?q=" + strings.Repeat("a", 101), "/?q=a&limit=0", "/?q=a&limit=51", "/?q=a&cursor=bad"} {
		rr := httptest.NewRecorder()
		req := httptest.NewRequest("GET", target, nil)
		err := (&Service{db: db}).searchConversations(&request{Request: req, ResponseWriter: rr, id: "test", account: account{ID: "search-alice"}})
		var issue *apiError
		if !errors.As(err, &issue) || issue.Status != 400 {
			t.Fatalf("invalid search %q: %v", target, err)
		}
	}
}

func TestConversationMessageWindowAndTargetOwnership(t *testing.T) {
	db := integrationDB(t)
	ctx := context.Background()
	if _, err := db.Exec(ctx, "INSERT INTO accounts (id) VALUES ('window-alice'),('window-bob')"); err != nil {
		t.Fatal(err)
	}
	conversation := uuid.NewString()
	if _, err := db.Exec(ctx, `INSERT INTO conversations (id,account_id,title) VALUES ($1,'window-alice','窗口测试')`, conversation); err != nil {
		t.Fatal(err)
	}
	other := uuid.NewString()
	if _, err := db.Exec(ctx, `INSERT INTO conversations (id,account_id,title) VALUES ($1,'window-alice','另一会话')`, other); err != nil {
		t.Fatal(err)
	}
	var userIDs, assistantIDs []string
	base := time.Date(2026, 2, 3, 4, 5, 6, 0, time.UTC)
	insertPair := func(conversationID string, index int) {
		t.Helper()
		turnID, userID, assistantID := uuid.NewString(), uuid.NewString(), uuid.NewString()
		if _, err := db.Exec(ctx, `INSERT INTO conversation_turns
			(id,conversation_id,idempotency_key,user_message_id,assistant_message_id,model_id,request_id,status,queued_at)
			VALUES ($1,$2,$3,$4,$5,'mock/chat','req','completed',$6)`,
			turnID, conversationID, uuid.NewString(), userID, assistantID, base.Add(time.Duration(index)*time.Minute)); err != nil {
			t.Fatal(err)
		}
		if _, err := db.Exec(ctx, `INSERT INTO conversation_messages (id,conversation_id,turn_id,role,content)
			VALUES ($1,$2,$3,'user',$4),($5,$2,$3,'assistant',$6)`,
			userID, conversationID, turnID, "问题 "+string(rune('A'+index)), assistantID, "回答 "+string(rune('A'+index))); err != nil {
			t.Fatal(err)
		}
		userIDs = append(userIDs, userID)
		assistantIDs = append(assistantIDs, assistantID)
	}
	for index := range 6 {
		insertPair(conversation, index)
	}
	otherQuestionID := uuid.NewString()
	otherAnswerID := uuid.NewString()
	otherTurnID := uuid.NewString()
	if _, err := db.Exec(ctx, `INSERT INTO conversation_turns
		(id,conversation_id,idempotency_key,user_message_id,assistant_message_id,model_id,request_id,status)
		VALUES ($1,$2,$3,$4,$5,'mock/chat','req','completed')`,
		otherTurnID, other, uuid.NewString(), otherQuestionID, otherAnswerID); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(ctx, `INSERT INTO conversation_messages (id,conversation_id,turn_id,role,content)
		VALUES ($1,$2,$3,'user','另一会话问题'),($4,$2,$3,'assistant','另一会话回答')`,
		otherQuestionID, other, otherTurnID, otherAnswerID); err != nil {
		t.Fatal(err)
	}

	detail := func(accountID, id, query string) (int, map[string]any, string) {
		t.Helper()
		req := httptest.NewRequest("GET", "/?x=1"+query, nil)
		req = withTestID(req, id)
		rr := httptest.NewRecorder()
		err := (&Service{db: db}).conversationDetail(&request{Request: req, ResponseWriter: rr, id: "test", account: account{ID: accountID}})
		if err != nil {
			var issue *apiError
			if errors.As(err, &issue) {
				return issue.Status, nil, issue.Code
			}
			t.Fatal(err)
		}
		var body map[string]any
		if err := json.Unmarshal(rr.Body.Bytes(), &body); err != nil {
			t.Fatal(err)
		}
		return rr.Code, body, ""
	}
	messageIDs := func(body map[string]any) []string {
		var ids []string
		for _, raw := range body["messages"].([]any) {
			ids = append(ids, raw.(map[string]any)["id"].(string))
		}
		return ids
	}
	latestStatus, latest, latestCode := detail("window-alice", conversation, "&limit=4")
	if latestStatus != 200 || latestCode != "" {
		t.Fatalf("latest window: status=%d code=%s", latestStatus, latestCode)
	}
	latestIDs := messageIDs(latest)
	expectedLatest := []string{userIDs[4], assistantIDs[4], userIDs[5], assistantIDs[5]}
	if strings.Join(latestIDs, ",") != strings.Join(expectedLatest, ",") ||
		latest["hasOlder"] != true || latest["hasNewer"] != false ||
		latest["oldestPosition"] == nil || latest["newestPosition"] == nil {
		t.Fatalf("latest window mismatch: ids=%v flags=%v positions=%v,%v", latestIDs, latest, latest["oldestPosition"], latest["newestPosition"])
	}
	oldestPosition := int64(latest["oldestPosition"].(float64))
	olderStatus, older, olderCode := detail("window-alice", conversation, "&limit=4&before="+jsonNumber(oldestPosition))
	if olderStatus != 200 || olderCode != "" {
		t.Fatalf("older window: status=%d code=%s", olderStatus, olderCode)
	}
	olderIDs := messageIDs(older)
	expectedOlder := []string{userIDs[2], assistantIDs[2], userIDs[3], assistantIDs[3]}
	if strings.Join(olderIDs, ",") != strings.Join(expectedOlder, ",") || older["hasOlder"] != true || older["hasNewer"] != true {
		t.Fatalf("older window mismatch: ids=%v flags=%v", olderIDs, older)
	}
	olderOldest := int64(older["oldestPosition"].(float64))
	_, oldest, _ := detail("window-alice", conversation, "&limit=4&before="+jsonNumber(olderOldest))
	if ids := messageIDs(oldest); strings.Join(ids, ",") != strings.Join([]string{userIDs[0], assistantIDs[0], userIDs[1], assistantIDs[1]}, ",") ||
		oldest["hasOlder"] != false || oldest["hasNewer"] != true {
		t.Fatalf("oldest window mismatch: %v %v", ids, oldest)
	}

	target := userIDs[2]
	aroundStatus, around, aroundCode := detail("window-alice", conversation, "&limit=5&around="+target)
	if aroundStatus != 200 || aroundCode != "" || around["hasOlder"] != true || around["hasNewer"] != true {
		t.Fatalf("around window: status=%d code=%s body=%#v", aroundStatus, aroundCode, around)
	}
	aroundIDs := messageIDs(around)
	if len(aroundIDs) != 5 || !strings.Contains(strings.Join(aroundIDs, ","), target) {
		t.Fatalf("around window did not include target: %v", aroundIDs)
	}
	_, all, _ := detail("window-alice", conversation, "")
	if len(messageIDs(all)) != 12 {
		t.Fatalf("legacy detail should keep returning all messages, got %d", len(messageIDs(all)))
	}

	status, _, code := detail("window-bob", conversation, "&limit=4")
	if status != 404 || code != "CONVERSATION_NOT_FOUND" {
		t.Fatalf("cross-account conversation detail: status=%d code=%s", status, code)
	}
	status, _, code = detail("window-alice", conversation, "&limit=4&around="+otherAnswerID)
	if status != 404 || code != "MESSAGE_NOT_FOUND" {
		t.Fatalf("message outside conversation: status=%d code=%s", status, code)
	}
	for _, query := range []string{"&before=1&after=2", "&around=" + target + "&before=1", "&limit=0", "&limit=101", "&before=abc"} {
		status, _, code := detail("window-alice", conversation, query)
		if status != 400 || code != "INVALID_REQUEST" {
			t.Fatalf("invalid window %q: status=%d code=%s", query, status, code)
		}
	}
}

func jsonNumber(value int64) string {
	raw, _ := json.Marshal(value)
	return string(raw)
}
