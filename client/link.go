package main

import (
	"bytes"
	"context"
	"crypto/subtle"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"sync"
	"time"

	"github.com/coder/websocket"
)

type device struct {
	control            sync.Mutex
	transfer           *transfer
	notice             string
	mu                 sync.Mutex
	path, gateway, api string
	cli                func(string, ...string) (string, error)
	s                  state
	stop               context.CancelFunc
	run                context.Context
	remote             *http.ClientConn
	catalogRevision    uint64
	phase              string
	latency            int64
	busy               int
}

func (d *device) commitLocked(next state) error {
	if err := save(d.path, next); err != nil {
		return errors.New("设备状态保存失败")
	}
	d.s = next
	return nil
}

func (d *device) restartLocked() {
	if d.stop != nil {
		d.stop()
	}
	d.remote = nil
	d.latency = 0
	d.phase = "idle"
	d.run, d.stop = context.WithCancel(context.Background())
	if d.s.Role == "" {
		return
	}
	if d.s.Paused {
		d.phase = "paused"
		return
	}
	if d.s.Role == office && d.s.Awake {
		go d.keepAwake(d.run)
	}
	d.phase = "connecting"
	go d.loop(d.run)
}

func (d *device) setPhase(ctx context.Context, phase string) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.run == ctx {
		d.phase = phase
	}
}

func (d *device) loop(ctx context.Context) {
	delay := time.Second
	tryNew := true
	for ctx.Err() == nil {
		d.mu.Lock()
		s := d.s
		d.mu.Unlock()
		if s.Secret != "" && time.Now().Unix() >= s.Expires {
			d.setPhase(ctx, "expired")
			return
		}
		start := time.Now()
		if s.Role == home && s.Pending != nil {
			if tryNew {
				s.Relay, s.RelayCert = s.Pending.Relay, s.Pending.Cert
			}
			tryNew = !tryNew
		}
		reason := d.connect(ctx, s)
		d.mu.Lock()
		if d.run != ctx {
			d.mu.Unlock()
			return
		}
		d.remote = nil
		d.notice = ""
		d.latency = 0
		d.phase = reason
		d.mu.Unlock()
		if reason == "connecting" {
			delay = time.Second
			continue
		}
		if time.Since(start) > 20*time.Second {
			delay = time.Second
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(delay):
		}
		delay = min(delay*2, 15*time.Second)
	}
}

func (d *device) connect(ctx context.Context, s state) string {
	h := http.Header{}
	h.Set("X-Link-Role", s.Role)
	h.Set("X-Link-Channel", s.Channel)
	if s.Role == office {
		h.Set("Authorization", "Bearer "+s.Token)
		if proof := s.proof(); proof != "" {
			h.Set("X-Link-Proof", proof)
		}
	}
	dial, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	client, err := s.relayClient()
	if err != nil {
		return d.recoverRelay(ctx, s)
	}
	ws, res, err := websocket.Dial(dial, s.Relay, &websocket.DialOptions{HTTPHeader: h, HTTPClient: client})
	if err != nil {
		var trust x509.UnknownAuthorityError
		var cert *tls.CertificateVerificationError
		if errors.As(err, &trust) || errors.As(err, &cert) {
			return d.recoverRelay(ctx, s)
		}
		if res != nil {
			if res.StatusCode == 403 {
				return "denied"
			}
			if res.StatusCode == 404 && s.Role == home {
				return "offline"
			}
		}
		return "relay"
	}
	defer ws.CloseNow()
	cfg, err := s.tlsConfig()
	if err != nil {
		return "identity"
	}
	raw := websocket.NetConn(ctx, ws, websocket.MessageBinary)
	ws.SetReadLimit(256 << 10)
	if s.Role == office {
		d.setPhase(ctx, "waiting")
		return d.serve(ctx, s, cfg, raw)
	}
	return d.call(ctx, s, cfg, raw)
}

type singleListener struct {
	net.Conn
	taken bool
	done  chan struct{}
	once  sync.Once
}

func (l *singleListener) Accept() (net.Conn, error) {
	if !l.taken {
		l.taken = true
		return l.Conn, nil
	}
	<-l.done
	return nil, net.ErrClosed
}
func (l *singleListener) Close() error   { l.once.Do(func() { close(l.done) }); return nil }
func (l *singleListener) Addr() net.Addr { return l.LocalAddr() }

func (d *device) serve(ctx context.Context, s state, cfg *tls.Config, raw net.Conn) string {
	if s.Secret != "" {
		raw.SetReadDeadline(time.Unix(s.Expires, 0))
	}
	cfg.GetConfigForClient = func(*tls.ClientHelloInfo) (*tls.Config, error) {
		return nil, raw.SetDeadline(time.Now().Add(12 * time.Second))
	}
	conn := tls.Server(raw, cfg)
	if err := conn.HandshakeContext(ctx); err != nil {
		return "offline"
	}
	raw.SetDeadline(time.Time{})
	peer := conn.ConnectionState().PeerCertificates[0]
	if peer.VerifyHostname("home.link.invalid") != nil || time.Now().After(peer.NotAfter) || time.Now().Before(peer.NotBefore) {
		return "identity"
	}
	listener := &singleListener{Conn: conn, done: make(chan struct{})}
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		d.mu.Lock()
		if d.run != ctx || d.s.Paused {
			d.mu.Unlock()
			w.WriteHeader(403)
			return
		}
		if len(d.s.Peer) == 0 && r.URL.Path == "/link" && r.Method == "POST" && d.s.Secret != "" && time.Now().Unix() < d.s.Expires && same(r.Header.Get("X-Link-Invite"), d.s.Secret) {
			next := d.s
			next.Secret = ""
			next.Expires = 0
			next.Peer = peer.Raw
			if d.commitLocked(next) != nil {
				d.mu.Unlock()
				w.WriteHeader(500)
				return
			}
		}
		allowed := bytes.Equal(d.s.Peer, peer.Raw)
		if allowed {
			d.phase = "online"
			if r.URL.Path == "/link" && r.Method == "POST" {
				d.acceptMoveLocked(w, r)
			}
		}
		d.mu.Unlock()
		if !allowed {
			w.WriteHeader(403)
			return
		}
		if r.URL.Path == "/link" && r.Method == "POST" {
			if ctx.Err() != nil {
				w.WriteHeader(503)
				return
			}
			w.WriteHeader(204)
			return
		}
		d.forward(w, r, d.gateway, s, nil)
	}), BaseContext: func(net.Listener) context.Context { return ctx }, ConnState: func(_ net.Conn, st http.ConnState) {
		if st == http.StateClosed {
			listener.Close()
		}
	}, IdleTimeout: 45 * time.Second, HTTP2: &http.HTTP2Config{SendPingTimeout: 18 * time.Second, PingTimeout: 10 * time.Second}}
	defer srv.Close()
	srv.Serve(listener)
	return "offline"
}

func (d *device) call(ctx context.Context, s state, cfg *tls.Config, raw net.Conn) string {
	tr := &http.Transport{ForceAttemptHTTP2: true, TLSClientConfig: cfg, DialTLSContext: func(c context.Context, _, _ string) (net.Conn, error) {
		conn := tls.Client(raw, cfg)
		return conn, conn.HandshakeContext(c)
	}}
	ready, cancel := context.WithTimeout(ctx, 12*time.Second)
	cc, err := tr.NewClientConn(ready, "https", "office.link.invalid:443")
	cancel()
	if err != nil {
		return "identity"
	}
	defer cc.Close()
	readyID := ""
	for {
		begin := time.Now()
		check, finish := context.WithTimeout(ctx, 12*time.Second)
		req, _ := http.NewRequestWithContext(check, "POST", "https://office.link.invalid/link", nil)
		if s.Secret != "" {
			req.Header.Set("X-Link-Invite", s.Secret)
		}
		if readyID != "" {
			req.Header.Set("X-Link-Ready", readyID)
		}
		res, err := cc.RoundTrip(req)
		finish()
		if err != nil {
			return "offline"
		}
		res.Body.Close()
		if res.StatusCode != 204 {
			return "identity"
		}
		offer := res.Header.Get("X-Link-Move")
		var pending *destination
		if offer != "" && readyID == "" {
			pending, _ = stage(ctx, offer)
		}
		d.mu.Lock()
		if d.run != ctx {
			d.mu.Unlock()
			return "offline"
		}
		next := d.s
		readyID = ""
		if pending != nil && d.busy == 0 {
			readyID = digest([]byte(offer))
		}
		if next.Secret != "" || next.Pending != nil || readyID != "" {
			next.Secret, next.Expires = "", 0
			next.Relay, next.RelayCert = s.Relay, s.RelayCert
			next.Pending = nil
			if readyID != "" {
				next.Pending = pending
			}
			if d.commitLocked(next) != nil {
				d.mu.Unlock()
				return "storage"
			}
		}
		s = d.s
		d.latency = time.Since(begin).Milliseconds()
		d.remote = cc
		d.phase = "online"
		d.mu.Unlock()
		if readyID != "" {
			continue
		}
		select {
		case <-ctx.Done():
			return "offline"
		case <-time.After(5 * time.Second):
		}
	}
}

func same(x, y string) bool { return y != "" && subtle.ConstantTimeCompare([]byte(x), []byte(y)) == 1 }

func routes(r *http.Request) bool {
	if r.URL.RawPath != "" || r.URL.IsAbs() || r.Header.Get("Upgrade") != "" {
		return false
	}
	switch r.Method {
	case "GET":
		switch r.URL.Path {
		case "/v1/models", "/models", "/v1/magpie/limit", "/v1/magpie/quotas/cards", "/v1/codex/models":
			return true
		}
	case "POST":
		switch r.URL.Path {
		case "/v1/responses", "/v1/responses/compact", "/v1/chat/completions", "/v1/messages", "/v1/messages/count_tokens", "/v1/embeddings", "/v1/rerank", "/v1/images/generations", "/v1/images/edits", "/v1/audio/speech", "/v1/audio/transcriptions", "/v1/magpie/quotas/refresh":
			return true
		}
	}
	return false
}

func (d *device) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	d.mu.Lock()
	key, cc, role := d.s.Key, d.remote, d.s.Role
	d.mu.Unlock()
	if role != home || r.Header.Get("Origin") != "" || !(same(r.Header.Get("Authorization"), "Bearer "+key) || same(r.Header.Get("X-Api-Key"), key) || same(r.Header.Get("X-Goog-Api-Key"), key)) {
		w.WriteHeader(401)
		return
	}
	if cc == nil {
		http.Error(w, "共享端未连接", 503)
		return
	}
	d.forward(w, r, "https://office.link.invalid", state{}, cc)
}

type proxyBuffers struct{ sync.Pool }

func (p *proxyBuffers) Get() []byte  { return *p.Pool.Get().(*[]byte) }
func (p *proxyBuffers) Put(b []byte) { p.Pool.Put(&b) }

var transferBuffers = &proxyBuffers{sync.Pool{New: func() any { b := make([]byte, 32<<10); return &b }}}

func (d *device) forward(w http.ResponseWriter, r *http.Request, target string, share state, rt http.RoundTripper) {
	if !routes(r) {
		w.WriteHeader(403)
		return
	}
	d.mu.Lock()
	d.busy++
	d.mu.Unlock()
	defer func() { d.mu.Lock(); d.busy--; d.mu.Unlock() }()
	dest, _ := url.Parse(target)
	models := share.Role == office && (r.URL.Path == "/v1/models" || r.URL.Path == "/models")
	proxy := httputil.ReverseProxy{BufferPool: transferBuffers, Transport: rt, FlushInterval: -1, Rewrite: func(p *httputil.ProxyRequest) {
		p.SetURL(dest)
		p.Out.Host = dest.Host
		for _, h := range []string{"Authorization", "X-Api-Key", "X-Goog-Api-Key", "X-Link-Invite", "Cookie", "X-Magpie-Key", "Proxy-Authorization", "Via"} {
			p.Out.Header.Del(h)
		}
		if models {
			p.Out.Header.Set("Accept-Encoding", "identity")
			p.Out.Header.Del("If-None-Match")
			p.Out.Header.Del("If-Modified-Since")
		}
		if share.Key != "" {
			p.Out.Header.Set("Authorization", "Bearer "+share.Key)
			p.Out.Header.Set("Via", "1.1 magpie-device-link")
		}
	}, ModifyResponse: func(res *http.Response) error {
		res.Header.Del("Set-Cookie")
		if res.StatusCode >= 300 && res.StatusCode < 400 {
			return errors.New("gateway redirect")
		}
		if models && res.StatusCode == http.StatusOK {
			return d.addSharedModels(res, share.Models)
		}
		return nil
	}, ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
		http.Error(w, "设备连接中断或网关不可用", 502)
	}}
	proxy.ServeHTTP(w, r)
}
