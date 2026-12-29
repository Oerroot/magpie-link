package main

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"math/big"
	"net"
	"strings"
	"testing"
	"time"
)

func TestManagedCertificate(t *testing.T) {
	now := time.Now()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	template := &x509.Certificate{SerialNumber: big.NewInt(1), IPAddresses: []net.IP{net.ParseIP("192.0.2.1")}, NotBefore: now.Add(-time.Hour), NotAfter: now.Add(365 * 24 * time.Hour)}
	der, err := x509.CreateCertificate(rand.Reader, template, template, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	leaf, _ := x509.ParseCertificate(der)
	original := &tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key, Leaf: leaf}
	c := &credentials{pair: original}
	if p, err := c.current(now); err != nil || p != original {
		t.Fatal("premature replacement", err)
	}
	renewed, err := c.current(leaf.NotAfter.Add(-time.Hour))
	if err != nil || renewed == original || !managed(renewed) || renewed.Leaf.VerifyHostname("192.0.2.1") != nil || !renewed.Leaf.NotAfter.After(leaf.NotAfter) || !bytes.Equal(leaf.RawSubjectPublicKeyInfo, renewed.Leaf.RawSubjectPublicKeyInfo) {
		t.Fatal("renewal", err)
	}
	token := strings.Repeat("a", 64)
	code, err := connectionCode(original, ":8443", token)
	b, _ := base64.RawURLEncoding.DecodeString(strings.TrimPrefix(code, "MLR1."))
	var fields map[string]string
	after, _ := connectionCode(renewed, ":8443", token)
	if err != nil || code != after || json.Unmarshal(b, &fields) != nil || len(fields) != 3 || fields["Token"] != token || fields["Relay"] != "wss://192.0.2.1:8443/ws" || len(fields["Pin"]) != 64 {
		t.Fatal("invalid code")
	}
}
