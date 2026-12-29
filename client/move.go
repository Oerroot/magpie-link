package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"time"

	"github.com/coder/websocket"
)

type destination struct {
	Relay string
	Cert  []byte
}

type transfer struct {
	target destination
	token  string
	offer  string
	result chan error
}

func (d *device) move(code string) error {
	s := d.snapshot()
	if s.Role != office || len(s.Peer) == 0 {
		return errors.New("请在已配对的共享端更换中继")
	}
	v, cert, err := decodeCode(code)
	if err != nil {
		return err
	}
	if v.Relay == s.Relay {
		return errors.New("请填写另一台中继的连接码")
	}
	target := destination{v.Relay, cert}
	client, err := (state{Relay: v.Relay, RelayCert: cert}).relayClient()
	if err != nil {
		return err
	}
	defer client.CloseIdleConnections()
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	headers := http.Header{}
	headers.Set("X-Link-Role", office)
	headers.Set("X-Link-Channel", randomID())
	headers.Set("Authorization", "Bearer "+v.Token)
	ws, _, err := websocket.Dial(ctx, v.Relay, &websocket.DialOptions{HTTPHeader: headers, HTTPClient: client})
	if err != nil {
		return errors.New("新中继注册失败，请检查连接码")
	}
	ws.CloseNow()
	data, _ := json.Marshal(target)
	m := &transfer{target: target, token: v.Token, offer: base64.RawURLEncoding.EncodeToString(data), result: make(chan error, 1)}
	d.mu.Lock()
	if d.phase != "online" || d.busy != 0 || d.s.Channel != s.Channel {
		d.mu.Unlock()
		return errors.New("请在两端在线且没有请求时更换中继")
	}
	d.transfer = m
	d.mu.Unlock()
	select {
	case err := <-m.result:
		return err
	case <-time.After(22 * time.Second):
		d.mu.Lock()
		defer d.mu.Unlock()
		if d.transfer == m {
			d.transfer = nil
			return errors.New("使用端未确认，请检查两端版本和新中继网络，原连接已保留")
		}
		return <-m.result
	}
}

func (d *device) acceptMoveLocked(w http.ResponseWriter, r *http.Request) {
	m := d.transfer
	if m == nil || d.busy != 0 {
		return
	}
	if r.Header.Get("X-Link-Ready") != digest([]byte(m.offer)) {
		w.Header().Set("X-Link-Move", m.offer)
		return
	}
	next := d.s
	next.Relay, next.RelayCert, next.Token = m.target.Relay, m.target.Cert, m.token
	err := d.commitLocked(next)
	d.transfer = nil
	m.result <- err
	if err == nil {
		d.restartLocked()
	}
}

func stage(ctx context.Context, offer string) (*destination, error) {
	b, err := base64.RawURLEncoding.DecodeString(offer)
	var v destination
	if err != nil || len(b) > 16384 || json.Unmarshal(b, &v) != nil || validateRelay(v.Relay) != nil || relayPin(v.Cert) == "" {
		return nil, errors.New("中继信息无效")
	}
	client, err := (state{Relay: v.Relay, RelayCert: v.Cert}).relayClient()
	if err != nil {
		return nil, err
	}
	defer client.CloseIdleConnections()
	check, cancel := context.WithTimeout(ctx, 6*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(check, "GET", relayURL(v.Relay, "/healthz"), nil)
	if err != nil {
		return nil, err
	}
	res, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	res.Body.Close()
	if res.StatusCode != 204 {
		return nil, errors.New("新中继不可用")
	}
	return &v, nil
}
