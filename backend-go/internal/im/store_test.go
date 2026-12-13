package im

import (
	"context"
	"errors"
	"os"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"personal-agent/backend-go/migrations"
)

func TestQQMemoryLifecycle(t *testing.T) {
	ctx := t.Context()
	dsn := os.Getenv("TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("set TEST_DATABASE_URL to test QQ durability with PostgreSQL")
	}
	db, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := migrations.Apply(ctx, db); err != nil {
		t.Fatal(err)
	}
	settings := Settings{
		Instance: uuid.New(), AppID: "bot", Key: make([]byte, 32),
		Notice: "本地测试告知。", NoticeVersion: "v1",
	}
	store, err := NewStore(db, settings)
	if err != nil {
		t.Fatal(err)
	}
	release, err := store.Activate(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer release()
	defer func() {
		if _, err := db.Exec(context.Background(), "DELETE FROM im_instances WHERE id=$1", settings.Instance); err != nil {
			t.Error(err)
		}
	}()

	now := time.Now().Add(-5 * time.Minute)
	event := func(kind, peer, sender, role, text string) Event {
		now = now.Add(time.Second)
		return Event{Kind: kind, Peer: peer, Sender: sender, ID: uuid.NewString(), Role: role, Text: text, At: now}
	}
	ingest := func(event Event) {
		t.Helper()
		if err := store.Ingest(ctx, event); err != nil {
			t.Fatal(err)
		}
	}
	var requests []Input
	var replies []Reply
	var failID string
	generate := func(_ context.Context, input Input) (string, error) {
		requests = append(requests, input)
		return "generated " + input.Question, nil
	}
	send := func(_ context.Context, reply Reply) error {
		replies = append(replies, reply)
		if reply.EventID == failID {
			return errors.New("missing acknowledgement")
		}
		return nil
	}
	drain := func() {
		t.Helper()
		for i := 0; i < 40; i++ {
			worked, err := store.Step(ctx, generate, send)
			if err != nil {
				t.Fatal(err)
			}
			if !worked {
				return
			}
		}
		t.Fatal("jobs did not drain")
	}

	write := event("direct", "A", "A", "", "/记住 上线 / 发版 | 私聊偏好")
	var duplicates sync.WaitGroup
	for i := 0; i < 6; i++ {
		duplicates.Add(1)
		go func() {
			defer duplicates.Done()
			if err := store.Ingest(ctx, write); err != nil {
				t.Error(err)
			}
		}()
	}
	duplicates.Wait()
	drain()
	if len(replies) != 1 || len(requests) != 0 {
		t.Fatalf("expected one memory acknowledgement, got %d and %d", len(replies), len(requests))
	}
	id := strings.TrimSuffix(strings.TrimPrefix(replies[0].Text, "已保存记忆 "), "。")

	// A service restart keeps chat scope, topics, and idempotency.
	if competingRelease, err := store.Activate(ctx); err == nil {
		competingRelease()
		t.Fatal("another gateway acquired the active instance lock")
	}
	release()
	store, err = NewStore(db, settings)
	if err != nil {
		t.Fatal(err)
	}
	release, err = store.Activate(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer release()
	ingest(event("direct", "A", "A", "", "发版怎么做？"))
	ingest(event("group", "G", "A", "member", "/记住 上线 | 普通成员写入"))
	ingest(event("group", "G", "A", "member", "发版怎么做？"))
	drain()
	if len(requests) != 2 || !requests[0].ToolsAllowed || !requests[1].ToolsAllowed {
		t.Fatalf("expected two model calls with tools enabled, got %d", len(requests))
	}
	if len(requests[0].Memory) != 1 || !strings.Contains(requests[0].Memory[0], "私聊偏好") ||
		len(requests[1].Memory) != 0 {
		t.Fatal("alias recall or group/direct isolation failed")
	}

	ingest(event("group", "G", "B", "owner", "/记住 部署 / 发版 | 先确认16点"))
	drain()
	groupID := strings.TrimSuffix(strings.TrimPrefix(replies[len(replies)-1].Text, "已保存记忆 "), "。")
	ingest(event("group", "G", "B", "owner", "/更新 "+groupID+" | 现定17点"))
	first := event("group", "G", "A", "member", "发版几点？")
	failID = first.ID
	ingest(first)
	ingest(event("group", "G", "A", "member", "原来发版几点？"))
	drain()
	current, historical := requests[2], requests[3]
	if len(current.Memory) != 1 || !strings.Contains(current.Memory[0], "现定17点") ||
		strings.Contains(current.Memory[0], "先确认16点") || len(historical.Memory) != 1 ||
		!strings.Contains(historical.Memory[0], "先确认16点") {
		t.Fatal("current and historical markdown versions were mixed")
	}
	if strings.Contains(strings.Join(historical.History, "\n"), "助手已回复") {
		// An earlier successful group message can exist, but not the failed one.
		for _, line := range historical.History {
			if strings.HasPrefix(line, "助手已回复") && strings.Contains(line, "发版几点？") {
				t.Fatal("an unconfirmed reply entered history")
			}
		}
	}
	ingest(event("direct", "A", "A", "", "/忘记 "+id))
	ingest(event("direct", "A", "A", "", "发版怎么做？"))
	drain()
	if added := requests[len(requests)-1]; len(added.Memory) != 0 || len(added.History) != 0 {
		t.Fatal("forgotten content was still recalled")
	}

	ingest(event("group", "G", "B", "owner", "/撤销"))
	ingest(event("group", "G", "A", "member", "发版几点？"))
	drain()
	if added := requests[len(requests)-1]; len(added.Memory) != 0 || len(added.History) != 0 {
		t.Fatal("content derived from revoked data was still recalled")
	}
	ingest(event("direct", "A", "A", "", "/工具撤销"))
	ingest(event("direct", "A", "A", "", "工具已停用"))
	drain()
	if requests[len(requests)-1].ToolsAllowed {
		t.Fatal("revoked tools were still available")
	}
	ingest(event("direct", "A", "A", "", "/工具同意"))
	ingest(event("direct", "A", "A", "", "工具已恢复"))
	drain()
	if !requests[len(requests)-1].ToolsAllowed {
		t.Fatal("tools were not restored")
	}
	consent := event("direct", "A", "A", "", "/同意 v1")
	ingest(consent)
	drain()
	ingest(event("direct", "A", "A", "", "/撤销"))
	ingest(consent)
	ingest(event("direct", "A", "A", "", "should remain blocked"))
	drain()
	for _, input := range requests {
		if strings.Contains(input.Question, "should remain blocked") {
			t.Fatal("replayed consent reactivated the chat")
		}
	}

	ingest(event("direct", "A", "A", "", "/同意"))
	ingest(event("direct", "A", "A", "", "恢复后继续聊天"))
	drain()
	if !requests[len(requests)-1].ToolsAllowed || !strings.Contains(requests[len(requests)-1].Question, "恢复后继续聊天") {
		t.Fatal("chat and tools were not available after resuming")
	}

	for _, kind := range []string{"direct", "group"} {
		t.Run("long reply "+kind, func(t *testing.T) {
			type delivery struct {
				complete bool
				reason   string
			}
			var deliveries []delivery
			store.settings.FinishAnswer = func(_ context.Context, _ pgx.Tx, _ string, complete bool, reason string) error {
				deliveries = append(deliveries, delivery{complete, reason})
				return nil
			}
			defer func() { store.settings.FinishAnswer = nil }()
			peer := "long-" + kind
			answer := strings.Repeat("中", 499) + "🌏" + strings.Repeat("长回复。\n", 80) + "保留末尾"
			first := event(kind, peer, "long", "member", "请给详细回复")
			ingest(first)
			var messages []Reply
			send := func(_ context.Context, reply Reply) error {
				messages = append(messages, reply)
				return nil
			}
			respond := func(context.Context, Input) (string, error) { return answer, nil }
			if err := store.drain(ctx, respond, send); err != nil {
				t.Fatal(err)
			}
			var received strings.Builder
			for index, part := range messages {
				if part.Sequence != index+1 || part.EventID != first.ID || part.Peer != peer || part.Kind != kind || len(part.Text) > 1500 || !utf8.ValidString(part.Text) {
					t.Fatalf("invalid QQ segment: bytes=%d", len(part.Text))
				}
				received.WriteString(part.Text)
			}
			if len(messages) != 2 || received.String() != answer {
				t.Fatalf("QQ delivered %d messages with %d of %d bytes, tail received=%t", len(messages), received.Len(), len(answer),
					strings.HasSuffix(received.String(), "保留末尾"))
			}
			if len(deliveries) != 1 || !deliveries[0].complete {
				t.Fatalf("confirmed long reply did not report delivery: %+v", deliveries)
			}

			ingest(event(kind, peer, "long", "member", "继续"))
			respond = func(_ context.Context, input Input) (string, error) {
				if len(input.History) < 1 || input.History[0] != "助手已回复 "+answer {
					t.Error("history did not include the entire delivered reply")
				}
				return "收到", nil
			}
			if err := store.drain(ctx, respond, send); err != nil {
				t.Fatal(err)
			}

			overlong := strings.Repeat("🌏中", 1200)
			const notice = "回复超出 QQ 单轮发送上限，请回复「继续」。"
			messages = nil
			ingest(event(kind, peer, "long", "member", "请给更长的回复"))
			respond = func(context.Context, Input) (string, error) { return overlong, nil }
			if err := store.drain(ctx, respond, send); err != nil {
				t.Fatal(err)
			}
			maxParts := 4
			if kind == "group" {
				maxParts = 5
			}
			if len(messages) != maxParts || !strings.HasSuffix(messages[len(messages)-1].Text, notice) {
				t.Fatalf("QQ reply quota not enforced, got %d parts", len(messages))
			}
			if len(deliveries) != 3 || deliveries[2] != (delivery{false, "QQ_TRUNCATED"}) {
				t.Fatalf("truncated reply reported as complete: %+v", deliveries)
			}
			received.Reset()
			for index, part := range messages {
				if part.Sequence != index+1 || len(part.Text) > 1500 || !utf8.ValidString(part.Text) {
					t.Fatalf("invalid QQ part %d, bytes=%d", index+1, len(part.Text))
				}
				received.WriteString(part.Text)
			}

			ingest(event(kind, peer, "long", "member", "继续"))
			respond = func(_ context.Context, input Input) (string, error) {
				if len(input.History) < 1 || input.History[0] != "助手已回复 "+received.String() {
					t.Error("history did not match the delivered portion")
				}
				return "部分发送验证 " + answer, nil
			}
			var attempted int
			rejectSecond := func(_ context.Context, part Reply) error {
				attempted++
				if part.Sequence == 2 {
					return ErrSendRejected
				}
				return nil
			}
			if err := store.drain(ctx, respond, rejectSecond); err != nil || attempted != 2 {
				t.Fatalf("partial reply attempted %d parts, err=%v", attempted, err)
			}
			if len(deliveries) != 4 || deliveries[3] != (delivery{false, "QQ_failed"}) {
				t.Fatalf("partially confirmed reply reported as complete: %+v", deliveries)
			}
			ingest(event(kind, peer, "long", "member", "再次继续"))
			respond = func(_ context.Context, input Input) (string, error) {
				if strings.Contains(strings.Join(input.History, "\n"), "助手已回复 部分发送验证") {
					t.Error("a reply with an unconfirmed part entered history")
				}
				return "收到", nil
			}
			if err := store.drain(ctx, respond, send); err != nil {
				t.Fatal(err)
			}
		})
	}

	queuedBeforeRestore := event("group", "G", "A", "member", "old restored job")
	ingest(queuedBeforeRestore)
	store.settings.AcceptAfter = now.Add(time.Second)
	if err := store.FenceRestore(ctx); err != nil {
		t.Fatal(err)
	}
	ingest(queuedBeforeRestore)
	count := len(requests)
	drain()
	if len(requests) != count {
		t.Fatal("a restored or replayed job ran")
	}
}
