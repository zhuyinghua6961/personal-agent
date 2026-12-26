package prompts

import (
	"context"
	"crypto/sha256"
	"embed"
	"encoding/json"
	"fmt"
	"io/fs"
	"regexp"
	"strings"
	"unicode/utf8"

	"github.com/redis/go-redis/v9"
)

//go:embed *.txt
var defaults embed.FS

const activeKey = "personal-agent:{prompts}:active"
const historyKey = "personal-agent:{prompts}:history"
const versionPrefix = "personal-agent:{prompts}:version:"

var versionID = regexp.MustCompile(`^[0-9a-f]{64}$`)

type Store struct{ Redis *redis.Client }

func readBundle(dir fs.FS) (string, string, error) {
	entries, err := fs.ReadDir(dir, ".")
	if err != nil {
		return "", "", err
	}
	bundle := make(map[string]string)
	size := 0
	for _, entry := range entries {
		name := entry.Name()
		if !strings.HasSuffix(name, ".txt") {
			continue
		}
		if !entry.Type().IsRegular() {
			return "", "", fmt.Errorf("%s must be a regular file", name)
		}
		info, err := entry.Info()
		if err != nil {
			return "", "", err
		}
		if info.Size() > 32<<10 {
			return "", "", fmt.Errorf("%s exceeds 32 KiB", name)
		}
		data, err := fs.ReadFile(dir, name)
		if err != nil {
			return "", "", err
		}
		size += len(data)
		if len(data) > 32<<10 || size > 128<<10 || !utf8.Valid(data) ||
			strings.ContainsRune(string(data), 0) || strings.HasPrefix(string(data), "\uFEFF") || strings.TrimSpace(string(data)) == "" {
			return "", "", fmt.Errorf("invalid UTF-8 prompt or size limit exceeded in %s", name)
		}
		bundle[name] = string(data)
	}
	for _, name := range []string{"system.txt", "context-summary.txt"} {
		if bundle[name] == "" {
			return "", "", fmt.Errorf("missing %s", name)
		}
	}
	// Older releases may omit the entire group. A release that includes it must
	// supply every option so changing an account setting cannot break a turn.
	preferenceFiles := []string{"profile-preferences.txt", "profile-style-concise.txt",
		"profile-style-professional.txt", "profile-style-detailed.txt", "profile-style-casual.txt",
		"profile-language-zh-CN.txt", "profile-language-en.txt"}
	for _, name := range preferenceFiles {
		if bundle[name] == "" {
			continue
		}
		for _, required := range preferenceFiles {
			if bundle[required] == "" {
				return "", "", fmt.Errorf("missing %s", required)
			}
		}
		if strings.Count(bundle["profile-preferences.txt"], "{{preferences}}") != 1 {
			return "", "", fmt.Errorf("profile-preferences.txt must contain exactly one {{preferences}} placeholder")
		}
		break
	}
	data, err := json.Marshal(bundle)
	return fmt.Sprintf("%x", sha256.Sum256(data)), string(data), err
}

// Store content before moving the pointer. Bootstrap never takes precedence over a release.
var activate = redis.NewScript(`
local old = redis.call('GET', KEYS[1])
local current = redis.call('GET', KEYS[2])
if ARGV[2] ~= '' then
  if current and current ~= ARGV[2] then return redis.error_reply('prompt version content differs') end
elseif not current then
  return redis.error_reply('unknown prompt version')
end
if ARGV[3] == 'bootstrap' and old then
  if not current then redis.call('SET', KEYS[2], ARGV[2]) end
  return 0
end
if old == ARGV[1] and current then return 0 end
if not current then redis.call('SET', KEYS[2], ARGV[2]) end
local now = redis.call('TIME')
redis.call('LPUSH', KEYS[3], cjson.encode({version=ARGV[1], previous=old or '', action=ARGV[3], unixSeconds=tonumber(now[1])}))
redis.call('SET', KEYS[1], ARGV[1])
return 1
`)

func (s Store) activate(ctx context.Context, version, data, action string) (bool, error) {
	result, err := activate.Run(ctx, s.Redis, []string{activeKey, versionPrefix + version, historyKey}, version, data, action).Int()
	return result == 1, err
}

func (s Store) Bootstrap(ctx context.Context) error {
	version, data, err := readBundle(defaults)
	if err != nil {
		return err
	}
	_, err = s.activate(ctx, version, data, "bootstrap")
	return err
}

func DefaultVersion() (string, error) {
	version, _, err := readBundle(defaults)
	return version, err
}

func (s Store) Current(ctx context.Context) (string, error) {
	return s.Redis.Get(ctx, activeKey).Result()
}

func (s Store) Publish(ctx context.Context, dir fs.FS) (string, bool, error) {
	version, data, err := readBundle(dir)
	if err != nil {
		return "", false, err
	}
	changed, err := s.activate(ctx, version, data, "publish")
	return version, changed, err
}

func (s Store) Rollback(ctx context.Context, version string) (bool, error) {
	if !versionID.MatchString(version) {
		return false, fmt.Errorf("invalid prompt version")
	}
	return s.activate(ctx, version, "", "rollback")
}

func (s Store) History(ctx context.Context) ([]json.RawMessage, error) {
	entries, err := s.Redis.LRange(ctx, historyKey, 0, 99).Result()
	history := make([]json.RawMessage, 0, len(entries))
	for _, entry := range entries {
		history = append(history, json.RawMessage(entry))
	}
	return history, err
}

// The shipped Intent prompt describes the same built-in tools used by the
// execution loop. Reuse its argument and source rules in both entry points.
func BuiltinToolInstructions(includeTables bool) string {
	data, _ := defaults.ReadFile("intent.txt")
	_, tools, ok := strings.Cut(string(data), "Return up to six tools, each ")
	if !ok {
		return ""
	}
	rules, _, _ := strings.Cut(tools, "\n\nReturn up to six vision requests")
	_, rules, _ = strings.Cut(rules, "Use only these tools and argument names:")
	if !includeTables {
		rules, _, _ = strings.Cut(rules, "\n- table_read:")
	}
	return strings.TrimSpace(rules)
}
