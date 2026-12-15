package backend

import (
	"bytes"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/draw"
	"image/png"
	"math/big"
	randv2 "math/rand/v2"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/redis/go-redis/v9"
)

var (
	loginCodeInvalid = problem(400, "INVALID_LOGIN_CODE", "登录数字验证码错误或已过期")
	loginDenied      = problem(401, "INVALID_LOGIN", "用户名或密码错误，或账号不可用")
	loginLimited     = problem(429, "LOGIN_RATE_LIMITED", "登录操作过于频繁，请稍后重试")
)

var loginRate = redis.NewScript(`
	local n = redis.call('INCR', KEYS[1])
	if n == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
	return n
`)

func (a *authenticator) limit(r *request, scope, id string, seconds, max int) error {
	used, err := loginRate.Run(r.Context(), a.redis, []string{redisKey(scope, id)}, seconds).Int()
	if err != nil {
		return authUnavailable
	}
	if used > max {
		return loginLimited
	}
	return nil
}

func (a *authenticator) loginRoutes(handle func(string, string, endpoint)) {
	handle("POST", "/v1/session/challenge", a.challenge)
	handle("POST", "/v1/session/login", a.login)
	handle("GET", "/v1/session/destination", func(r *request) error {
		return r.json(200, object{"path": loginDestination(r.URL.Query().Get("adminPath"), r.account.Role)})
	})
	handle("POST", "/v1/session/logout", a.logout)
	handle("POST", "/v1/session/activity", a.activity)
}

func (a *authenticator) challenge(r *request) error {
	ip := clientIP(r, a.proxy)
	if err := a.limit(r, "challenge-ip", ip, 60, 30); err != nil {
		return err
	}
	body, err := selfBody(r, "previousId")
	if err != nil {
		return err
	}
	id, err := randomToken()
	if err != nil {
		return err
	}
	n, err := rand.Int(rand.Reader, big.NewInt(1_000_000))
	if err != nil {
		return err
	}
	code := fmt.Sprintf("%06d", n.Int64())
	pipeline := a.redis.TxPipeline()
	if prior := textValue(body["previousId"]); validToken(prior) {
		pipeline.Del(r.Context(), redisKey("challenge", ip+":"+prior))
	}
	pipeline.HSet(r.Context(), redisKey("challenge", ip+":"+id), "answer", redisKey(id, code), "attempts", 0)
	pipeline.Expire(r.Context(), redisKey("challenge", ip+":"+id), 2*time.Minute)
	if _, err := pipeline.Exec(r.Context()); err != nil {
		return authUnavailable
	}
	var image bytes.Buffer
	if err := png.Encode(&image, loginImage(code)); err != nil {
		return err
	}
	return r.json(200, object{"id": id, "image": "data:image/png;base64," + base64.StdEncoding.EncodeToString(image.Bytes())})
}

var consumeChallenge = redis.NewScript(`
	local answer = redis.call('HGET', KEYS[1], 'answer')
	if not answer then return 0 end
	if answer == ARGV[1] then
		redis.call('DEL', KEYS[1])
		return 1
	end
	if redis.call('HINCRBY', KEYS[1], 'attempts', 1) >= 3 then redis.call('DEL', KEYS[1]) end
	return 0
`)

func (a *authenticator) verifyLogin(r *request, body object) (deviceSession, string, error) {
	ip := clientIP(r, a.proxy)
	if err := a.limit(r, "attempt-ip", ip, 60, 40); err != nil {
		return deviceSession{}, "", err
	}
	id, code := textValue(body["challengeId"]), textValue(body["code"])
	if !validToken(id) {
		return deviceSession{}, "", loginCodeInvalid
	}
	ok, err := consumeChallenge.Run(r.Context(), a.redis, []string{redisKey("challenge", ip+":"+id)}, redisKey(id, code)).Int()
	if err != nil {
		return deviceSession{}, "", authUnavailable
	}
	if ok != 1 {
		return deviceSession{}, "", loginCodeInvalid
	}
	username, password := strings.ToLower(trim(textValue(body["username"]))), textValue(body["password"])
	if !validText(username, 255) || password == "" || len(password) > 1024 || !wellFormedField(r.rawBody, "password") {
		return deviceSession{}, "", loginDenied
	}
	if err := a.limit(r, "password-ip", ip, 300, 25); err != nil {
		return deviceSession{}, "", err
	}
	if err := a.limit(r, "password-name", username, 300, 10); err != nil {
		return deviceSession{}, "", err
	}
	var current deviceSession
	var credential []byte
	var role, status string
	ctx := r.Context()
	err = a.db.QueryRow(ctx, `SELECT id, role, status, session_epoch, password_credential
		FROM accounts WHERE login_name=$1`, username).Scan(&current.Account, &role, &status, &current.Epoch, &credential)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return deviceSession{}, "", err
	}
	p, valid, err := verifyPassword(credential, password)
	if err != nil {
		return deviceSession{}, "", err
	}
	if !valid || status != "active" {
		return deviceSession{}, "", loginDenied
	}
	next := credential
	if p.needsUpgrade() {
		next, err = newPassword(password)
		if err != nil {
			return deviceSession{}, "", err
		}
	}
	tag, err := a.db.Exec(ctx, `UPDATE accounts SET last_login_at=now(), password_credential=$3
		WHERE id=$1 AND session_epoch=$2 AND status='active'`, current.Account, current.Epoch, next)
	if err != nil {
		return deviceSession{}, "", err
	}
	if tag.RowsAffected() != 1 {
		return deviceSession{}, "", loginDenied
	}
	return current, role, nil
}

func (a *authenticator) login(r *request) error {
	body, err := selfBody(r, "username", "password", "code", "challengeId", "adminPath")
	if err != nil {
		return err
	}
	current, role, err := a.verifyLogin(r, body)
	if err != nil {
		return err
	}
	if err := a.createSession(r, current); err != nil {
		return err
	}
	return r.json(200, object{"path": loginDestination(textValue(body["adminPath"]), role)})
}

var digitPixels = [...]string{
	"01110 11011 11011 11011 11011 11011 01110",
	"00100 01100 00100 00100 00100 00100 01110",
	"01110 11011 00011 00110 01100 11000 11111",
	"11110 00011 00011 01110 00011 00011 11110",
	"00110 01110 11010 11010 11111 00010 00010",
	"11111 11000 11000 11110 00011 00011 11110",
	"01110 11000 11000 11110 11011 11011 01110",
	"11111 00011 00010 00110 00100 01100 01100",
	"01110 11011 11011 01110 11011 11011 01110",
	"01110 11011 11011 01111 00011 00011 01110",
}

func loginImage(code string) image.Image {
	surface := image.NewRGBA(image.Rect(0, 0, 164, 46))
	draw.Draw(surface, surface.Bounds(), image.NewUniform(color.RGBA{240, 245, 248, 255}), image.Point{}, draw.Src)
	ink := color.RGBA{31, 45, 66, 255}
	for i, digit := range code {
		x, y := 7+i*26+randv2.IntN(4), 6+randv2.IntN(7)
		slope := randv2.IntN(3) - 1
		for row, line := range strings.Fields(digitPixels[digit-'0']) {
			for col, bit := range line {
				if bit == '1' {
					left, top := x+col*3+row*slope/2, y+row*4
					draw.Draw(surface, image.Rect(left, top, left+3, top+4), image.NewUniform(ink), image.Point{}, draw.Src)
				}
			}
		}
	}
	for i := 0; i < 430; i++ {
		surface.Set(randv2.IntN(164), randv2.IntN(46), color.RGBA{131, 155, 171, 255})
	}
	return surface
}
