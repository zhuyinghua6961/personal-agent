package qqbot

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"sync"
	"time"

	"personal-agent/backend-go/internal/im"
)

type Client struct {
	appID, secret    string
	tokenURL, apiURL string
	http, tokenHTTP  *http.Client
	mu               sync.Mutex
	token            string
	expiry           time.Time
}

var tokenTransport = func() *http.Transport {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	// The QQ token endpoint can fail with bad record MAC on TLS 1.3.
	transport.TLSClientConfig = &tls.Config{MinVersion: tls.VersionTLS12, MaxVersion: tls.VersionTLS12}
	return transport
}()

func New(appID, secret string) (*Client, error) {
	if appID == "" || secret == "" {
		return nil, errors.New("QQ AppID and AppSecret are required")
	}
	client := http.Client{
		Timeout: 9 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	tokenHTTP := client
	tokenHTTP.Transport = tokenTransport
	return &Client{appID: appID, secret: secret,
		tokenURL: "https://bots.qq.com/app/getAppAccessToken", apiURL: "https://api.sgroup.qq.com",
		http: &client, tokenHTTP: &tokenHTTP}, nil
}

func (c *Client) accessToken(ctx context.Context) (string, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if time.Now().Before(c.expiry) {
		return c.token, nil
	}
	body := map[string]string{"appId": c.appID, "clientSecret": c.secret}
	var token struct {
		Value   string      `json:"access_token"`
		Expires json.Number `json:"expires_in"`
		Code    int         `json:"code"`
	}
	if err := c.request(ctx, http.MethodPost, c.tokenURL, "", body, &token); err != nil {
		return "", err
	}
	if token.Code == 100016 {
		return "", im.ErrSendRejected
	}
	seconds, err := token.Expires.Int64()
	if err != nil || seconds <= 1 || token.Value == "" {
		return "", errors.New("invalid QQ access token response")
	}
	c.token = token.Value
	c.expiry = time.Now().Add(time.Duration(seconds-min(60, seconds/2)) * time.Second)
	return c.token, nil
}

func (c *Client) request(ctx context.Context, method, address, token string, body, output any) error {
	var reader io.Reader
	if body != nil {
		data, err := json.Marshal(body)
		if err != nil {
			return err
		}
		reader = bytes.NewReader(data)
	}
	req, err := http.NewRequestWithContext(ctx, method, address, reader)
	if err != nil {
		return err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if token != "" {
		req.Header.Set("Authorization", "QQBot "+token)
	}
	client := c.http
	if address == c.tokenURL {
		client = c.tokenHTTP
	}
	response, err := client.Do(req)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	if response.StatusCode >= 400 && response.StatusCode < 500 {
		if response.StatusCode == http.StatusUnauthorized && token != "" {
			c.mu.Lock()
			if c.token == token {
				c.expiry = time.Time{}
			}
			c.mu.Unlock()
		}
		return im.ErrSendRejected
	}
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		return errors.New("QQ API failed")
	}
	return json.NewDecoder(io.LimitReader(response.Body, 64<<10)).Decode(output)
}

func (c *Client) Send(ctx context.Context, reply im.Reply) error {
	var collection string
	switch reply.Kind {
	case "direct":
		collection = "users"
	case "group":
		collection = "groups"
	default:
		return im.ErrSendRejected
	}
	token, err := c.accessToken(ctx)
	if err != nil {
		return im.ErrSendRejected
	}
	address := c.apiURL + "/v2/" + collection + "/" + url.PathEscape(reply.Peer) + "/messages"
	body := struct {
		Content   string `json:"content"`
		Type      int    `json:"msg_type"`
		MessageID string `json:"msg_id"`
		Sequence  int    `json:"msg_seq"`
	}{reply.Text, 0, reply.EventID, 1}
	var result struct {
		ID string `json:"id"`
	}
	if err := c.request(ctx, http.MethodPost, address, token, body, &result); err != nil {
		return err
	}
	if result.ID == "" {
		return errors.New("QQ did not confirm the reply ID")
	}
	return nil
}

// Verify checks that the application credentials can obtain an access token.
func (c *Client) Verify(ctx context.Context) error {
	_, err := c.accessToken(ctx)
	return err
}
