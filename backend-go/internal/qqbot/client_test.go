package qqbot

import (
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"personal-agent/backend-go/internal/im"
)

func TestVerifyQQToken(t *testing.T) {
	for _, tc := range []struct {
		name, response string
		want           error
	}{
		{"valid", `{"access_token":"token","expires_in":"7200"}`, nil},
		{"invalid credentials", `{"code":100016,"message":"invalid appid or secret"}`, im.ErrSendRejected},
	} {
		t.Run(tc.name, func(t *testing.T) {
			server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.TLS.Version != tls.VersionTLS12 {
					t.Errorf("negotiated TLS %#x, want TLS 1.2", r.TLS.Version)
				}
				fmt.Fprint(w, tc.response)
			}))
			defer server.Close()
			client, err := New("app", "secret")
			if err != nil {
				t.Fatal(err)
			}
			client.tokenURL = server.URL
			trustQQTestServer(client, server)
			if err := client.Verify(t.Context()); !errors.Is(err, tc.want) {
				t.Fatalf("Verify() = %v, want %v", err, tc.want)
			}
		})
	}
}

func TestSendQQUsesTLS12(t *testing.T) {
	sequences := make(chan int, 2)
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.TLS.Version != tls.VersionTLS12 || r.Method != http.MethodPost ||
			r.URL.Path != "/v2/users/peer/messages" || r.Header.Get("Authorization") != "QQBot token" {
			t.Errorf("unexpected QQ reply request: TLS %#x, %s %s", r.TLS.Version, r.Method, r.URL.Path)
		}
		var body struct {
			Content   string `json:"content"`
			MessageID string `json:"msg_id"`
			Sequence  int    `json:"msg_seq"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil || body.Content != "reply" || body.MessageID != "event" {
			t.Errorf("unexpected reply payload: %+v (%v)", body, err)
		}
		sequences <- body.Sequence
		fmt.Fprint(w, `{"id":"acknowledged"}`)
	}))
	defer server.Close()
	client, err := New("app", "secret")
	if err != nil {
		t.Fatal(err)
	}
	client.apiURL = server.URL
	client.token, client.expiry = "token", time.Now().Add(time.Hour)
	trustQQTestServer(client, server)
	reply := im.Reply{Kind: "direct", Peer: "peer", EventID: "event", Text: "reply"}
	for want := 1; want <= 2; want++ {
		if err := client.Send(t.Context(), reply); err != nil {
			t.Fatal(err)
		}
		if got := <-sequences; got != want {
			t.Errorf("msg_seq = %d, want %d", got, want)
		}
		reply.Sequence = 2
	}
}

func trustQQTestServer(client *Client, server *httptest.Server) {
	transport := client.http.Transport.(*http.Transport).Clone()
	transport.TLSClientConfig.RootCAs = server.Client().Transport.(*http.Transport).TLSClientConfig.RootCAs
	client.http.Transport = transport
}
