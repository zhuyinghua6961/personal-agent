package backend

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/redis/go-redis/v9"

	"personal-agent/backend-go/internal/timeouts"
)

const (
	defaultMobileAccessTTL  = time.Hour
	defaultMobileRefreshTTL = 30 * 24 * time.Hour
)

var mobileTokenReused = problem(401, "TOKEN_REUSED", "登录状态异常，请重新登录")

type mobileSessionFamily struct {
	Account    string `json:"account"`
	Epoch      int64  `json:"epoch"`
	Generation int64  `json:"generation"`
	AccessKey  string `json:"accessKey"`
	RefreshKey string `json:"refreshKey"`
}

type mobileTokenRecord struct {
	Account    string `json:"account"`
	Epoch      int64  `json:"epoch"`
	Family     string `json:"family"`
	Generation int64  `json:"generation"`
	Deadline   int64  `json:"deadline"`
}

type mobileTokens struct {
	AccessToken      string
	AccessExpiresAt  time.Time
	RefreshToken     string
	RefreshExpiresAt time.Time
}

var commitMobileRefresh = redis.NewScript(`
	local raw = redis.call('GET', KEYS[1])
	if not raw then return 0 end
	local fam = cjson.decode(raw)
	local expected = tonumber(ARGV[1])
	if fam.generation ~= expected then
		if fam.accessKey and fam.accessKey ~= '' then redis.call('DEL', fam.accessKey) end
		if fam.refreshKey and fam.refreshKey ~= '' then redis.call('DEL', fam.refreshKey) end
		redis.call('DEL', KEYS[1], KEYS[4])
		return -1
	end
	if fam.accessKey and fam.accessKey ~= '' then redis.call('DEL', fam.accessKey) end
	redis.call('SET', KEYS[1], ARGV[2], 'PX', tonumber(ARGV[6]))
	redis.call('SET', KEYS[2], ARGV[3], 'PX', tonumber(ARGV[5]))
	redis.call('SET', KEYS[3], ARGV[4], 'PX', tonumber(ARGV[6]))
	return 1
`)

var revokeMobileFamilyScript = redis.NewScript(`
	local raw = redis.call('GET', KEYS[1])
	if raw then
		local fam = cjson.decode(raw)
		if fam.accessKey and fam.accessKey ~= '' then redis.call('DEL', fam.accessKey) end
		if fam.refreshKey and fam.refreshKey ~= '' then redis.call('DEL', fam.refreshKey) end
	end
	for i = 1, #KEYS do
		if KEYS[i] ~= '' then redis.call('DEL', KEYS[i]) end
	end
	return 1
`)

func (a *authenticator) mobileAccessTTL() time.Duration {
	if a.mobileAccessLifetime > 0 {
		return a.mobileAccessLifetime
	}
	return defaultMobileAccessTTL
}

func (a *authenticator) mobileRefreshTTL() time.Duration {
	if a.mobileRefreshLifetime > 0 {
		return a.mobileRefreshLifetime
	}
	return defaultMobileRefreshTTL
}

func mobilePublicSessionRoute(path, method string) bool {
	return method == http.MethodPost && oneOf(path,
		"/v1/mobile/session/challenge",
		"/v1/mobile/session/login",
		"/v1/mobile/session/refresh",
		"/v1/mobile/session/logout",
	)
}

func extractBearerToken(req *http.Request) (string, bool) {
	values := req.Header.Values("Authorization")
	if len(values) != 1 {
		return "", false
	}
	token, ok := strings.CutPrefix(values[0], "Bearer ")
	if !ok || token == "" {
		return "", false
	}
	return token, true
}

func (a *authenticator) isMobileBearerRequest(req *http.Request, path string) bool {
	if path == "/v1/admin" || strings.HasPrefix(path, "/v1/admin/") {
		return false
	}
	if oneOf(path, "/v1/session/challenge", "/v1/session/login", "/v1/session/logout", "/v1/session/activity") {
		return false
	}
	if _, err := req.Cookie(sessionCookie); !errors.Is(err, http.ErrNoCookie) {
		return false
	}
	_, ok := extractBearerToken(req)
	return ok
}

func (a *authenticator) mobileRoutes(handle func(string, string, endpoint)) {
	handle("POST", "/v1/mobile/session/challenge", a.challenge)
	handle("POST", "/v1/mobile/session/login", a.mobileLogin)
	handle("POST", "/v1/mobile/session/refresh", a.mobileRefresh)
	handle("POST", "/v1/mobile/session/logout", a.mobileLogout)
}

func (a *authenticator) createMobileSession(ctx context.Context, session deviceSession) (mobileTokens, error) {
	familyID, err := randomToken()
	if err != nil {
		return mobileTokens{}, err
	}
	accessToken, err := randomToken()
	if err != nil {
		return mobileTokens{}, err
	}
	refreshToken, err := randomToken()
	if err != nil {
		return mobileTokens{}, err
	}
	now := time.Now().UTC()
	accessTTL := a.mobileAccessTTL()
	refreshTTL := a.mobileRefreshTTL()
	accessExp := now.Add(accessTTL)
	refreshExp := now.Add(refreshTTL)

	familyKey := redisKey("mobile-family", familyID)
	accessKey := redisKey("mobile-access", accessToken)
	refreshKey := redisKey("mobile-refresh", refreshToken)

	familyRaw, err := json.Marshal(mobileSessionFamily{
		Account:    session.Account,
		Epoch:      session.Epoch,
		Generation: 1,
		AccessKey:  accessKey,
		RefreshKey: refreshKey,
	})
	if err != nil {
		return mobileTokens{}, err
	}
	accessRaw, err := json.Marshal(mobileTokenRecord{
		Account:    session.Account,
		Epoch:      session.Epoch,
		Family:     familyID,
		Generation: 1,
		Deadline:   accessExp.UnixMilli(),
	})
	if err != nil {
		return mobileTokens{}, err
	}
	refreshRaw, err := json.Marshal(mobileTokenRecord{
		Account:    session.Account,
		Epoch:      session.Epoch,
		Family:     familyID,
		Generation: 1,
		Deadline:   refreshExp.UnixMilli(),
	})
	if err != nil {
		return mobileTokens{}, err
	}

	pipeline := a.redis.TxPipeline()
	pipeline.Set(ctx, familyKey, familyRaw, refreshTTL)
	pipeline.Set(ctx, accessKey, accessRaw, accessTTL)
	pipeline.Set(ctx, refreshKey, refreshRaw, refreshTTL)
	if _, err := pipeline.Exec(ctx); err != nil {
		return mobileTokens{}, authUnavailable
	}
	return mobileTokens{
		AccessToken:      accessToken,
		AccessExpiresAt:  accessExp,
		RefreshToken:     refreshToken,
		RefreshExpiresAt: refreshExp,
	}, nil
}

func (a *authenticator) revokeMobileFamily(ctx context.Context, familyKey string, extraKeys ...string) error {
	keys := make([]string, 0, 1+len(extraKeys))
	keys = append(keys, familyKey)
	keys = append(keys, extraKeys...)
	if err := revokeMobileFamilyScript.Run(ctx, a.redis, keys).Err(); err != nil {
		return authUnavailable
	}
	return nil
}

func (a *authenticator) authenticateMobile(req *http.Request) (account, error) {
	token, ok := extractBearerToken(req)
	if !ok || !validToken(token) {
		return account{}, unauthenticated
	}
	ctx := req.Context()
	accessKey := redisKey("mobile-access", token)
	raw, err := a.redis.Get(ctx, accessKey).Bytes()
	if errors.Is(err, redis.Nil) {
		return account{}, unauthenticated
	}
	if err != nil {
		return account{}, authUnavailable
	}
	var rec mobileTokenRecord
	if json.Unmarshal(raw, &rec) != nil || rec.Deadline <= time.Now().UnixMilli() || !validToken(rec.Family) {
		return account{}, unauthenticated
	}
	familyKey := redisKey("mobile-family", rec.Family)
	familyRaw, err := a.redis.Get(ctx, familyKey).Bytes()
	if errors.Is(err, redis.Nil) {
		return account{}, unauthenticated
	}
	if err != nil {
		return account{}, authUnavailable
	}
	var fam mobileSessionFamily
	if json.Unmarshal(familyRaw, &fam) != nil || fam.Account != rec.Account || fam.Epoch != rec.Epoch || fam.Generation != rec.Generation {
		return account{}, unauthenticated
	}
	current, err := a.loadAccount(ctx, deviceSession{Account: rec.Account, Epoch: rec.Epoch})
	if err != nil {
		return account{}, err
	}
	if oneOf(current.Role, "owner", "operator") {
		return account{}, unauthenticated
	}
	return current, nil
}

func (a *authenticator) mobileLogin(r *request) error {
	body, err := selfBody(r, "username", "password", "code", "challengeId")
	if err != nil {
		return err
	}
	current, role, err := a.verifyLogin(r, body)
	if err != nil {
		return err
	}
	dest := loginDestination("", role)
	if strings.HasPrefix(dest, "/admin/") {
		return r.json(http.StatusOK, object{"path": dest})
	}
	tokens, err := a.createMobileSession(r.Context(), current)
	if err != nil {
		return err
	}
	return r.json(http.StatusOK, object{
		"accessToken":      tokens.AccessToken,
		"accessExpiresAt":  isoTime(tokens.AccessExpiresAt),
		"refreshToken":     tokens.RefreshToken,
		"refreshExpiresAt": isoTime(tokens.RefreshExpiresAt),
		"path":             dest,
	})
}

func (a *authenticator) mobileRefresh(r *request) error {
	ip := clientIP(r, a.proxy)
	if err := a.limit(r, "mobile-refresh-ip", ip, 60, 60); err != nil {
		return err
	}
	body, err := selfBody(r, "refreshToken")
	if err != nil {
		return err
	}
	rawRefresh := textValue(body["refreshToken"])
	if !validToken(rawRefresh) {
		return unauthenticated
	}
	ctx := r.Context()
	refreshKey := redisKey("mobile-refresh", rawRefresh)
	raw, err := a.redis.Get(ctx, refreshKey).Bytes()
	if errors.Is(err, redis.Nil) {
		return unauthenticated
	}
	if err != nil {
		return authUnavailable
	}
	var rec mobileTokenRecord
	if json.Unmarshal(raw, &rec) != nil || !validToken(rec.Family) {
		return unauthenticated
	}
	familyKey := redisKey("mobile-family", rec.Family)
	familyRaw, err := a.redis.Get(ctx, familyKey).Bytes()
	if errors.Is(err, redis.Nil) {
		_ = a.redis.Del(ctx, refreshKey).Err()
		return unauthenticated
	}
	if err != nil {
		return authUnavailable
	}
	var fam mobileSessionFamily
	if json.Unmarshal(familyRaw, &fam) != nil {
		_ = a.revokeMobileFamily(ctx, familyKey, refreshKey)
		return unauthenticated
	}
	if fam.Account != rec.Account || fam.Epoch != rec.Epoch || fam.Generation != rec.Generation {
		if err := a.revokeMobileFamily(ctx, familyKey, refreshKey); err != nil {
			return err
		}
		return mobileTokenReused
	}
	if rec.Deadline <= time.Now().UnixMilli() {
		_ = a.revokeMobileFamily(ctx, familyKey, refreshKey)
		return unauthenticated
	}
	current, err := a.loadAccount(ctx, deviceSession{Account: rec.Account, Epoch: rec.Epoch})
	if err != nil {
		var apiErr *apiError
		if errors.As(err, &apiErr) && (apiErr.Status == http.StatusUnauthorized || apiErr.Status == http.StatusForbidden) {
			_ = a.revokeMobileFamily(ctx, familyKey, refreshKey)
		}
		return err
	}
	if oneOf(current.Role, "owner", "operator") {
		_ = a.revokeMobileFamily(ctx, familyKey, refreshKey)
		return unauthenticated
	}

	newAccessToken, err := randomToken()
	if err != nil {
		return err
	}
	newRefreshToken, err := randomToken()
	if err != nil {
		return err
	}
	now := time.Now().UTC()
	accessTTL := a.mobileAccessTTL()
	refreshTTL := a.mobileRefreshTTL()
	accessExp := now.Add(accessTTL)
	refreshExp := now.Add(refreshTTL)
	nextGen := rec.Generation + 1

	newAccessKey := redisKey("mobile-access", newAccessToken)
	newRefreshKey := redisKey("mobile-refresh", newRefreshToken)

	newFamilyRaw, err := json.Marshal(mobileSessionFamily{
		Account:    rec.Account,
		Epoch:      rec.Epoch,
		Generation: nextGen,
		AccessKey:  newAccessKey,
		RefreshKey: newRefreshKey,
	})
	if err != nil {
		return err
	}
	newAccessRaw, err := json.Marshal(mobileTokenRecord{
		Account:    rec.Account,
		Epoch:      rec.Epoch,
		Family:     rec.Family,
		Generation: nextGen,
		Deadline:   accessExp.UnixMilli(),
	})
	if err != nil {
		return err
	}
	newRefreshRaw, err := json.Marshal(mobileTokenRecord{
		Account:    rec.Account,
		Epoch:      rec.Epoch,
		Family:     rec.Family,
		Generation: nextGen,
		Deadline:   refreshExp.UnixMilli(),
	})
	if err != nil {
		return err
	}

	committed, err := commitMobileRefresh.Run(ctx, a.redis,
		[]string{familyKey, newAccessKey, newRefreshKey, refreshKey},
		rec.Generation, string(newFamilyRaw), string(newAccessRaw), string(newRefreshRaw),
		accessTTL.Milliseconds(), refreshTTL.Milliseconds(),
	).Int()
	if err != nil {
		return authUnavailable
	}
	if committed == -1 {
		return mobileTokenReused
	}
	if committed != 1 {
		return unauthenticated
	}
	return r.json(http.StatusOK, object{
		"accessToken":      newAccessToken,
		"accessExpiresAt":  isoTime(accessExp),
		"refreshToken":     newRefreshToken,
		"refreshExpiresAt": isoTime(refreshExp),
	})
}

func (a *authenticator) revokeTokenRecord(ctx context.Context, scope, token string) error {
	if !validToken(token) {
		return nil
	}
	key := redisKey(scope, token)
	raw, err := a.redis.Get(ctx, key).Bytes()
	if errors.Is(err, redis.Nil) {
		return nil
	}
	if err != nil {
		return authUnavailable
	}
	var rec mobileTokenRecord
	if json.Unmarshal(raw, &rec) == nil && validToken(rec.Family) {
		return a.revokeMobileFamily(ctx, redisKey("mobile-family", rec.Family), key)
	}
	if err := a.redis.Del(ctx, key).Err(); err != nil {
		return authUnavailable
	}
	return nil
}

func (a *authenticator) mobileLogout(r *request) error {
	var rawRefresh string
	if r.Request.Body != nil {
		controller := http.NewResponseController(r.ResponseWriter)
		deadline := time.Now().Add(timeouts.Current().FileIO)
		if parent, ok := r.Context().Deadline(); ok && parent.Before(deadline) {
			deadline = parent
		}
		_ = controller.SetReadDeadline(deadline)
		defer controller.SetReadDeadline(time.Time{})
		raw, err := io.ReadAll(io.LimitReader(r.Request.Body, 8193))
		if err != nil {
			return invalid("请检查表单内容")
		}
		if len(raw) > 8192 {
			return llmTooLarge
		}
		if len(strings.TrimSpace(string(raw))) > 0 {
			if mediaType(r.Request.Header.Get("Content-Type")) != "application/json" {
				return invalid("请检查表单内容")
			}
			var body object
			if json.Unmarshal(raw, &body) != nil || body == nil || !allowedFields(body, "refreshToken") {
				return invalid("请检查表单内容")
			}
			rawRefresh = textValue(body["refreshToken"])
		}
	}
	ctx := r.Context()
	if bearer, ok := extractBearerToken(r.Request); ok {
		if err := a.revokeTokenRecord(ctx, "mobile-access", bearer); err != nil {
			return err
		}
	}
	if rawRefresh != "" {
		if err := a.revokeTokenRecord(ctx, "mobile-refresh", rawRefresh); err != nil {
			return err
		}
	}
	r.WriteHeader(http.StatusNoContent)
	return nil
}
