package backend

import (
	"context"
	"crypto/ecdsa"
	"crypto/rsa"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/go-jose/go-jose/v4"
	"github.com/golang-jwt/jwt/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

var (
	bearerHeader    = regexp.MustCompile(`(?i)^Bearer[ \t]+([^\s]+)$`)
	bearerToken     = regexp.MustCompile(`^[A-Za-z0-9._~+/-]+=*$`)
	authUnavailable = problem(503, "AUTH_UNAVAILABLE", "Identity verification is temporarily unavailable")
)

type authenticator struct {
	db                                                           *pgxpool.Pool
	issuer, userAudience, adminAudience, adminClient, adminClaim string
	keys                                                         jwks
}

func newAuthenticator(db *pgxpool.Pool) (*authenticator, error) {
	a := &authenticator{db: db}
	for _, setting := range []struct {
		name   string
		target *string
	}{
		{"OIDC_ISSUER", &a.issuer}, {"OIDC_JWKS_URL", &a.keys.url}, {"OIDC_USER_AUDIENCE", &a.userAudience},
		{"OIDC_ADMIN_AUDIENCE", &a.adminAudience}, {"OIDC_ADMIN_CLIENT_ID", &a.adminClient},
	} {
		s, err := required(setting.name)
		if err != nil {
			return nil, err
		}
		*setting.target = s
	}
	issuer, err := trustedURL(a.issuer, "127.0.0.1", "localhost", "::1")
	if err != nil || issuer.RawQuery != "" || issuer.ForceQuery {
		return nil, fmt.Errorf("invalid OIDC_ISSUER")
	}
	if _, err := trustedURL(a.keys.url, "127.0.0.1", "localhost", "::1"); err != nil {
		return nil, fmt.Errorf("invalid OIDC_JWKS_URL")
	}
	a.adminClaim = envDefault("OIDC_ADMIN_CLIENT_CLAIM", "client_id")
	if !oneOf(a.adminClaim, "client_id", "azp") {
		return nil, fmt.Errorf("OIDC_ADMIN_CLIENT_CLAIM must be client_id or azp")
	}
	if a.userAudience == a.adminAudience || oneOf(a.adminClient, a.userAudience, a.adminAudience) {
		return nil, fmt.Errorf("OIDC audiences and admin client must be distinct")
	}
	return a, nil
}

func (a *authenticator) authenticate(ctx context.Context, header string, admin bool) (account, error) {
	match := bearerHeader.FindStringSubmatch(header)
	if match == nil {
		return account{}, unauthenticated
	}
	audience, other := a.userAudience, a.adminAudience
	if admin {
		audience, other = other, audience
	}
	claims := jwt.MapClaims{}
	_, err := jwt.ParseWithClaims(match[1], claims, func(token *jwt.Token) (any, error) {
		return a.keys.key(ctx, token.Header)
	}, jwt.WithIssuer(a.issuer), jwt.WithAudience(audience), jwt.WithExpirationRequired(),
		jwt.WithValidMethods([]string{"RS256", "ES256"}))
	if err != nil {
		if errors.Is(err, authUnavailable) {
			return account{}, authUnavailable
		}
		return account{}, unauthenticated
	}
	aud, err := claims.GetAudience()
	subject := textValue(claims["sub"])
	// encoding/json replaces unpaired UTF-16 escapes. Check the verified claim as sent.
	raw, decodeErr := base64.RawURLEncoding.DecodeString(strings.Split(match[1], ".")[1])
	if err != nil || decodeErr != nil || !validText(subject, int(^uint(0)>>1)) ||
		!wellFormedField(raw, "sub") || (admin && claims[a.adminClaim] != a.adminClient) {
		return account{}, unauthenticated
	}
	for _, value := range aud {
		if oneOf(value, other, a.adminClient) {
			return account{}, unauthenticated
		}
	}
	var issuedAt *int64
	if issued, _ := claims.GetIssuedAt(); issued != nil {
		seconds := issued.Unix()
		issuedAt = &seconds
	}
	var revoked bool
	err = a.db.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM account_session_revocations
		WHERE subject=$1 AND (logout_pending OR $2::bigint IS NULL OR issued_through >= $2))`, subject, issuedAt).Scan(&revoked)
	if err != nil {
		return account{}, err
	}
	if revoked {
		return account{}, unauthenticated
	}
	var email *string
	if s := trim(textValue(claims["email"])); s != "" && !strings.ContainsRune(s, 0) && wellFormedField(raw, "email") {
		email = &s
	}
	found, err := provisionAccount(ctx, a.db, subject, email)
	if err != nil {
		return account{}, err
	}
	if found.Status == "suspended" {
		return account{}, problem(403, "ACCOUNT_SUSPENDED", "This account is suspended")
	}
	if admin && !oneOf(found.Role, "owner", "operator") {
		return account{}, forbidden
	}
	return found, nil
}

type jwks struct {
	url     string
	mu      sync.Mutex
	fetched time.Time
	keys    []json.RawMessage
}

func (j *jwks) refresh(ctx context.Context) error {
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, "GET", j.url, nil)
	if err != nil {
		return authUnavailable
	}
	client := http.Client{CheckRedirect: noRedirect}
	res, err := client.Do(req)
	if err != nil {
		return authUnavailable
	}
	defer res.Body.Close()
	var set struct{ Keys []json.RawMessage }
	data, err := io.ReadAll(io.LimitReader(res.Body, (1<<20)+1))
	if err != nil || res.StatusCode != 200 || len(data) > 1<<20 || json.Unmarshal(data, &set) != nil || set.Keys == nil {
		return authUnavailable
	}
	for _, key := range set.Keys {
		var fields object
		if json.Unmarshal(key, &fields) != nil || fields == nil {
			return authUnavailable
		}
	}
	j.keys, j.fetched = set.Keys, time.Now()
	return nil
}

func (j *jwks) match(header map[string]any) (any, error) {
	algorithm := textValue(header["alg"])
	kid, checkID := header["kid"].(string)
	var selected json.RawMessage
	for _, raw := range j.keys {
		var meta struct {
			Type       string   `json:"kty"`
			ID         string   `json:"kid"`
			Algorithm  string   `json:"alg"`
			Use        string   `json:"use"`
			Curve      string   `json:"crv"`
			Operations []string `json:"key_ops"`
		}
		if json.Unmarshal(raw, &meta) != nil {
			continue
		}
		if (checkID && kid != meta.ID) || (meta.Algorithm != "" && meta.Algorithm != algorithm) ||
			(meta.Use != "" && meta.Use != "sig") || (meta.Operations != nil && !oneOf("verify", meta.Operations...)) {
			continue
		}
		if !(algorithm == "RS256" && meta.Type == "RSA" || algorithm == "ES256" && meta.Type == "EC" && meta.Curve == "P-256") {
			continue
		}
		if selected != nil {
			return nil, authUnavailable
		}
		selected = raw
	}
	if selected == nil {
		return nil, nil
	}
	var key jose.JSONWebKey
	if json.Unmarshal(selected, &key) != nil {
		return nil, authUnavailable
	}
	switch public := key.Key.(type) {
	case *rsa.PublicKey:
		if public.N.BitLen() < 2048 {
			return nil, authUnavailable
		}
		return public, nil
	case *ecdsa.PublicKey:
		return public, nil
	default:
		return nil, authUnavailable
	}
}

func (j *jwks) key(ctx context.Context, header map[string]any) (any, error) {
	j.mu.Lock()
	defer j.mu.Unlock()
	if time.Since(j.fetched) >= 10*time.Minute {
		if err := j.refresh(ctx); err != nil {
			return nil, err
		}
	}
	key, err := j.match(header)
	if key == nil && err == nil && time.Since(j.fetched) >= 30*time.Second {
		if err := j.refresh(ctx); err != nil {
			return nil, err
		}
		key, err = j.match(header)
	}
	if key == nil && err == nil {
		err = unauthenticated
	}
	return key, err
}
