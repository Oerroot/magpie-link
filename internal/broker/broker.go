package broker

import (
	"context"
	"crypto/subtle"
	"net/http"
	"regexp"
	"sync"
	"time"

	"github.com/coder/websocket"
)

type Broker struct {
	token string
	mu    sync.Mutex
	hosts map[string]*slot
	slots chan struct{}
}

type slot struct {
	host  *websocket.Conn
	guest chan *websocket.Conn
	done  chan struct{}
}

func New(token string, capacity int) *Broker {
	return &Broker{token: token, hosts: map[string]*slot{}, slots: make(chan struct{}, capacity)}
}

var idPattern = regexp.MustCompile("^[0-9a-f]{64}$")

func (b *Broker) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path == "/healthz" {
		w.WriteHeader(204)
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
	select {
	case b.slots <- struct{}{}:
		defer func() { <-b.slots }()
	default:
		w.WriteHeader(503)
		return
	}
	b.mu.Lock()
	s := b.hosts[id]
	if role == "home" {
		if s == nil {
			b.mu.Unlock()
			w.WriteHeader(404)
			return
		}
		delete(b.hosts, id)
	} else if s != nil {
		b.mu.Unlock()
		w.WriteHeader(409)
		return
	}
	b.mu.Unlock()
	conn, err := websocket.Accept(w, r, nil)
	if err != nil {
		if role == "home" {
			s.host.CloseNow()
		}
		return
	}
	defer conn.CloseNow()
	conn.SetReadLimit(256 << 10)
	if role == "home" {
		select {
		case s.guest <- conn:
			<-s.done
		case <-s.done:
		}
		return
	}
	s = &slot{host: conn, guest: make(chan *websocket.Conn), done: make(chan struct{})}
	defer close(s.done)
	b.mu.Lock()
	if b.hosts[id] != nil {
		b.mu.Unlock()
		return
	}
	b.hosts[id] = s
	b.mu.Unlock()
	defer func() {
		b.mu.Lock()
		if b.hosts[id] == s {
			delete(b.hosts, id)
		}
		b.mu.Unlock()
	}()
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
		typ, msg, err := conn.Read(ctx)
		if err != nil || typ != websocket.MessageBinary {
			return
		}
		select {
		case target := <-ready:
			if target.Write(ctx, typ, msg) == nil {
				pipe(ctx, conn, target)
			}
		case <-ctx.Done():
		}
	}()
	select {
	case guest := <-s.guest:
		ready <- guest
		go func() { defer cancel(); pipe(ctx, guest, conn) }()
		<-ctx.Done()
	case <-ctx.Done():
	}
}

func pipe(ctx context.Context, from, to *websocket.Conn) {
	for {
		kind, msg, err := from.Read(ctx)
		if err != nil || kind != websocket.MessageBinary || to.Write(ctx, kind, msg) != nil {
			return
		}
	}
}
