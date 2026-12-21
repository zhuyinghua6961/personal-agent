package backend

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"personal-agent/backend-go/internal/prompts"
	"personal-agent/backend-go/internal/skills"
)

func TestSkillAvailabilityOnQueuedAndRetriedTurns(t *testing.T) {
	db := integrationDB(t)
	ctx := context.Background()
	const otherAccount = "skill-market-other"
	if _, err := db.Exec(ctx, "INSERT INTO accounts (id) VALUES ($1),($2)", evalAccount, otherAccount); err != nil {
		t.Fatal(err)
	}
	version, err := prompts.DefaultVersion()
	if err != nil {
		t.Fatal(err)
	}
	var fixture harnessEvalCase
	fixture.ID, fixture.Input.Query = "skill-market", "请调用「文档总结」技能整理附件"
	initial := seedEvalTurn(t, db, fixture, version)
	var conversation string
	if err := db.QueryRow(ctx, "SELECT conversation_id FROM conversation_turns WHERE id=$1", initial.TurnID).Scan(&conversation); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(ctx, "UPDATE conversation_turns SET status='completed' WHERE id=$1", initial.TurnID); err != nil {
		t.Fatal(err)
	}
	queue := func(key, retry string) (turnIDs, error) {
		return transaction(ctx, db, pgx.TxOptions{}, func(tx pgx.Tx) (turnIDs, error) {
			return queueTurn(ctx, tx, evalAccount, conversation, "market-test",
				turnSubmission{key: key, model: evalModel, content: fixture.Input.Query, retryOf: retry, attachments: []string{}, thinkingMode: "default"},
				turnConfig{promptVersion: version})
		})
	}

	queued, err := queue("explicit", "")
	if err != nil {
		t.Fatal(err)
	}
	const id = "document-summary"
	if err := writeSkillState(ctx, db, evalAccount, id, skillDisabled); err != nil {
		t.Fatal(err)
	}
	if err := checkAvailableSkill(ctx, db, otherAccount, id); err != nil {
		t.Fatalf("disabling a skill affected another account: %v", err)
	}

	claimed, err := claimTurn(ctx, db, time.Minute)
	if err != nil || claimed.turn == nil || claimed.turn.TurnID != queued.TurnID || claimed.turn.requestedSkill != id {
		t.Fatalf("claim did not preserve the named invocation: %+v, %v", claimed, err)
	}
	harness := turnHarness{turnExecution: turnExecution{db: db, turn: claimed.turn}}
	if _, _, _, err := harness.selectedSkill(ctx, nil); err != skillDisabledError {
		t.Fatalf("disabled after queuing: %v", err)
	}
	candidates, err := harness.skillCandidates(ctx)
	if err != nil {
		t.Fatal(err)
	}
	for _, candidate := range candidates {
		if candidate.ID == id || candidate.ID == skills.CreatorID {
			t.Fatalf("unexpected automatic candidate %s", candidate.ID)
		}
	}
	if _, err := db.Exec(ctx, "UPDATE conversation_turns SET status='failed',lease_expires_at=NULL WHERE id=$1", queued.TurnID); err != nil {
		t.Fatal(err)
	}
	if _, err := queue("disabled-retry", queued.TurnID); err != skillDisabledError {
		t.Fatalf("retry while disabled: %v", err)
	}
	if err := writeSkillState(ctx, db, evalAccount, id, skillEnabled); err != nil {
		t.Fatal(err)
	}
	retry, err := queue("enabled-retry", queued.TurnID)
	if err != nil {
		t.Fatal(err)
	}
	claimed, err = claimTurn(ctx, db, time.Minute)
	if err != nil || claimed.turn == nil || claimed.turn.TurnID != retry.TurnID {
		t.Fatalf("claim retry: %+v, %v", claimed, err)
	}
	harness.turn = claimed.turn
	definition, _, activation, err := harness.selectedSkill(ctx, nil)
	if err != nil || definition.ID != id || activation != "retry" {
		t.Fatalf("enabled retry selected %q (%s): %v", definition.ID, activation, err)
	}
	if err := writeSkillState(ctx, db, evalAccount, id, skillRemoved); err != nil {
		t.Fatal(err)
	}
	if _, _, _, err := harness.selectedSkill(ctx, nil); err != skillNotInstalled {
		t.Fatalf("retry after deletion: %v", err)
	}
}

func TestResolveNamedSkill(t *testing.T) {
	catalog := []marketSkill{
		{Definition: skills.Definition{ID: "custom", Name: "周报整理"}, State: skillEnabled},
		{Definition: skills.Definition{ID: "custom-long", Name: "周报整理 每周"}, State: skillEnabled},
		{Definition: skills.Definition{ID: "deleted", Name: "会议纪要"}, State: skillRemoved},
		{Definition: skills.Definition{ID: skills.GenerateID, Name: "文档生成"}, State: skillEnabled},
	}
	for _, test := range []struct {
		text, id string
		err      error
	}{
		{"调用 周报整理 技能做本周总结", "custom", nil},
		{"请使用「周报整理」帮我总结", "custom", nil},
		{"请帮我用周报整理技能做本周总结", "custom", nil},
		{"run the 周报整理 skill to summarize this week", "custom", nil},
		{"/skills 周报整理 每周 做本周总结", "custom-long", nil},
		{"/skills　生成文件 写报告", skills.GenerateID, nil},
		{"/skills generate-file 写报告", skills.GenerateID, nil},
		{"/skills 会议纪要 整理录音", "", skillNotInstalled},
		{"帮我调用会议纪要技能整理录音", "", skillNotInstalled},
		{"调用「未安装」技能做周报", "", skillNotInstalled},
		{"不用调用周报整理技能", "", nil},
		{"使用 Python 调用函数", "", nil},
		{"在文档中写「调用周报整理技能」", "", nil},
		{strings.Repeat("使用工具", 20), "", nil},
	} {
		id, err := resolveNamedSkill(test.text, catalog)
		if id != test.id || err != test.err {
			t.Errorf("%q resolved to %q, %v, want %q, %v", test.text, id, err, test.id, test.err)
		}
	}
}

func TestParseSkillDraftStrictClarifyAndFull(t *testing.T) {
	const ready = "技能草稿已生成。确认内容后，保存到「已安装」。"
	validDrafts := []struct {
		raw  string
		want skillDraft
	}{
		{
			raw:  `{"name":" 库存核对 ","description":" 按 SKU 核对库存 ","inputHint":" 提供库存表 ","instructions":" 核对每个 SKU 的数量。 "}`,
			want: skillDraft{Name: "库存核对", Description: "按 SKU 核对库存", InputHint: "提供库存表", Instructions: "核对每个 SKU 的数量。"},
		},
		{
			raw:  "```json\n{\"name\":\"" + strings.Repeat("技", 48) + "\",\"description\":\"" + strings.Repeat("d", 240) + "\",\"inputHint\":\"" + strings.Repeat("h", 240) + "\",\"instructions\":\"" + strings.Repeat("i", 4000) + "\"}\n```",
			want: skillDraft{Name: strings.Repeat("技", 48), Description: strings.Repeat("d", 240), InputHint: strings.Repeat("h", 240), Instructions: strings.Repeat("i", 4000)},
		},
	}
	for _, tc := range validDrafts {
		draft, reply, err := parseSkillDraft(tc.raw)
		if err != nil || reply != ready || draft == nil || *draft != tc.want {
			t.Fatalf("parseSkillDraft(%q) = %+v, %q, %v", tc.raw, draft, reply, err)
		}
	}
	for _, tc := range []struct{ raw, want string }{
		{`{"question":"  Which warehouse?  "}`, "Which warehouse?"},
		{"```json\n{\"question\":\"" + strings.Repeat("q", 600) + "\"}\n```", strings.Repeat("q", 600)},
	} {
		draft, reply, err := parseSkillDraft(tc.raw)
		if err != nil || draft != nil || reply != tc.want {
			t.Fatalf("clarify %q = %+v, %q, %v; want %q", tc.raw, draft, reply, err, tc.want)
		}
	}
	invalid := []string{
		``,
		`{}`,
		`[]`,
		`"text"`,
		`{"question":""}`,
		`{"question":"   "}`,
		`{"question":null}`,
		`{"question":"` + strings.Repeat("q", 601) + `"}`,
		`{"question":"Which warehouse?"} {}`,
		`{"question":"Why?","name":"Draft"}`,
		`{"question":"Why?","name":"","description":"","inputHint":"","instructions":""}`,
		`{"question":"Why?","extra":true}`,
		`{"name":"Draft","description":"Outline","inputHint":"Brief"}`,
		`{"name":"Draft","description":"Outline","inputHint":"Brief","instructions":""}`,
		`{"name":"","description":"Outline","inputHint":"Brief","instructions":"Do it"}`,
		`{"name":"Draft","description":"Outline","inputHint":"Brief","instructions":"Do it","question":""}`,
		`{"name":"Draft","description":"Outline","inputHint":"Brief","instructions":"Do it","extra":true}`,
		`{"name":null,"description":"Outline","inputHint":"Brief","instructions":"Do it"}`,
		`{"name":1,"description":"Outline","inputHint":"Brief","instructions":"Do it"}`,
		`{"name":"` + strings.Repeat("n", 49) + `","description":"Outline","inputHint":"Brief","instructions":"Do it"}`,
		`{"name":"Draft","description":"` + strings.Repeat("d", 241) + `","inputHint":"Brief","instructions":"Do it"}`,
		`{"name":"Draft","description":"Outline","inputHint":"` + strings.Repeat("h", 241) + `","instructions":"Do it"}`,
		`{"name":"Draft","description":"Outline","inputHint":"Brief","instructions":"` + strings.Repeat("i", 4001) + `"}`,
		`{"name":"Draft\nName","description":"Outline","inputHint":"Brief","instructions":"Do it"}`,
		`{"name":"Draft","description":"Outline\u0000","inputHint":"Brief","instructions":"Do it"}`,
	}
	for _, raw := range invalid {
		if draft, reply, err := parseSkillDraft(raw); err != skillDraftInvalid || draft != nil || reply != "" {
			t.Fatalf("parseSkillDraft(%q) = %+v, %q, %v; want invalid", raw, draft, reply, err)
		}
	}
}
