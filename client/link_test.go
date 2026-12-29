package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/Oerroot/magpie-link/internal/broker"
)

func until(t *testing.T, f func() bool) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for !f() {
		if time.Now().After(deadline) {
			t.Fatal("等待连接超时")
		}
		time.Sleep(25 * time.Millisecond)
	}
}

func launch(t *testing.T, s state, gateway string) *device {
	t.Helper()
	d := &device{path: filepath.Join(t.TempDir(), "device"), gateway: gateway}
	d.mu.Lock()
	if err := d.commitLocked(s); err != nil {
		t.Fatal(err)
	}
	d.restartLocked()
	d.mu.Unlock()
	t.Cleanup(func() { d.mu.Lock(); d.stop(); d.mu.Unlock() })
	return d
}

func network(t *testing.T, h http.Handler) (*device, *device, string) {
	t.Helper()
	tok := randomID()
	relay := httptest.NewServer(broker.New(tok, 8))
	t.Cleanup(relay.Close)
	gateway := httptest.NewServer(h)
	t.Cleanup(gateway.Close)
	s, err := identity(office)
	if err != nil {
		t.Fatal(err)
	}
	s.Relay = "ws" + strings.TrimPrefix(relay.URL, "http") + "/ws"
	s.Channel = randomID()
	s.Token = tok
	s.Secret = randomID()
	s.Expires = time.Now().Add(time.Hour).Unix()
	a := launch(t, s, gateway.URL)
	until(t, func() bool { a.mu.Lock(); defer a.mu.Unlock(); return a.phase == "waiting" })
	u, err := join(s.invite())
	if err != nil {
		t.Fatal(err)
	}
	b := launch(t, u, "")
	until(t, func() bool { b.mu.Lock(); defer b.mu.Unlock(); return b.phase == "online" })
	return a, b, s.invite()
}

func TestStream(t *testing.T) {
	release := make(chan struct{})
	cancelled := make(chan struct{})
	a, b, _ := network(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Via") == "" || !strings.HasPrefix(r.Header.Get("Authorization"), "Bearer ml_") {
			w.WriteHeader(401)
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, "data: start\n\n")
		w.(http.Flusher).Flush()
		select {
		case <-r.Context().Done():
			close(cancelled)
		case <-release:
		}
	}))
	defer close(release)
	front := httptest.NewServer(b)
	defer front.Close()
	ctx, stop := context.WithTimeout(context.Background(), 5*time.Second)
	defer stop()
	req, _ := http.NewRequestWithContext(ctx, "POST", front.URL+"/v1/responses", nil)
	req.Header.Set("X-Api-Key", b.s.Key)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	line := make([]byte, 13)
	_, err = io.ReadFull(res.Body, line)
	if err != nil || string(line) != "data: start\n\n" {
		t.Fatal(err, string(line))
	}
	stop()
	res.Body.Close()
	select {
	case <-cancelled:
	case <-time.After(3 * time.Second):
		t.Fatal("取消未到达")
	}
	a.mu.Lock()
	if a.s.Secret != "" || a.s.invite() != "" {
		t.Error("邀请未作废")
	}
	a.mu.Unlock()
}

func TestTransfer(t *testing.T) {
	a, b, invite := network(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Api-Key") != "" || r.Header.Get("Via") == "" {
			w.WriteHeader(400)
			return
		}
		data, err := io.ReadAll(r.Body)
		if err != nil {
			t.Error(err)
			return
		}
		w.Write(data)
	}))
	front := httptest.NewServer(b)
	defer front.Close()
	key := b.s.Key
	send := func(path, auth string, sz, status int) {
		data := make([]byte, sz)
		rand.Read(data)
		req, _ := http.NewRequest("POST", front.URL+path, bytes.NewReader(data))
		req.Header.Set("Authorization", "Bearer "+auth)
		res, err := (&http.Client{Timeout: 30 * time.Second}).Do(req)
		if err != nil {
			t.Error(err)
			return
		}
		defer res.Body.Close()
		got, err := io.ReadAll(res.Body)
		if err != nil || res.StatusCode != status || status == 200 && !bytes.Equal(got, data) {
			t.Errorf("size %d got %d status %d expected %d %v", sz, len(got), res.StatusCode, status, err)
		}
	}
	send("/v1/responses", "wrong", 10, 401)
	send("/v1/magpie/admin/config", key, 10, 403)
	send("/mcp/tool", key, 10, 403)
	var wg sync.WaitGroup
	for _, sz := range []int{358413, 1 << 20, 5 << 20, 20 << 20} {
		wg.Go(func() { send("/v1/responses", key, sz, 200) })
	}
	wg.Wait()
	a.mu.Lock()
	a.stop()
	a.mu.Unlock()
	other, err := join(invite)
	if err != nil {
		t.Fatal(err)
	}
	b.mu.Lock()
	b.stop()
	b.mu.Unlock()
	stored, err := load(a.path)
	if err != nil || len(stored.Peer) == 0 || stored.Secret != "" {
		t.Fatal(err)
	}
	if bytes.Equal(stored.Peer, other.Cert) {
		t.Fatal("unexpected shared identity")
	}
	a.mu.Lock()
	a.restartLocked()
	a.mu.Unlock()
	until(t, func() bool { a.mu.Lock(); defer a.mu.Unlock(); return a.phase == "waiting" })
	intruder := launch(t, other, "")
	until(t, func() bool {
		intruder.mu.Lock()
		defer intruder.mu.Unlock()
		return intruder.phase == "identity" || intruder.phase == "offline"
	})
	intruder.mu.Lock()
	intruder.stop()
	intruder.mu.Unlock()
	b.mu.Lock()
	b.restartLocked()
	b.mu.Unlock()
	until(t, func() bool { b.mu.Lock(); defer b.mu.Unlock(); return b.remote != nil })
	send("/v1/chat/completions", key, 300, 200)
	a.mu.Lock()
	a.s.Paused = true
	a.restartLocked()
	a.mu.Unlock()
	until(t, func() bool { b.mu.Lock(); defer b.mu.Unlock(); return b.remote == nil || b.remote.Err() != nil })
	a.mu.Lock()
	a.s.Paused = false
	a.restartLocked()
	a.mu.Unlock()
	until(t, func() bool { b.mu.Lock(); defer b.mu.Unlock(); return b.remote != nil && b.remote.Err() == nil })
	send("/v1/messages", key, 1024, 200)
}

func TestInvalidInvite(t *testing.T) {
	if _, err := join("bad"); err == nil {
		t.Fatal("invalid invite")
	}
	if validateRelay("ws://example.org/ws") == nil {
		t.Fatal("external plaintext")
	}
	if err := save(filepath.Join(t.TempDir(), "test"), state{}); err != nil {
		t.Fatal(err)
	}
	if _, err := load(filepath.Join(t.TempDir(), "missing")); err != nil {
		t.Fatal(err)
	}

}
