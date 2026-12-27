package backend

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"personal-agent/backend-go/internal/skills"
)

const (
	skillEnabled  = "enabled"
	skillDisabled = "disabled"
	skillRemoved  = "removed"
)

var skillNotInstalled = problem(422, "SKILL_NOT_INSTALLED", "此技能尚未安装。请在技能市场安装后重试。")
var skillDisabledError = problem(422, "SKILL_DISABLED", "此技能已禁用。请在技能市场的「已安装」中启用后重试。")
var skillLockedError = problem(422, "SKILL_LOCKED", "此技能为系统默认内置技能，不可关闭或卸载。")
var skillAmbiguous = problem(422, "SKILL_AMBIGUOUS", "找到多个同名技能。请从技能列表选择要调用的技能。")
var skillDraftInvalid = problem(502, "SKILL_DRAFT_INVALID", "未能生成可保存的技能草稿，请重试本轮。")
var skillDraftMissing = problem(404, "SKILL_DRAFT_NOT_FOUND", "未找到可保存的技能草稿。")

type skillDraft struct {
	Name         string `json:"name"`
	Description  string `json:"description"`
	InputHint    string `json:"inputHint"`
	Instructions string `json:"instructions"`
}

func (d skillDraft) valid() bool {
	return validText(d.Name, 48) && !strings.ContainsFunc(d.Name, unicode.IsControl) &&
		validText(d.Description, 240) && validText(d.InputHint, 240) && validText(d.Instructions, 4000)
}

func parseSkillDraft(raw string) (*skillDraft, string, error) {
	raw = strings.TrimSpace(raw)
	if body, ok := strings.CutPrefix(raw, "```"); ok {
		if header, content, ok := strings.Cut(body, "\n"); ok && oneOf(strings.TrimSpace(header), "", "json") {
			if content, ok := strings.CutSuffix(content, "```"); ok {
				raw = strings.TrimSpace(content)
			}
		}
	}
	if !json.Valid([]byte(raw)) {
		return nil, "", skillDraftInvalid
	}
	var fields map[string]json.RawMessage
	if json.Unmarshal([]byte(raw), &fields) != nil || fields == nil {
		return nil, "", skillDraftInvalid
	}
	for key := range fields {
		if !oneOf(key, "name", "description", "inputHint", "instructions", "question") {
			return nil, "", skillDraftInvalid
		}
	}
	text := func(key string) (string, bool) {
		token, present := fields[key]
		if !present {
			return "", false
		}
		var value *string
		if json.Unmarshal(token, &value) != nil || value == nil {
			return "", false
		}
		return *value, true
	}
	hasDraft := false
	for _, key := range []string{"name", "description", "inputHint", "instructions"} {
		if _, present := fields[key]; present {
			hasDraft = true
		}
	}
	_, hasQuestion := fields["question"]
	// Clarification and a full draft are exclusive shapes. Presence of either
	// field family (even with an empty value) rejects a mixed response.
	if hasQuestion == hasDraft {
		return nil, "", skillDraftInvalid
	}
	if hasQuestion {
		question, ok := text("question")
		if !ok || !validText(question, 600) {
			return nil, "", skillDraftInvalid
		}
		return nil, strings.TrimSpace(question), nil
	}
	name, okName := text("name")
	description, okDescription := text("description")
	inputHint, okInputHint := text("inputHint")
	instructions, okInstructions := text("instructions")
	if !okName || !okDescription || !okInputHint || !okInstructions {
		return nil, "", skillDraftInvalid
	}
	draft := skillDraft{strings.TrimSpace(name), strings.TrimSpace(description), strings.TrimSpace(inputHint), strings.TrimSpace(instructions)}
	if !draft.valid() {
		return nil, "", skillDraftInvalid
	}
	return &draft, "技能草稿已生成。确认内容后，保存到「已安装」。", nil
}

type marketSkill struct {
	skills.Definition
	State     string `json:"state"`
	Source    string `json:"source"`
	Published bool   `json:"published"`
}

func builtinMarketSkill(definition skills.Definition) marketSkill {
	return marketSkill{Definition: definition, State: skillEnabled, Source: "builtin"}
}

func accountSkillCatalog(ctx context.Context, db database, accountID string, discover bool) ([]marketSkill, error) {
	catalog := make([]marketSkill, 0)
	for _, definition := range skills.List() {
		if definition.ID == skills.GenerateID {
			setting, err := readFeature(ctx, db, featureExports, false)
			if err != nil {
				return nil, err
			}
			if !setting.Enabled {
				continue
			}
		}
		if definition.ID == skills.TableTransformID {
			enabled, err := tableTransformEnabled(ctx, db, false)
			if err != nil {
				return nil, err
			}
			if !enabled {
				continue
			}
		}
		catalog = append(catalog, builtinMarketSkill(definition))
	}
	states, err := queryRows(ctx, db, "SELECT skill_id,state FROM account_skill_states WHERE account_id=$1",
		func(row rowScanner) ([2]string, error) {
			var pair [2]string
			err := row.Scan(&pair[0], &pair[1])
			return pair, err
		}, accountID)
	if err != nil {
		return nil, err
	}
	for _, state := range states {
		for i := range catalog {
			if catalog[i].ID == state[0] {
				if skills.IsLocked(catalog[i].ID) {
					catalog[i].State = skillEnabled
				} else {
					catalog[i].State = state[1]
				}
				break
			}
		}
	}
	custom, err := queryRows(ctx, db, `SELECT s.id::text,s.version,s.name,s.description,s.input_hint,
			COALESCE(a.state,'removed'),CASE WHEN s.owner_id=$1 THEN 'personal' ELSE 'community' END,s.published_at IS NOT NULL
		FROM marketplace_skills s LEFT JOIN account_skill_states a ON a.account_id=$1 AND a.skill_id=s.id::text
		WHERE a.skill_id IS NOT NULL OR ($2 AND s.published_at IS NOT NULL)
		ORDER BY s.name,s.id`, func(row rowScanner) (marketSkill, error) {
		var item marketSkill
		err := row.Scan(&item.ID, &item.Version, &item.Name, &item.Description, &item.InputHint, &item.State, &item.Source, &item.Published)
		return item, err
	}, accountID, discover)
	return append(catalog, custom...), err
}

func skillStateError(state string) error {
	switch state {
	case skillEnabled:
		return nil
	case skillDisabled:
		return skillDisabledError
	default:
		return skillNotInstalled
	}
}

func checkAvailableSkill(ctx context.Context, db database, accountID, id string) error {
	if id == "" {
		return nil
	}
	if skills.IsLocked(id) {
		return nil
	}
	builtin := knownSkill(id)
	state := skillRemoved
	if builtin {
		state = skillEnabled
	}
	var override string
	err := db.QueryRow(ctx, `SELECT state FROM account_skill_states WHERE account_id=$1 AND skill_id=$2
		AND ($3 OR EXISTS(SELECT 1 FROM marketplace_skills WHERE id::text=$2))`, accountID, id, builtin).Scan(&override)
	if err == nil {
		state = override
	} else if !errors.Is(err, pgx.ErrNoRows) {
		return err
	}
	return skillStateError(state)
}

func enabledSkillCatalog(ctx context.Context, db database, accountID string) ([]marketSkill, error) {
	catalog, err := accountSkillCatalog(ctx, db, accountID, false)
	if err != nil {
		return nil, err
	}
	return slices.DeleteFunc(catalog, func(item marketSkill) bool { return item.State != skillEnabled }), nil
}

func (s *Service) availableSkills(r *request) error {
	catalog, err := enabledSkillCatalog(r.Context(), s.db, r.account.ID)
	if err != nil {
		return err
	}
	return r.json(200, object{"skills": catalog})
}

func (s *Service) skillMarket(r *request) error {
	catalog, err := accountSkillCatalog(r.Context(), s.db, r.account.ID, true)
	if err != nil {
		return err
	}
	discover, installed := []marketSkill{}, []marketSkill{}
	for _, item := range catalog {
		if item.State != skillRemoved {
			installed = append(installed, item)
		}
		if item.Source == "builtin" || item.Published {
			discover = append(discover, item)
		}
	}
	return r.json(200, object{"discover": discover, "installed": installed})
}

func lockSkillAccount(ctx context.Context, tx pgx.Tx, accountID string) error {
	return tx.QueryRow(ctx, "SELECT id FROM accounts WHERE id=$1 FOR NO KEY UPDATE", accountID).Scan(&accountID)
}

func writeSkillState(ctx context.Context, db database, accountID, id, state string) error {
	_, err := db.Exec(ctx, `INSERT INTO account_skill_states (account_id,skill_id,state) VALUES ($1,$2,$3)
		ON CONFLICT (account_id,skill_id) DO UPDATE SET state=EXCLUDED.state`, accountID, id, state)
	return err
}

func (s *Service) changeSkill(r *request) error {
	ctx, accountID, id := r.Context(), r.account.ID, r.param("skillID")
	if !knownSkill(id) && !uuidPattern.MatchString(id) {
		return skillNotInstalled
	}
	action := "remove"
	if r.Method != "DELETE" {
		body, err := r.body(1024, true, conversationInvalid, llmTooLarge)
		if err != nil {
			return err
		}
		action = textValue(body["action"])
		if !allowedFields(body, "action") || !oneOf(action, "install", "enable", "disable", "publish") {
			return conversationInvalid
		}
	}
	if skills.IsLocked(id) && oneOf(action, "disable", "remove") {
		return skillLockedError
	}
	_, err := transaction(ctx, s.db, pgx.TxOptions{}, func(tx pgx.Tx) (struct{}, error) {
		var empty struct{}
		if err := lockSkillAccount(ctx, tx, accountID); err != nil {
			return empty, err
		}
		current := checkAvailableSkill(ctx, tx, accountID, id)
		if current != nil && current != skillDisabledError && current != skillNotInstalled {
			return empty, current
		}
		switch action {
		case "install":
			if current != skillNotInstalled {
				return empty, nil
			}
			if !knownSkill(id) {
				var visible bool
				err := tx.QueryRow(ctx, "SELECT published_at IS NOT NULL FROM marketplace_skills WHERE id=$1", id).Scan(&visible)
				if errors.Is(err, pgx.ErrNoRows) || err == nil && !visible {
					return empty, skillNotInstalled
				}
				if err != nil {
					return empty, err
				}
			}
			return empty, writeSkillState(ctx, tx, accountID, id, skillEnabled)
		case "enable", "disable":
			if current == skillNotInstalled {
				return empty, current
			}
			state := skillEnabled
			if action == "disable" {
				state = skillDisabled
			}
			return empty, writeSkillState(ctx, tx, accountID, id, state)
		case "publish":
			if !uuidPattern.MatchString(id) || current == skillNotInstalled {
				return empty, skillNotInstalled
			}
			tag, err := tx.Exec(ctx, `UPDATE marketplace_skills SET published_at=COALESCE(published_at,clock_timestamp())
				WHERE id=$1 AND owner_id=$2`, id, accountID)
			if err == nil && tag.RowsAffected() == 0 {
				err = skillNotInstalled
			}
			return empty, err
		default:
			if current == skillNotInstalled {
				return empty, nil
			}
			return empty, writeSkillState(ctx, tx, accountID, id, skillRemoved)
		}
	})
	if err == nil {
		r.WriteHeader(204)
	}
	return err
}

func (s *Service) saveSkillDraft(r *request) error {
	ctx, accountID, id := r.Context(), r.account.ID, r.param("turnID")
	if !uuidPattern.MatchString(id) {
		return skillDraftMissing
	}
	_, err := transaction(ctx, s.db, pgx.TxOptions{}, func(tx pgx.Tx) (struct{}, error) {
		var empty struct{}
		if err := lockSkillAccount(ctx, tx, accountID); err != nil {
			return empty, err
		}
		var draft skillDraft
		err := tx.QueryRow(ctx, `SELECT t.skill->'draft' FROM conversation_turns t JOIN conversations c ON c.id=t.conversation_id
			WHERE t.id=$1 AND c.account_id=$2 AND t.status='completed' AND t.skill->>'id'=$3 AND t.skill ? 'draft'`,
			id, accountID, skills.CreatorID).Scan(&draft)
		if errors.Is(err, pgx.ErrNoRows) {
			return empty, skillDraftMissing
		}
		if err != nil {
			return empty, err
		}
		if !draft.valid() {
			return empty, skillDraftMissing
		}
		data, _ := json.Marshal(draft)
		version := fmt.Sprintf("%x", sha256.Sum256(data))
		tag, err := tx.Exec(ctx, `INSERT INTO marketplace_skills (id,owner_id,version,name,description,input_hint,instructions)
			VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (id) DO NOTHING`,
			id, accountID, version, draft.Name, draft.Description, draft.InputHint, draft.Instructions)
		if err != nil || tag.RowsAffected() == 0 {
			return empty, err
		}
		return empty, writeSkillState(ctx, tx, accountID, id, skillEnabled)
	})
	if err != nil {
		return err
	}
	return r.json(200, object{"id": id})
}

var skillCallPrefix = regexp.MustCompile(`(?i)^(?:请(?:你)?\s*)?(?:帮我\s*)?(?:先\s*)?(?:调用|使用|运行|用)\s*|^(?:please\s+)?(?:call|run|use)\s+(?:the\s+)?`)

func slashSkillArgs(content string) (string, bool) {
	suffix, found := strings.CutPrefix(trim(content), "/skills")
	first, _ := utf8.DecodeRuneInString(suffix)
	return trim(suffix), found && (suffix == "" || strings.ContainsRune(jsWhitespace, first))
}

func skillCommandNames(name, id string) []string {
	names := []string{name, id}
	if id == skills.GenerateID {
		names = append(names, "生成文件")
	}
	return names
}

func skillCommandRequest(content, name, id string) string {
	args, found := slashSkillArgs(content)
	if !found {
		return trim(content)
	}
	for _, alias := range skillCommandNames(name, id) {
		if suffix, ok := cutSkillName(args, alias); ok {
			return trim(suffix)
		}
	}
	return trim(content)
}

func cutSkillName(args, name string) (string, bool) {
	if len(args) < len(name) || !strings.EqualFold(args[:len(name)], name) {
		return "", false
	}
	suffix := args[len(name):]
	first, _ := utf8.DecodeRuneInString(suffix)
	return suffix, suffix == "" || strings.ContainsRune(jsWhitespace, first)
}

var explicitSkillSuffix = regexp.MustCompile(`^(?:["“「『][^"”」』\n]+["”」』]\s*技能|[^，。！？,!?：:\n]{1,48}?技能)(?:$|[\s，。！？,!?：:]|做|来|帮|处理|生成|总结|整理|创建|分析|对比)`)
var explicitEnglishSkillSuffix = regexp.MustCompile(`(?i)^.{1,48}?\s+skill(?:$|[\s,.!?:])`)
var otherSkillTask = regexp.MustCompile(`^(?:做|来|帮|处理|生成|总结|整理|创建|分析|对比)`)

func resolveNamedSkill(content string, catalog []marketSkill) (string, error) {
	if args, found := slashSkillArgs(content); found {
		var matches []marketSkill
		longest := 0
		for _, item := range catalog {
			for _, name := range skillCommandNames(item.Name, item.ID) {
				if _, ok := cutSkillName(args, name); !ok || len(name) < longest {
					continue
				}
				if len(name) > longest {
					longest, matches = len(name), nil
				}
				if !slices.ContainsFunc(matches, func(match marketSkill) bool { return match.ID == item.ID }) {
					matches = append(matches, item)
				}
			}
		}
		return availableNamedSkill(matches)
	}
	content = strings.TrimSpace(content)
	prefix := skillCallPrefix.FindStringIndex(content)
	if prefix == nil {
		return "", nil
	}
	body := strings.TrimSpace(content[prefix[1]:])
	target := strings.ToLower(body)
	var matches []marketSkill
	longest := 0
	for _, item := range catalog {
		var aliases []string
		for _, name := range skillCommandNames(item.Name, item.ID) {
			name = strings.ToLower(name)
			aliases = append(aliases, "「"+name+"」", "『"+name+"』", "“"+name+"”", "\""+name+"\"", name)
		}
		for _, alias := range aliases {
			suffix, matched := strings.CutPrefix(target, alias)
			if !matched || len(alias) < longest {
				continue
			}
			trimmed := strings.TrimLeft(suffix, " \t\u3000")
			first, _ := utf8.DecodeRuneInString(suffix)
			if suffix != "" && !unicode.IsSpace(first) && !unicode.IsPunct(first) && !strings.HasPrefix(trimmed, "技能") && !otherSkillTask.MatchString(trimmed) {
				continue
			}
			if len(alias) > longest {
				longest, matches = len(alias), nil
			}
			if !slices.ContainsFunc(matches, func(match marketSkill) bool { return match.ID == item.ID }) {
				matches = append(matches, item)
			}
		}
	}
	if len(matches) == 0 {
		if explicitSkillSuffix.MatchString(body) || explicitEnglishSkillSuffix.MatchString(body) {
			return "", skillNotInstalled
		}
		return "", nil
	}
	return availableNamedSkill(matches)
}

func availableNamedSkill(matches []marketSkill) (string, error) {
	active := slices.DeleteFunc(slices.Clone(matches), func(item marketSkill) bool { return item.State != skillEnabled })
	switch {
	case len(active) == 1:
		return active[0].ID, nil
	case len(active) > 1:
		return "", skillAmbiguous
	case slices.ContainsFunc(matches, func(item marketSkill) bool { return item.State == skillDisabled }):
		return "", skillDisabledError
	default:
		return "", skillNotInstalled
	}
}

func queuedSkillCatalog(ctx context.Context, db database, accountID string, submission turnSubmission) ([]pinnedSkill, string, error) {
	catalog, err := accountSkillCatalog(ctx, db, accountID, false)
	if err != nil {
		return nil, "", err
	}
	requested := submission.skillID
	named := ""
	if requested == "" {
		named, err = resolveNamedSkill(submission.content, catalog)
		if err != nil {
			return nil, "", err
		}
		requested = named
	}
	result := make([]pinnedSkill, 0, len(skills.List()))
	for _, item := range catalog {
		if item.ID == requested {
			if err := skillStateError(item.State); err != nil {
				return nil, "", err
			}
			if _, found := slashSkillArgs(submission.content); found {
				task := skillCommandRequest(submission.content, item.Name, item.ID)
				if task == "" || task == trim(submission.content) {
					return nil, "", problem(422, "SKILL_TASK_REQUIRED", "请选择技能并填写要交给它的任务。")
				}
			}
			if item.Source != "builtin" {
				err := db.QueryRow(ctx, "SELECT instructions FROM marketplace_skills WHERE id=$1", item.ID).Scan(&item.Prompt)
				if err != nil {
					return nil, "", err
				}
			}
			result = append(result, pinnedSkill{item.Definition, item.Prompt})
			requested = ""
		} else if item.State == skillEnabled && item.Source == "builtin" && item.ID != skills.CreatorID {
			result = append(result, pinnedSkill{item.Definition, item.Prompt})
		}
	}
	if requested != "" {
		return nil, "", skillNotInstalled
	}
	return result, named, nil
}
