package im

import (
	"context"
	"errors"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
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
	defer func() { release() }()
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

	ingest(event("direct", "A", "A", "", "unconsented"))
	drain()
	if len(requests)+len(replies) != 0 {
		t.Fatal("unconsented message was processed")
	}
	ingest(event("direct", "A", "A", "", "/隐私"))
	consent := event("direct", "A", "A", "", "/同意 v1")
	ingest(consent)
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
	if len(replies) != 3 || len(requests) != 0 {
		t.Fatalf("expected control and memory acknowledgements, got %d and %d", len(replies), len(requests))
	}
	id := strings.TrimSuffix(strings.TrimPrefix(replies[2].Text, "已保存记忆 "), "。")

	// A service restart keeps chat scope, topics, and idempotency.
	release()
	store, err = NewStore(db, settings)
	if err != nil {
		t.Fatal(err)
	}
	release, err = store.Activate(ctx)
	if err != nil {
		t.Fatal(err)
	}
	ingest(event("direct", "A", "A", "", "发版怎么做？"))
	ingest(event("group", "G", "A", "member", "/同意 v1"))
	ingest(event("group", "G", "A", "member", "/记住 上线 | 普通成员写入"))
	ingest(event("group", "G", "A", "member", "发版怎么做？"))
	drain()
	if len(requests) != 2 {
		t.Fatalf("expected two model calls, got %d", len(requests))
	}
	if len(requests[0].Memory) != 1 || !strings.Contains(requests[0].Memory[0], "私聊偏好") ||
		len(requests[1].Memory) != 0 {
		t.Fatal("alias recall or group/direct isolation failed")
	}

	ingest(event("group", "G", "B", "owner", "/同意 v1"))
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
	ingest(event("direct", "A", "A", "", "/撤销"))
	ingest(consent)
	ingest(event("direct", "A", "A", "", "should remain blocked"))
	drain()
	for _, input := range requests {
		if strings.Contains(input.Question, "should remain blocked") {
			t.Fatal("replayed consent reactivated the chat")
		}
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
