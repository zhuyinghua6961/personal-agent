package qqbot

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"net/url"
	"sync/atomic"
	"time"

	"github.com/gorilla/websocket"

	"personal-agent/backend-go/internal/im"
)

type gatewayFrame struct {
	Op       int             `json:"op"`
	Event    string          `json:"t,omitempty"`
	Sequence *int64          `json:"s,omitempty"`
	Data     json.RawMessage `json:"d"`
}

type gatewaySession struct {
	id       string
	sequence atomic.Int64
}

func (c *Client) Run(ctx context.Context, ingest func(context.Context, im.Event) error, status func(bool)) {
	var session gatewaySession
	delay := time.Second
	for ctx.Err() == nil {
		started := time.Now()
		err := c.connect(ctx, &session, ingest, status)
		status(false)
		if ctx.Err() != nil {
			return
		}
		log.Printf("QQ gateway reconnecting (%T)", err)
		if time.Since(started) > time.Minute {
			delay = time.Second
		}
		timer := time.NewTimer(delay)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}
		delay = min(2*delay, 30*time.Second)
	}
}

func (c *Client) connect(ctx context.Context, session *gatewaySession, ingest func(context.Context, im.Event) error, status func(bool)) error {
	token, err := c.accessToken(ctx)
	if err != nil {
		return err
	}
	var gateway struct {
		URL string `json:"url"`
	}
	if err := c.request(ctx, http.MethodGet, c.apiURL+"/gateway/bot", token, nil, &gateway); err != nil {
		return err
	}
	address, err := url.Parse(gateway.URL)
	if err != nil || address.Scheme != "wss" || address.User != nil ||
		(address.Hostname() != "api.bot.qq.com" && address.Hostname() != "api.sgroup.qq.com") {
		return errors.New("unexpected QQ gateway origin")
	}
	dialer := websocket.Dialer{HandshakeTimeout: 8 * time.Second}
	ws, response, err := dialer.DialContext(ctx, address.String(), nil)
	if err != nil {
		if response != nil {
			response.Body.Close()
		}
		return err
	}
	err = runSession(ctx, ws, token, session, ingest, status)
	if websocket.IsCloseError(err, 4006, 4007) {
		session.id = ""
		session.sequence.Store(0)
	}
	return err
}

func runSession(ctx context.Context, ws *websocket.Conn, token string, session *gatewaySession, ingest func(context.Context, im.Event) error, status func(bool)) error {
	defer ws.Close()
	stop := context.AfterFunc(ctx, func() { ws.Close() })
	defer stop()
	ws.SetReadLimit(1 << 20)
	ws.SetReadDeadline(time.Now().Add(10 * time.Second))
	var hello gatewayFrame
	if err := ws.ReadJSON(&hello); err != nil {
		return err
	}
	var setting struct {
		Interval int `json:"heartbeat_interval"`
	}
	if hello.Op != 10 || json.Unmarshal(hello.Data, &setting) != nil || setting.Interval < 1000 || setting.Interval > 120000 {
		return errors.New("invalid QQ hello")
	}
	interval := time.Duration(setting.Interval) * time.Millisecond
	write := func(op int, data any) error {
		if err := ws.SetWriteDeadline(time.Now().Add(5 * time.Second)); err != nil {
			return err
		}
		return ws.WriteJSON(struct {
			Op   int `json:"op"`
			Data any `json:"d"`
		}{op, data})
	}
	if session.id == "" {
		err := write(2, map[string]any{"token": "QQBot " + token, "intents": 1 << 25, "shard": []int{0, 1}})
		if err != nil {
			return err
		}
	} else if err := write(6, map[string]any{"token": "QQBot " + token, "session_id": session.id, "seq": session.sequence.Load()}); err != nil {
		return err
	}
	heartbeats, cancel := context.WithCancel(ctx)
	defer cancel()
	kick := make(chan struct{}, 1)
	go func() {
		timer := time.NewTicker(interval)
		defer timer.Stop()
		for {
			select {
			case <-heartbeats.Done():
				return
			case <-timer.C:
			case <-kick:
			}
			var sequence any
			if seq := session.sequence.Load(); seq != 0 {
				sequence = seq
			}
			if err := write(1, sequence); err != nil {
				ws.Close()
				return
			}
		}
	}()
	for {
		ws.SetReadDeadline(time.Now().Add(2*interval + 15*time.Second))
		var frame gatewayFrame
		if err := ws.ReadJSON(&frame); err != nil {
			return err
		}
		switch frame.Op {
		case 0:
			if frame.Event == "READY" {
				var ready struct {
					ID string `json:"session_id"`
				}
				if json.Unmarshal(frame.Data, &ready) != nil || ready.ID == "" {
					return errors.New("invalid QQ ready event")
				}
				session.id = ready.ID
			}
			if frame.Event == "READY" || frame.Event == "RESUMED" {
				status(true)
			}
			event, accepted := textEvent(frame)
			if accepted {
				if err := ingest(ctx, event); err != nil {
					return err
				}
			}
			if frame.Sequence != nil {
				session.sequence.Store(*frame.Sequence)
			}
		case 1:
			select {
			case kick <- struct{}{}:
			default:
			}
		case 7:
			return errors.New("QQ gateway requested reconnect")
		case 9:
			if string(frame.Data) != "true" {
				session.id = ""
				session.sequence.Store(0)
			}
			return errors.New("QQ gateway invalidated the session")
		}
	}
}

func textEvent(frame gatewayFrame) (im.Event, bool) {
	if frame.Event != "C2C_MESSAGE_CREATE" && frame.Event != "GROUP_AT_MESSAGE_CREATE" {
		return im.Event{}, false
	}
	var raw struct {
		ID          string    `json:"id"`
		Group       string    `json:"group_openid"`
		Content     string    `json:"content"`
		Type        int       `json:"message_type"`
		Time        time.Time `json:"timestamp"`
		Attachments []struct {
			URL  string `json:"url"`
			Type string `json:"content_type"`
			Name string `json:"filename"`
			WAV  string `json:"voice_wav_url"`
		} `json:"attachments"`
		Author struct {
			Direct string `json:"user_openid"`
			Group  string `json:"member_openid"`
			Role   string `json:"member_role"`
			Bot    bool   `json:"bot"`
		} `json:"author"`
	}
	if json.Unmarshal(frame.Data, &raw) != nil || raw.Author.Bot || raw.Type != 0 ||
		raw.ID == "" || raw.Time.IsZero() {
		return im.Event{}, false
	}
	event := im.Event{Kind: "direct", Peer: raw.Author.Direct, Sender: raw.Author.Direct,
		ID: raw.ID, Text: raw.Content, At: raw.Time}
	for _, attachment := range raw.Attachments {
		switch attachment.Type {
		case "image/jpeg", "image/png", "image/gif", "image/webp":
			if address := mediaAddress(attachment.URL); address != "" {
				event.Images = append(event.Images, address)
			}
		case "voice":
			if address := mediaAddress(attachment.WAV); address != "" {
				event.Attachments = append(event.Attachments, im.Attachment{URL: address, MIME: "voice"})
			}
		default:
			if address := mediaAddress(attachment.URL); address != "" && len(attachment.Name) <= 255 && attachment.Name != "" {
				event.Attachments = append(event.Attachments, im.Attachment{URL: address, Name: attachment.Name, MIME: attachment.Type})
			}
		}
		if len(event.Images)+len(event.Attachments) == 3 {
			break
		}
	}
	if frame.Event == "GROUP_AT_MESSAGE_CREATE" {
		event.Kind, event.Peer, event.Sender, event.Role = "group", raw.Group, raw.Author.Group, raw.Author.Role
	}
	return event, event.Peer != "" && event.Sender != ""
}
