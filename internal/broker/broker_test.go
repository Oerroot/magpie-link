package broker

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
)

func TestRegistration(t *testing.T) {
	token := strings.Repeat("x", 48)
	b := New(token, 2)
	for _, tc := range []struct {
		role, token string
		code        int
	}{
		{"office", "", 403}, {"office", "bad", 403}, {"home", "", 404}, {"admin", token, 400},
	} {
		r := httptest.NewRequest("GET", "/ws", nil)
		r.Header.Set("X-Link-Channel", strings.Repeat("a", 64))
		r.Header.Set("X-Link-Role", tc.role)
		r.Header.Set("Authorization", "Bearer "+tc.token)
		w := httptest.NewRecorder()
		b.ServeHTTP(w, r)
		if w.Code != tc.code {
			t.Errorf("%s got %d", tc.role, w.Code)
		}
	}
}

func connectPeer(t testing.TB, endpoint, role string) *websocket.Conn {
	t.Helper()
	headers := http.Header{}
	headers.Set("X-Link-Channel", strings.Repeat("a", 64))
	headers.Set("X-Link-Role", role)
	headers.Set("Authorization", "Bearer "+strings.Repeat("x", 48))
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	c, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(endpoint, "http")+"/ws", &websocket.DialOptions{HTTPHeader: headers})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { c.CloseNow() })
	return c
}

func BenchmarkRelay(b *testing.B) {
	server := httptest.NewServer(New(strings.Repeat("x", 48), 4))
	b.Cleanup(server.Close)
	src := connectPeer(b, server.URL, "office")
	dst := connectPeer(b, server.URL, "home")
	block := make([]byte, 16<<10)
	b.SetBytes(int64(len(block)))
	b.ReportAllocs()
	ctx := b.Context()
	for b.Loop() {
		if err := src.Write(ctx, websocket.MessageBinary, block); err != nil {
			b.Fatal(err)
		}
		_, r, err := dst.Reader(ctx)
		if err != nil {
			b.Fatal(err)
		}
		if n, err := io.Copy(io.Discard, r); err != nil || n != int64(len(block)) {
			b.Fatal(n, err)
		}
	}
}
func TestWaitingChannel(t *testing.T) {
	server := httptest.NewServer(New(strings.Repeat("x", 48), 2))
	t.Cleanup(server.Close)
	host := connectPeer(t, server.URL, "office")
	check := func(id, role string, want int) {
		t.Helper()
		req, _ := http.NewRequest("GET", server.URL+"/ws", nil)
		req.Header.Set("X-Link-Channel", strings.Repeat(id, 64))
		req.Header.Set("X-Link-Role", role)
		req.Header.Set("Authorization", "Bearer "+strings.Repeat("x", 48))
		res, err := server.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		res.Body.Close()
		if res.StatusCode != want {
			t.Fatal(role, res.StatusCode, want)
		}
	}
	check("a", "office", 409)
	check("b", "office", 503)
	check("a", "home", 426)
	home := connectPeer(t, server.URL, "home")
	check("a", "office", 409)
	check("a", "home", 404)
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	if err := home.Write(ctx, websocket.MessageBinary, []byte("hello")); err != nil {
		t.Fatal(err)
	}
	if _, data, err := host.Read(ctx); err != nil || string(data) != "hello" {
		t.Fatal(err)
	}
}
