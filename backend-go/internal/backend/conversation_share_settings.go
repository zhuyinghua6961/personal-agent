package backend

import (
	"context"
	"encoding/base64"
	"errors"
	"net"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"strings"

	"github.com/jackc/pgx/v5"
)

var shareHost = regexp.MustCompile(`^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$`)

type conversationShareConfig struct {
	key     []byte
	origins map[string]struct{}
}

func loadConversationShareConfig(userOrigin string) (conversationShareConfig, error) {
	cfg := conversationShareConfig{origins: make(map[string]struct{})}
	if raw := os.Getenv("CONVERSATION_SHARE_KEY"); raw != "" {
		key, err := base64.RawURLEncoding.Strict().DecodeString(raw)
		if err != nil || len(key) != 32 {
			return cfg, errors.New("CONVERSATION_SHARE_KEY must be 32 bytes encoded as unpadded base64url")
		}
		cfg.key = key
	}
	if origin := normalizeShareOrigin(userOrigin); origin != "" {
		cfg.origins[origin] = struct{}{}
	}
	if host := os.Getenv("CONVERSATION_SHARE_HOST"); host != "" {
		if !shareHost.MatchString(host) {
			return cfg, errors.New("CONVERSATION_SHARE_HOST must be a lowercase hostname")
		}
		cfg.origins["https://"+host] = struct{}{}
	}
	for _, raw := range strings.Split(os.Getenv("CONVERSATION_SHARE_EXTRA_ORIGINS"), ",") {
		if strings.TrimSpace(raw) == "" {
			continue
		}
		origin := normalizeShareOrigin(raw)
		if origin == "" {
			return cfg, errors.New("invalid CONVERSATION_SHARE_EXTRA_ORIGINS entry")
		}
		cfg.origins[origin] = struct{}{}
	}
	return cfg, nil
}

func normalizeShareOrigin(raw string) string {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.Host == "" || u.User != nil || u.RawQuery != "" || u.ForceQuery ||
		strings.Contains(raw, "#") || (u.EscapedPath() != "" && u.EscapedPath() != "/") {
		return ""
	}
	host := strings.ToLower(u.Hostname())
	ip := net.ParseIP(host)
	if ip == nil && !shareHost.MatchString(host) {
		return ""
	}
	port := u.Port()
	switch u.Scheme {
	case "http":
		if host != "localhost" && (ip == nil || !ip.IsLoopback()) {
			return ""
		}
		if port == "80" {
			port = ""
		}
	case "https":
		if port == "443" {
			port = ""
		}
	default:
		return ""
	}
	if port != "" {
		n, err := strconv.ParseUint(port, 10, 16)
		if err != nil || n == 0 {
			return ""
		}
		host = net.JoinHostPort(host, strconv.FormatUint(n, 10))
	} else if strings.Contains(host, ":") {
		host = "[" + host + "]"
	}
	return u.Scheme + "://" + host
}

type conversationShareSettings struct {
	Enabled    bool   `json:"enabled"`
	BaseURL    string `json:"baseUrl"`
	Revision   int64  `json:"revision"`
	Generation int64  `json:"-"`
	CanEnable  bool   `json:"canEnable"`
}

func (s *Service) shareSettings(ctx context.Context, db database, lock string) (conversationShareSettings, error) {
	out := conversationShareSettings{CanEnable: len(s.sharing.key) == 32 && len(s.sharing.origins) > 0}
	err := db.QueryRow(ctx, "SELECT enabled,base_url,revision,generation FROM conversation_share_settings WHERE singleton"+lock).
		Scan(&out.Enabled, &out.BaseURL, &out.Revision, &out.Generation)
	return out, err
}

func (s *Service) sharingEnabled(settings conversationShareSettings) bool {
	_, allowed := s.sharing.origins[settings.BaseURL]
	return settings.Enabled && settings.CanEnable && allowed
}

func (s *Service) getConversationShareSettings(r *request) error {
	settings, err := s.shareSettings(r.Context(), s.db, "")
	if err != nil {
		return err
	}
	return r.json(http.StatusOK, settings)
}

func (s *Service) updateConversationShareSettings(r *request) error {
	body, err := r.body(4096, true, shareInvalid, conversationTooLarge)
	if err != nil {
		return err
	}
	enabled, enabledOK := body["enabled"].(bool)
	raw, urlOK := body["baseUrl"].(string)
	revision := integer(body["revision"], 1<<53-1)
	baseURL := normalizeShareOrigin(raw)
	_, allowed := s.sharing.origins[baseURL]
	if !enabledOK || !urlOK || revision == 0 || (strings.TrimSpace(raw) != "" && !allowed) || (enabled && !allowed) {
		return problem(400, "INVALID_SHARE_ORIGIN", "请输入部署允许的 Base URL。")
	}
	if enabled && len(s.sharing.key) != 32 {
		return problem(409, "SHARE_NOT_CONFIGURED", "部署需要先配置会话分享密钥。")
	}
	ctx := r.Context()
	settings, err := asOwner(r, s.db, func(tx pgx.Tx) (conversationShareSettings, error) {
		current, err := s.shareSettings(ctx, tx, " FOR UPDATE")
		if err != nil {
			return current, err
		}
		if revision != current.Revision {
			return current, problem(409, "REVISION_CONFLICT", "分享设置已更新，请重新载入。")
		}
		if enabled == current.Enabled && baseURL == current.BaseURL {
			return current, nil
		}
		generation := current.Generation
		if (current.Enabled && !enabled) || current.BaseURL != baseURL {
			generation++
		}
		_, err = tx.Exec(ctx, `UPDATE conversation_share_settings
			SET enabled=$1,base_url=$2,revision=revision+1,generation=$3 WHERE singleton`, enabled, baseURL, generation)
		if err != nil {
			return current, err
		}
		err = audit(ctx, tx, r.account.ID, r.id, "conversation.share.settings", "conversation-sharing", "success",
			object{"enabled": enabled, "baseUrl": baseURL, "generation": generation}, nil)
		return conversationShareSettings{enabled, baseURL, revision + 1, generation, current.CanEnable}, err
	})
	if err != nil {
		return err
	}
	return r.json(http.StatusOK, settings)
}
