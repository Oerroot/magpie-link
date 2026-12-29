package broker

import (
	"bytes"
	"context"
	"crypto/subtle"
	"io"
	"net/http"
	"regexp"
	"sync"
	"time"

	"github.com/coder/websocket"
)

type Broker struct {
	token    string
	mu       sync.Mutex
	hosts    map[string]*slot
	capacity int
}

type slot struct {
	proof   string
	claimed bool
	guest   chan *websocket.Conn
	done    chan struct{}
}

func New(token string, capacity int) *Broker {
	return &Broker{token: token, hosts: map[string]*slot{}, capacity: capacity / 2}
}

var idPattern = regexp.MustCompile("^[0-9a-f]{64}$")

func (b *Broker) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path == "/healthz" {
		w.WriteHeader(204)
		return
	}
	if r.URL.Path == "/proof" && r.Method == "GET" && r.Header.Get("Origin") == "" {
		key := r.Header.Get("X-Link-Lookup")
		if idPattern.MatchString(key) {
			b.mu.Lock()
			defer b.mu.Unlock()
			for _, host := range b.hosts {
				if len(host.proof) == 64+86 && host.proof[:64] == key {
					w.Header().Set("Cache-Control", "no-store")
					w.Header().Set("X-Link-Proof", host.proof[64:])
					w.WriteHeader(204)
					return
				}
			}
		}
		http.NotFound(w, r)
		return
	}
	if r.URL.Path != "/ws" || r.Method != "GET" || r.Header.Get("Origin") != "" {
		http.NotFound(w, r)
		return
	}
	id := r.Header.Get("X-Link-Channel")
	role := r.Header.Get("X-Link-Role")
	if !idPattern.MatchString(id) || (role != "office" && role != "home") {
		w.WriteHeader(400)
		return
	}
	if role == "office" && (len(b.token) < 32 || subtle.ConstantTimeCompare([]byte(r.Header.Get("Authorization")), []byte("Bearer "+b.token)) != 1) {
		w.WriteHeader(403)
		return
	}
	b.mu.Lock()
	s := b.hosts[id]
	if role == "home" {
		if s == nil || s.claimed {
			b.mu.Unlock()
			w.WriteHeader(404)
			return
		}
		s.claimed = true
		b.mu.Unlock()
		guest, err := websocket.Accept(w, r, nil)
		if err != nil {
			b.mu.Lock()
			s.claimed = false
			b.mu.Unlock()
			return
		}
		defer guest.CloseNow()
		guest.SetReadLimit(256 << 10)
		select {
		case s.guest <- guest:
			<-s.done
		case <-s.done:
		}
		return
	}
	if s != nil {
		b.mu.Unlock()
		w.WriteHeader(409)
		return
	}
	if len(b.hosts) >= b.capacity {
		b.mu.Unlock()
		w.WriteHeader(503)
		return
	}
	s = &slot{proof: r.Header.Get("X-Link-Proof"), guest: make(chan *websocket.Conn), done: make(chan struct{})}
	b.hosts[id] = s
	b.mu.Unlock()
	defer func() {
		b.mu.Lock()
		delete(b.hosts, id)
		close(s.done)
		b.mu.Unlock()
	}()
	conn, err := websocket.Accept(w, r, nil)
	if err != nil {
		return
	}
	defer conn.CloseNow()
	conn.SetReadLimit(256 << 10)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() {
		ticker := time.NewTicker(18 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-ticker.C:
				ping, stop := context.WithTimeout(ctx, 10*time.Second)
				err := conn.Ping(ping)
				stop()
				if err != nil {
					cancel()
					return
				}
			case <-ctx.Done():
				return
			}
		}
	}()
	ready := make(chan *websocket.Conn, 1)
	go func() {
		defer cancel()
		kind, first, err := conn.Reader(ctx)
		if err != nil || kind != websocket.MessageBinary {
			return
		}
		select {
		case target := <-ready:
			pipe(ctx, conn, target, first)
		case <-ctx.Done():
		}
	}()
	select {
	case guest := <-s.guest:
		ready <- guest
		go func() { defer cancel(); pipe(ctx, guest, conn, nil) }()
		<-ctx.Done()
	case <-ctx.Done():
	}
}

func pipe(ctx context.Context, from, to *websocket.Conn, message io.Reader) {
	var buf bytes.Buffer
	for {
		if message == nil {
			kind, reader, err := from.Reader(ctx)
			if err != nil || kind != websocket.MessageBinary {
				return
			}
			message = reader
		}
		buf.Reset()
		if _, err := buf.ReadFrom(message); err != nil || to.Write(ctx, websocket.MessageBinary, buf.Bytes()) != nil {
			return
		}
		message = nil
	}
}
