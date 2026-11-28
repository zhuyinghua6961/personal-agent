package backend

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"
)

type keycloakAdmin struct {
	issuer, users, clientID, secret string
	client                          http.Client
	mu                              sync.Mutex
	token                           string
	expires                         time.Time
}

type keycloakUser struct {
	ID            string `json:"id"`
	Username      string `json:"username"`
	Email         string `json:"email"`
	Enabled       bool   `json:"enabled"`
	EmailVerified bool   `json:"emailVerified"`
}

func newKeycloakAdmin(issuer string) (*keycloakAdmin, error) {
	base, err := trustedURL(envDefault("ACCOUNT_KEYCLOAK_URL", issuer), "127.0.0.1", "localhost", "::1")
	if err != nil || base.RawQuery != "" || base.ForceQuery {
		return nil, authUnavailable
	}
	realmPath, realm, ok := strings.Cut(base.EscapedPath(), "/realms/")
	if !ok || realm == "" || strings.Contains(realm, "/") {
		return nil, authUnavailable
	}
	clientID, err := required("ACCOUNT_KEYCLOAK_CLIENT_ID")
	if err != nil {
		return nil, err
	}
	secret, err := required("ACCOUNT_KEYCLOAK_CLIENT_SECRET")
	if err != nil {
		return nil, err
	}
	return &keycloakAdmin{
		issuer: base.String(), users: base.Scheme + "://" + base.Host + realmPath + "/admin/realms/" + realm + "/users",
		clientID: clientID, secret: secret, client: http.Client{Timeout: 5 * time.Second, CheckRedirect: noRedirect},
	}, nil
}

func (k *keycloakAdmin) accessToken(ctx context.Context) (string, error) {
	k.mu.Lock()
	defer k.mu.Unlock()
	if time.Now().Before(k.expires) {
		return k.token, nil
	}
	req, err := http.NewRequestWithContext(ctx, "POST", k.issuer+"/protocol/openid-connect/token",
		strings.NewReader(url.Values{"grant_type": {"client_credentials"}}.Encode()))
	if err != nil {
		return "", authUnavailable
	}
	req.SetBasicAuth(k.clientID, k.secret)
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	res, err := k.client.Do(req)
	if err != nil {
		return "", authUnavailable
	}
	defer res.Body.Close()
	var token struct {
		AccessToken string `json:"access_token"`
		ExpiresIn   int    `json:"expires_in"`
	}
	if res.StatusCode != http.StatusOK || json.NewDecoder(io.LimitReader(res.Body, 1<<20)).Decode(&token) != nil || token.AccessToken == "" {
		return "", authUnavailable
	}
	k.token = token.AccessToken
	k.expires = time.Now().Add(time.Duration(token.ExpiresIn-10) * time.Second)
	return k.token, nil
}

func (k *keycloakAdmin) request(ctx context.Context, method, suffix string, body any, result any) (int, error) {
	token, err := k.accessToken(ctx)
	if err != nil {
		return 0, err
	}
	var data []byte
	if body != nil {
		data, err = json.Marshal(body)
		if err != nil {
			return 0, err
		}
	}
	req, err := http.NewRequestWithContext(ctx, method, k.users+suffix, bytes.NewReader(data))
	if err != nil {
		return 0, authUnavailable
	}
	req.Header.Set("Authorization", "Bearer "+token)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	res, err := k.client.Do(req)
	if err != nil {
		return 0, authUnavailable
	}
	defer res.Body.Close()
	if res.StatusCode == http.StatusOK && result != nil &&
		json.NewDecoder(io.LimitReader(res.Body, 1<<20)).Decode(result) != nil {
		return 0, authUnavailable
	}
	return res.StatusCode, nil
}

func (k *keycloakAdmin) userBy(ctx context.Context, field, value string) (keycloakUser, error) {
	query := url.Values{field: {value}, "exact": {"true"}, "max": {"2"}}
	var users []keycloakUser
	status, err := k.request(ctx, "GET", "?"+query.Encode(), nil, &users)
	if err != nil || status != http.StatusOK {
		return keycloakUser{}, authUnavailable
	}
	if len(users) != 1 || users[0].ID == "" {
		return keycloakUser{}, nil
	}
	return users[0], nil
}

func (k *keycloakAdmin) userByID(ctx context.Context, id string) (keycloakUser, error) {
	var user keycloakUser
	status, err := k.request(ctx, "GET", "/"+url.PathEscape(id), nil, &user)
	if status == http.StatusNotFound {
		return keycloakUser{}, nil
	}
	if err != nil || status != http.StatusOK {
		return keycloakUser{}, authUnavailable
	}
	return user, nil
}

func passwordCredential(password string) object {
	return object{"type": "password", "value": password, "temporary": false}
}

func (k *keycloakAdmin) create(ctx context.Context, username, email, password string) error {
	status, err := k.request(ctx, "POST", "", object{
		"username": username, "email": email, "enabled": true, "emailVerified": true,
		"credentials": []object{passwordCredential(password)},
	}, nil)
	if err != nil {
		return err
	}
	switch status {
	case http.StatusCreated:
		return nil
	case http.StatusConflict:
		return accountDuplicate
	case http.StatusBadRequest:
		return passwordRule
	default:
		return authUnavailable
	}
}

func (k *keycloakAdmin) setPassword(ctx context.Context, subject, password string) error {
	status, err := k.request(ctx, "PUT", "/"+url.PathEscape(subject)+"/reset-password", passwordCredential(password), nil)
	if status == http.StatusBadRequest {
		return passwordRule
	}
	if err != nil || status != http.StatusNoContent {
		return authUnavailable
	}
	return nil
}

func (k *keycloakAdmin) logout(ctx context.Context, subject string) error {
	status, err := k.request(ctx, "POST", "/"+url.PathEscape(subject)+"/logout", nil, nil)
	if err != nil || (status != http.StatusNoContent && status != http.StatusNotFound) {
		return authUnavailable
	}
	return nil
}

func accountFeatureEnabled() bool {
	return os.Getenv("ACCOUNT_SELF_SERVICE") == "true"
}
