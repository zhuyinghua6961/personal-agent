package backend

import (
	"context"
	"net/http"
	"regexp"
	"unicode/utf8"

	"personal-agent/backend-go/internal/prompts"
)

type profilePreferences struct {
	FormOfAddress string `json:"formOfAddress"`
	ResponseStyle string `json:"responseStyle"`
	ReplyLanguage string `json:"replyLanguage"`
}

type chatPreferences struct {
	profilePreferences
	DefaultPromptVersion string `json:"defaultPromptVersion"`
}

func (p profilePreferences) forChat() (*chatPreferences, error) {
	if p.FormOfAddress == "" && p.ResponseStyle == "default" && p.ReplyLanguage == "follow" {
		return nil, nil
	}
	version, err := prompts.DefaultVersion()
	if err != nil {
		return nil, err
	}
	return &chatPreferences{p, version}, nil
}

func readProfilePreferences(ctx context.Context, db database, accountID string) (profilePreferences, error) {
	var preferences profilePreferences
	err := db.QueryRow(ctx, `SELECT COALESCE(p.form_of_address,''),COALESCE(p.response_style,'default'),COALESCE(p.reply_language,'follow')
		FROM accounts a LEFT JOIN account_profiles p ON p.account_id=a.id WHERE a.id=$1`, accountID).
		Scan(&preferences.FormOfAddress, &preferences.ResponseStyle, &preferences.ReplyLanguage)
	return preferences, err
}

func (s *Service) getProfilePreferences(r *request) error {
	preferences, err := readProfilePreferences(r.Context(), s.db, r.account.ID)
	if err != nil {
		return err
	}
	return r.json(http.StatusOK, preferences)
}

var addressCharacters = regexp.MustCompile(`^[\p{L}\p{M}\p{N} .·・'’‐‑-]*$`)

func (s *Service) updateProfilePreferences(r *request) error {
	invalidPreferences := invalid("请输入有效的个人偏好。")
	body, err := r.body(1024, true, invalidPreferences, invalidPreferences)
	if err != nil {
		return err
	}
	if !allowedFields(body, "formOfAddress", "responseStyle", "replyLanguage") {
		return invalidPreferences
	}
	if len(body) == 0 {
		return s.getProfilePreferences(r)
	}
	var address, style, language *string
	if value, exists := body["formOfAddress"]; exists {
		raw := textValue(value)
		name := trim(raw)
		if !wellFormedField(r.rawBody, "formOfAddress") || !addressCharacters.MatchString(raw) || utf8.RuneCountInString(name) > 40 {
			return invalid("称呼最多 40 个字符，可使用文字、数字、空格和常见姓名标点。")
		}
		address = &name
	}
	if value, exists := body["responseStyle"]; exists {
		selected := textValue(value)
		if !oneOf(selected, "default", "concise", "professional", "detailed", "casual") {
			return invalid("请选择有效的表达风格。")
		}
		style = &selected
	}
	if value, exists := body["replyLanguage"]; exists {
		selected := textValue(value)
		if !oneOf(selected, "follow", "zh-CN", "en") {
			return invalid("请选择有效的回复语言。")
		}
		language = &selected
	}
	var saved profilePreferences
	err = s.db.QueryRow(r.Context(), `INSERT INTO account_profiles AS p (account_id,form_of_address,response_style,reply_language)
		VALUES ($1,COALESCE($2,''),COALESCE($3,'default'),COALESCE($4,'follow'))
		ON CONFLICT (account_id) DO UPDATE SET form_of_address=COALESCE($2,p.form_of_address),
			response_style=COALESCE($3,p.response_style),reply_language=COALESCE($4,p.reply_language)
		RETURNING form_of_address,response_style,reply_language`, r.account.ID, address, style, language).
		Scan(&saved.FormOfAddress, &saved.ResponseStyle, &saved.ReplyLanguage)
	if err != nil {
		return err
	}
	return r.json(http.StatusOK, saved)
}
