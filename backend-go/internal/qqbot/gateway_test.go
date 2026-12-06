package qqbot

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"personal-agent/backend-go/internal/im"
)

func TestQQGatewayDispatchAndReply(t *testing.T) {
	var session gatewaySession
	now := time.Now().UTC().Format(time.RFC3339)
	events := []string{
		fmt.Sprintf(`{"op":0,"s":2,"t":"GROUP_MESSAGE_CREATE","d":{"id":"ordinary","timestamp":"%s","group_openid":"G","content":"ordinary","author":{"member_openid":"A"}}}`, now),
		fmt.Sprintf(`{"op":0,"s":3,"t":"GROUP_AT_MESSAGE_CREATE","d":{"id":"group-message","timestamp":"%s","group_openid":"G","content":"group","author":{"member_openid":"A","member_role":"owner"}}}`, now),
		fmt.Sprintf(`{"op":0,"s":4,"t":"C2C_MESSAGE_CREATE","d":{"id":"direct-message","timestamp":"%s","content":"direct","author":{"user_openid":"A"}}}`, now),
		fmt.Sprintf(`{"op":0,"s":5,"t":"C2C_MESSAGE_CREATE","d":{"id":"quoted","message_type":103,"timestamp":"%s","content":"/撤销","author":{"user_openid":"A"}}}`, now),
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/token":
			var input map[string]string
			if err := json.NewDecoder(r.Body).Decode(&input); err != nil || input["appId"] != "app" || input["clientSecret"] != "secret" {
				t.Errorf("bad QQ token request: %v", err)
			}
			fmt.Fprint(w, `{"access_token":"token","expires_in":"7200"}`)
		case "/v2/users/A/messages", "/v2/groups/G/messages":
			var input struct {
				Content   string `json:"content"`
				MessageID string `json:"msg_id"`
				Sequence  int    `json:"msg_seq"`
			}
			if err := json.NewDecoder(r.Body).Decode(&input); err != nil || input.Sequence != 1 ||
				input.MessageID != input.Content+"-message" || !strings.Contains(r.URL.Path, map[string]string{"group": "groups", "direct": "users"}[input.Content]) ||
				r.Header.Get("Authorization") != "QQBot token" {
				t.Errorf("bad QQ reply request: %s %v", r.URL.Path, err)
			}
			fmt.Fprint(w, `{"id":"acknowledged"}`)
		case "/gateway":
			upgrader := websocket.Upgrader{}
			ws, err := upgrader.Upgrade(w, r, nil)
			if err != nil {
				t.Error(err)
				return
			}
			defer ws.Close()
			ws.SetReadDeadline(time.Now().Add(3 * time.Second))
			if err := ws.WriteMessage(websocket.TextMessage, []byte(`{"op":10,"d":{"heartbeat_interval":1000}}`)); err != nil {
				t.Error(err)
				return
			}
			var fromClient struct {
				Op   int `json:"op"`
				Data struct {
					Token   string `json:"token"`
					Intents int    `json:"intents"`
				} `json:"d"`
			}
			if err := ws.ReadJSON(&fromClient); err != nil || fromClient.Op != 2 ||
				fromClient.Data.Intents != 1<<25 || fromClient.Data.Token != "QQBot token" {
				t.Errorf("bad identify frame: %v", err)
				return
			}
			frames := append([]string{`{"op":0,"s":1,"t":"READY","d":{"session_id":"session"}}`}, events...)
			for _, frame := range frames {
				if err := ws.WriteMessage(websocket.TextMessage, []byte(frame)); err != nil {
					t.Error(err)
					return
				}
			}
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()
	client, err := New("app", "secret")
	if err != nil {
		t.Fatal(err)
	}
	client.tokenURL, client.apiURL = server.URL+"/token", server.URL
	address := "ws" + strings.TrimPrefix(server.URL, "http") + "/gateway"
	ws, _, err := websocket.DefaultDialer.Dial(address, nil)
	if err != nil {
		t.Fatal(err)
	}
	var delivered []im.Event
	ctx, cancel := context.WithTimeout(t.Context(), 4*time.Second)
	defer cancel()
	_ = runSession(ctx, ws, "token", &session, func(ctx context.Context, event im.Event) error {
		delivered = append(delivered, event)
		return client.Send(ctx, im.Reply{Kind: event.Kind, Peer: event.Peer, EventID: event.ID, Text: event.Text})
	}, func(bool) {})
	if len(delivered) != 2 || delivered[0].Role != "owner" || delivered[1].Sender != "A" ||
		session.id != "session" || session.sequence.Load() != 5 {
		t.Fatalf("unexpected QQ dispatch: %#v, session %s at %d", delivered, session.id, session.sequence.Load())
	}
}
