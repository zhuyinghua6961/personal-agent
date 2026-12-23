package backend

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"

	"personal-agent/backend-go/internal/timeouts"
)

type object = map[string]any

type apiError struct {
	Status  int    `json:"-"`
	Code    string `json:"code"`
	Message string `json:"message"`
}

func (e *apiError) Error() string { return e.Code }

func problem(status int, code, message string) *apiError {
	return &apiError{status, code, message}
}

func invalid(message string) *apiError { return problem(400, "INVALID_REQUEST", message) }

var (
	unauthenticated = problem(401, "UNAUTHENTICATED", "登录已过期，请重新登录")
	forbidden       = problem(403, "FORBIDDEN", "This account lacks the required role")
	notFound        = problem(404, "NOT_FOUND", "Route not found")
	internalError   = problem(500, "INTERNAL_ERROR", "Internal server error")
	uuidPattern     = regexp.MustCompile(`(?i)^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$`)
	digits          = regexp.MustCompile(`^[0-9]+$`)
	positiveDigits  = regexp.MustCompile(`^[1-9][0-9]*$`)
	base64url       = regexp.MustCompile(`^[A-Za-z0-9_-]+$`)
	modelIDPattern  = regexp.MustCompile(`^[A-Za-z0-9._-]{1,128}/[A-Za-z0-9._-]{1,128}$`)
)

type request struct {
	http.ResponseWriter
	*http.Request
	id         string
	account    account
	sessionKey string
	head       bool
	rawBody    []byte
}

func (r *request) json(status int, value any) error {
	r.ResponseWriter.Header().Set("Content-Type", "application/json")
	r.WriteHeader(status)
	_ = json.NewEncoder(r.ResponseWriter).Encode(value)
	return nil
}

func (r *request) fail(err error) {
	var issue *apiError
	if !errors.As(err, &issue) {
		log.Printf("request %s failed (%T)", r.id, err)
		issue = internalError
	}
	payload := object{"code": issue.Code, "message": issue.Message, "requestId": r.id}
	var priceChanged *billingPriceChanged
	if errors.As(err, &priceChanged) {
		payload["quote"] = priceChanged.quote
	}
	_ = r.json(issue.Status, object{"error": payload})
}

func (r *request) param(name string) string {
	value := chi.URLParam(r.Request, name)
	if r.URL.RawPath != "" {
		if decoded, err := url.PathUnescape(value); err == nil {
			return decoded
		}
	}
	return value
}

func (r *request) query(name string) *string {
	if values := r.URL.Query()[name]; len(values) > 0 {
		return &values[0]
	}
	return nil
}

func (r *request) body(limit int64, requireJSON bool, invalidBody, tooLarge *apiError) (object, error) {
	controller := http.NewResponseController(r.ResponseWriter)
	deadline := time.Now().Add(timeouts.Current().FileIO)
	if parent, ok := r.Context().Deadline(); ok && parent.Before(deadline) {
		deadline = parent
	}
	_ = controller.SetReadDeadline(deadline)
	defer controller.SetReadDeadline(time.Time{})
	reader := io.Reader(r.Body)
	if limit > 0 {
		if r.ContentLength > limit {
			return nil, tooLarge
		}
		reader = io.LimitReader(reader, limit+1)
	}
	raw, err := io.ReadAll(reader)
	if limit > 0 && int64(len(raw)) > limit {
		return nil, tooLarge
	}
	if err != nil || (requireJSON && mediaType(r.Request.Header.Get("Content-Type")) != "application/json") {
		return nil, invalidBody
	}
	var body object
	if json.Unmarshal(raw, &body) != nil || body == nil {
		return nil, invalidBody
	}
	r.rawBody = raw
	return body, nil
}

func wellFormedField(raw []byte, field string) bool {
	var fields map[string]json.RawMessage
	if json.Unmarshal(raw, &fields) != nil {
		return false
	}
	value := fields[field]
	if len(value) < 2 || value[0] != '"' || !utf8.Valid(value) {
		return false
	}
	for i := 1; i < len(value)-1; i++ {
		if value[i] != '\\' {
			continue
		}
		i++
		if value[i] != 'u' {
			continue
		}
		unit, _ := strconv.ParseUint(string(value[i+1:i+5]), 16, 16)
		i += 4
		switch {
		case unit >= 0xdc00 && unit <= 0xdfff:
			return false
		case unit >= 0xd800 && unit <= 0xdbff:
			if i+6 >= len(value) || string(value[i+1:i+3]) != "\\u" {
				return false
			}
			next, _ := strconv.ParseUint(string(value[i+3:i+7]), 16, 16)
			if next < 0xdc00 || next > 0xdfff {
				return false
			}
			i += 6
		}
	}
	return true
}

func mediaType(value string) string {
	part, _, _ := strings.Cut(value, ";")
	return strings.ToLower(strings.TrimSpace(part))
}

func textValue(value any) string {
	s, _ := value.(string)
	return s
}

func textLength(s string) int {
	// The TypeScript validators count UTF-16 code units.
	n := 0
	for _, c := range s {
		n++
		if c > 0xffff {
			n++
		}
	}
	return n
}

func trim(s string) string {
	return strings.Trim(s, jsWhitespace)
}

const jsWhitespace = " \t\n\v\f\r\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"

func validText(value any, max int) bool {
	s := textValue(value)
	return trim(s) != "" && !strings.ContainsRune(s, 0) && textLength(s) <= max
}

func integer(value any, max int64) int64 {
	n, ok := value.(float64)
	if !ok || n < 1 || n > float64(max) || n != float64(int64(n)) {
		return 0
	}
	return int64(n)
}

func allowedFields(body object, allowed ...string) bool {
	for key := range body {
		if !oneOf(key, allowed...) {
			return false
		}
	}
	return true
}

func oneOf(s string, values ...string) bool {
	for _, value := range values {
		if s == value {
			return true
		}
	}
	return false
}

const iso = "2006-01-02T15:04:05.000Z"

func isoTime(t time.Time) string { return t.UTC().Format(iso) }

func nullableTime(t *time.Time) *string {
	if t == nil {
		return nil
	}
	s := isoTime(*t)
	return &s
}

func encodeCursor(value any) string {
	raw, _ := marshalJSON(value)
	return base64.RawURLEncoding.EncodeToString(raw)
}

func decodeCursor(value string, max int, target any) bool {
	if len(value) > max || !base64url.MatchString(value) {
		return false
	}
	raw, err := base64.RawURLEncoding.DecodeString(value)
	return err == nil && json.Unmarshal(raw, target) == nil
}

func positiveID(value string) (int64, bool) {
	id, err := strconv.ParseInt(value, 10, 64)
	return id, err == nil && positiveDigits.MatchString(value)
}

func pageLimit(value *string, fallback, maxDigits int, allowLeadingZero bool) (int, bool) {
	if value == nil {
		return fallback, true
	}
	pattern := positiveDigits
	if allowLeadingZero {
		pattern = digits
	}
	n, err := strconv.Atoi(strings.TrimLeft(*value, "0"))
	return n, err == nil && n <= 100 && pattern.MatchString(*value) && (maxDigits == 0 || len(*value) <= maxDigits)
}

func page[T any](items []T, limit int, cursor func(T) string) object {
	var next any
	if len(items) > limit {
		items = items[:limit]
		next = cursor(items[limit-1])
	}
	return object{"items": items, "nextCursor": next}
}

func (r *request) startSSE() *http.ResponseController {
	headers := r.ResponseWriter.Header()
	headers.Set("Content-Type", "text/event-stream; charset=utf-8")
	headers.Set("Cache-Control", "no-cache, no-store, no-transform")
	headers.Set("X-Accel-Buffering", "no")
	r.WriteHeader(200)
	return http.NewResponseController(r.ResponseWriter)
}

func (r *request) writeSSE(controller *http.ResponseController, lines string) error {
	_ = controller.SetWriteDeadline(time.Now().Add(timeouts.Current().WriteIdle()))
	defer controller.SetWriteDeadline(time.Time{})
	if _, err := fmt.Fprint(r.ResponseWriter, lines); err != nil {
		return err
	}
	return controller.Flush()
}

type endpoint func(*request) error

func (s *Service) Handler() http.Handler {
	router := chi.NewRouter()
	handle := func(method, path string, handler endpoint) {
		router.MethodFunc(method, path, func(w http.ResponseWriter, req *http.Request) {
			r := req.Context().Value(requestKey{}).(*request)
			r.Request = req
			if err := handler(r); err != nil {
				if errors.Is(err, http.ErrAbortHandler) {
					panic(http.ErrAbortHandler)
				}
				r.fail(err)
			}
		})
	}
	missing := func(w http.ResponseWriter, req *http.Request) {
		req.Context().Value(requestKey{}).(*request).fail(notFound)
	}
	router.NotFound(missing)
	router.MethodNotAllowed(missing)
	handle("GET", "/healthz", func(r *request) error { return r.json(200, object{"status": "ok"}) })
	handle("GET", "/v1/me", func(r *request) error { return r.json(200, object{"id": r.account.ID}) })
	s.auth.loginRoutes(handle)
	s.auth.mobileRoutes(handle)
	s.accountRoutes(handle)
	s.featureSettingsRoutes(handle)
	s.billingRoutes(handle)
	s.meteringRoutes(handle)
	if s.self != nil {
		s.self.routes(handle)
	}
	s.announcementRoutes(handle)
	s.appReleaseRoutes(handle)
	s.requirementRoutes(handle)
	s.modelRoutes(handle)
	s.llmRoutes(handle)
	s.conversationRoutes(handle)
	s.conversationShareRoutes(handle)
	s.scheduledTaskRoutes(handle)
	s.storageRoutes(handle)
	s.qqRoutes(handle)
	s.mcpRoutes(handle)
	s.mailboxRoutes(handle)
	s.emailDraftRoutes(handle)
	handle("POST", "/v1/speech/transcriptions", s.transcribeSpeech)
	return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		r := &request{ResponseWriter: w, Request: req, id: uuid.NewString()}
		w.Header().Set("X-Request-Id", r.id)
		path := req.URL.EscapedPath()
		if path == "/v1" || strings.HasPrefix(path, "/v1/") {
			w.Header().Set("Cache-Control", "no-store")
			if publicConversationShareRoute(req.Method, path) && req.URL.RawPath == "" {
				w.Header().Set("Referrer-Policy", "no-referrer")
				w.Header().Set("X-Robots-Tag", "noindex, nofollow")
				w.Header().Set("X-Content-Type-Options", "nosniff")
				router.ServeHTTP(w, withRequest(req, r))
				return
			}
			if mobilePublicSessionRoute(path, req.Method) || (s.self != nil && mobilePublicAccountRoute(path, req.Method)) {
				if err := s.auth.checkTargetOrigin(req); err != nil {
					r.fail(err)
					return
				}
			} else if s.auth.isMobileBearerRequest(req, path) {
				if err := s.auth.checkTargetOrigin(req); err != nil {
					r.fail(err)
					return
				}
				account, err := s.auth.authenticateMobile(req)
				if err != nil {
					r.fail(err)
					return
				}
				r.account = account
			} else {
				if err := s.auth.checkOrigin(req); err != nil {
					r.fail(err)
					return
				}
				public := req.Method == http.MethodPost && oneOf(path,
					"/v1/session/challenge", "/v1/session/login", "/v1/session/logout")
				public = public || oneOf(req.Method, http.MethodGet, http.MethodHead) && path == "/v1/account/capabilities"
				if !public && !publicAccountRoute(path, req.Method) {
					admin := path == "/v1/admin" || strings.HasPrefix(path, "/v1/admin/")
					account, key, err := s.auth.authenticate(req, admin)
					if err != nil {
						r.fail(err)
						return
					}
					r.account, r.sessionKey = account, key
				}
			}
		}
		// Hono routes HEAD through GET.
		if req.Method == http.MethodHead {
			w = headWriter{w}
			r.ResponseWriter = w
			r.head = true
			req.Method = http.MethodGet
		}
		router.ServeHTTP(w, withRequest(req, r))
	})
}

type headWriter struct{ http.ResponseWriter }

func (w headWriter) Write(p []byte) (int, error) { return len(p), nil }
func (w headWriter) Unwrap() http.ResponseWriter { return w.ResponseWriter }
