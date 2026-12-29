package main

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/Oerroot/magpie-link/internal/broker"
)

func privateRelay(t *testing.T) (string, string, []byte) {
	t.Helper()
	pub, key, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	cert := &x509.Certificate{SerialNumber: big.NewInt(15), IPAddresses: []net.IP{net.ParseIP("127.0.0.1")}, NotBefore: time.Now().Add(-time.Minute), NotAfter: time.Now().Add(time.Hour), KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}}
	der, err := x509.CreateCertificate(rand.Reader, cert, cert, pub, key)
	if err != nil {
		t.Fatal(err)
	}
	token := randomID()
	server := httptest.NewUnstartedServer(broker.New(token, 4))
	server.TLS = &tls.Config{Certificates: []tls.Certificate{{Certificate: [][]byte{der}, PrivateKey: key}}}
	server.StartTLS()
	t.Cleanup(server.Close)
	return "wss" + strings.TrimPrefix(server.URL, "https") + "/ws", token, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
}

func TestRelayInvitation(t *testing.T) {
	relay, token, cert := privateRelay(t)
	a := &device{path: filepath.Join(t.TempDir(), "device")}
	var tokenName string
	a.cli = func(_ string, args ...string) (string, error) {
		if args[1] == "add" {
			tokenName = args[2]
		}
		return "123 " + tokenName, nil
	}
	result, err := a.create(command{Relay: relay, Token: token, RelayPEM: string(cert), Models: []string{"group/main"}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { a.mu.Lock(); a.stop(); a.mu.Unlock() })
	raw := result.(map[string]string)["invite"]
	s, err := join(raw)
	if err != nil || !bytes.Equal(s.RelayCert, cert) || s.Token != "" {
		t.Fatal("certificate handoff", err)
	}
	until(t, func() bool { return a.status().(map[string]any)["phase"] == "waiting" })
	b := launch(t, s, "")
	until(t, func() bool { return b.status().(map[string]any)["phase"] == "online" })
	if !a.status().(map[string]any)["paired"].(bool) {
		t.Fatal("not paired")
	}
	for _, d := range []*device{a, b} {
		old := d.snapshot()
		old.RelayCert = nil
		old.Paused = true
		old.Provider = "office-existing"
		old.Bound = true
		upgraded := migratePair(t, old, cert)
		if !bytes.Equal(upgraded.RelayCert, cert) {
			t.Fatal("missing migrated certificate")
		}
		upgraded.RelayCert = nil
		if !reflect.DeepEqual(upgraded, old) {
			t.Fatal("pair changed")
		}
	}
	a.mu.Lock()
	a.stop()
	a.mu.Unlock()
	b.mu.Lock()
	b.stop()
	b.mu.Unlock()
	first, second := a.snapshot(), b.snapshot()
	first.RelayCert = nil
	second.RelayCert = nil
	restored := launch(t, migratePair(t, first, cert), "")
	until(t, func() bool { return restored.status().(map[string]any)["phase"] == "waiting" })
	other := launch(t, migratePair(t, second, cert), "")
	until(t, func() bool { return other.status().(map[string]any)["phase"] == "online" })
	if other.snapshot().Secret != "" || !bytes.Equal(other.snapshot().Peer, first.Cert) {
		t.Fatal("re-pair required")
	}
}

func migratePair(t *testing.T, s state, cert []byte) state {
	t.Helper()
	root := t.TempDir()
	t.Setenv("LINK_BUNDLE", root)
	dir := filepath.Join(root, "legacy")
	if err := os.MkdirAll(filepath.Join(dir, "bin"), 0700); err != nil {
		t.Fatal(err)
	}
	spec, err := json.Marshal(dir)
	if err != nil {
		t.Fatal(err)
	}
	for path, text := range map[string]string{
		"plugins.json":         `{"plugins":[{"spec":` + string(spec) + `,"off":true}]}`,
		"legacy/package.json":  `{"name":"oerroot-magpie-link"}`,
		"legacy/bin/relay.pem": string(cert),
	} {
		if err := os.WriteFile(filepath.Join(root, path), []byte(text), 0600); err != nil {
			t.Fatal(err)
		}
	}
	path := filepath.Join(root, "plugin-data", "oerroot-magpie-link", "device.bin")
	if err := save(path, s); err != nil {
		t.Fatal(err)
	}
	if _, err := loadDevice(path); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(filepath.Join(dir, "bin", "relay.pem")); err != nil {
		t.Fatal(err)
	}
	before, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	out, err := loadDevice(path)
	if err != nil {
		t.Fatal(err)
	}
	after, err := os.ReadFile(path)
	if err != nil || !bytes.Equal(before, after) {
		t.Fatal("repeat migration")
	}
	return out
}

func TestRetryCatalogAfterUpgrade(t *testing.T) {
	var requests atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if requests.Add(1) == 1 {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		w.Write([]byte(`{"data":[{"id":"demo/model"}]}`))
	}))
	defer server.Close()
	path := filepath.Join(t.TempDir(), "plugin-data", "oerroot-magpie-link", "device.bin")
	d := &device{path: path, api: server.URL, remote: &http.ClientConn{}, s: state{Role: home, Provider: "link-existing", Key: "local", Bound: true}}
	saved := `{"providers":[{"id":"link-existing","preset":"remote-magpie","chat":"` + server.URL + `/v1","key":"local","models":["demo/model"]}]}`
	if err := os.WriteFile(d.providersPath(), []byte(saved), 0600); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	go d.autoBind(ctx)
	until(t, func() bool { d.mu.Lock(); defer d.mu.Unlock(); return d.catalogRevision == 1 })
	if requests.Load() != 2 || d.status().(map[string]any)["notice"] != "" {
		t.Fatal("catalog retry failed")
	}
}

func TestInvalidRelayTrust(t *testing.T) {
	relay, _, cert := privateRelay(t)
	if _, err := relayPool("wss://other.invalid/ws", cert); err == nil {
		t.Fatal("wrong host")
	}
	for _, b := range [][]byte{[]byte("invalid"), bytes.Repeat(cert, 2), append(bytes.Clone(cert), []byte("private data")...)} {
		if _, err := relayPool(relay, b); err == nil {
			t.Fatal("unexpected trust")
		}
	}
	s, err := identity(office)
	if err != nil {
		t.Fatal(err)
	}
	s.Relay, s.Secret, s.Channel, s.Expires = relay, randomID(), randomID(), time.Now().Unix()+60
	s.RelayCert = []byte("bad")
	if _, err := join(s.invite()); err == nil {
		t.Fatal("bad invite accepted")
	}
}
