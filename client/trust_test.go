package main

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
	"time"
)

func pairedRelay(t *testing.T) (state, state) {
	t.Helper()
	relay, token, cert := privateRelay(t)
	a, err := identity(office)
	if err != nil {
		t.Fatal(err)
	}
	b, err := identity(home)
	if err != nil {
		t.Fatal(err)
	}
	a.Relay, a.Token, a.RelayCert, a.Channel, a.Peer = relay, token, cert, randomID(), b.Cert
	a.Models = []string{"group/main"}
	a.KeyID = randomID()
	b.Relay, b.Channel, b.Peer, b.Provider, b.Bound = relay, a.Channel, a.Cert, "legacy-provider", true
	return a, b
}

func TestMissingBundleAndMove(t *testing.T) {
	share, guest := pairedRelay(t)
	a := launch(t, share, "")
	until(t, func() bool { return a.status().(map[string]any)["phase"] == "waiting" })
	b := launch(t, guest, "")
	until(t, func() bool { return b.status().(map[string]any)["phase"] == "online" })
	stored, err := loadDevice(b.path)
	guest.RelayCert = share.RelayCert
	if err != nil || !reflect.DeepEqual(stored, guest) {
		t.Fatal("pair not preserved", err)
	}
	relay, token, cert := privateRelay(t)
	code := func(pin string) string {
		data, _ := json.Marshal(relayCode{relay, token, pin})
		return "MLR1." + base64.RawURLEncoding.EncodeToString(data)
	}
	if _, err := a.runCommand(command{Action: "move", Code: code(randomID())}); err == nil || a.snapshot().Relay != share.Relay {
		t.Fatal("wrong pin accepted")
	}
	if _, err := a.runCommand(command{Action: "move", Code: code(relayPin(cert))}); err != nil {
		t.Fatal(err)
	}
	until(t, func() bool { return b.snapshot().Relay == relay && b.status().(map[string]any)["phase"] == "online" })
	share.Relay, share.Token, share.RelayCert = relay, token, cert
	guest.Relay, guest.RelayCert = relay, cert
	if !reflect.DeepEqual(a.snapshot(), share) || !reflect.DeepEqual(b.snapshot(), guest) {
		t.Fatal("move changed pair")
	}
}

func TestRecoveryProofBinding(t *testing.T) {
	a, b := pairedRelay(t)
	proof, pin := a.proof()[64:], relayPin(a.RelayCert)
	if !b.verifiesProof(proof, pin) || b.verifiesProof(proof, randomID()) || b.verifiesProof(proof[1:], pin) {
		t.Fatal("proof verification")
	}
	other := b
	other.Channel = randomID()
	if other.verifiesProof(proof, pin) {
		t.Fatal("wrong channel")
	}
	other = b
	other.Relay = "wss://different.invalid/ws"
	if other.verifiesProof(proof, pin) {
		t.Fatal("wrong address")
	}
	other = b
	other.Peer = b.Cert
	if other.verifiesProof(proof, pin) {
		t.Fatal("wrong peer")
	}
	impostor, _ := identity(office)
	impostor.Relay, impostor.RelayCert, impostor.Token, impostor.Channel = a.Relay, a.RelayCert, a.Token, a.Channel
	fake := launch(t, impostor, "")
	until(t, func() bool { return fake.status().(map[string]any)["phase"] == "waiting" })
	d := launch(t, b, "")
	until(t, func() bool { return d.status().(map[string]any)["phase"] == "unconfirmed" })
	if !reflect.DeepEqual(d.snapshot(), b) {
		t.Fatal("adopted unauthenticated cert")
	}
}

func TestRenewalTrust(t *testing.T) {
	pub, key, _ := ed25519.GenerateKey(rand.Reader)
	issue := func(serial int64, expiry time.Time) []byte {
		leaf := &x509.Certificate{SerialNumber: big.NewInt(serial), IPAddresses: []net.IP{net.ParseIP("127.0.0.1")}, NotBefore: time.Now().Add(-2 * time.Hour), NotAfter: expiry, KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}}
		der, err := x509.CreateCertificate(rand.Reader, leaf, leaf, pub, key)
		if err != nil {
			t.Fatal(err)
		}
		return der
	}
	current := issue(2, time.Now().Add(time.Hour))
	server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { t.Error("unexpected HTTP request") }))
	server.TLS = &tls.Config{Certificates: []tls.Certificate{{Certificate: [][]byte{current}, PrivateKey: key}}}
	server.StartTLS()
	defer server.Close()
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	a, b := pairedRelay(t)
	for _, s := range []state{a, b} {
		s.Relay = "wss" + strings.TrimPrefix(server.URL, "https") + "/ws"
		s.RelayCert = a.RelayCert
		d := &device{s: s, run: ctx, path: t.TempDir() + "/device"}
		if d.recoverRelay(ctx, s) != "certificate" {
			t.Fatal("changed key")
		}
		s.RelayCert = pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: issue(1, time.Now().Add(-time.Hour))})
		d.s = s
		if d.recoverRelay(ctx, s) != "connecting" {
			t.Fatal("renewal")
		}
		block, _ := pem.Decode(d.s.RelayCert)
		if !bytes.Equal(block.Bytes, current) {
			t.Fatal("renewal not saved")
		}
	}
}
