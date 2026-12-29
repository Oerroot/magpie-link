package main

import (
	"crypto/x509"
	"encoding/pem"

	"testing"
)

func TestRelayTrustScope(t *testing.T) {
	s, err := identity(office)
	if err != nil {
		t.Fatal(err)
	}
	cert, err := x509.ParseCertificate(s.Cert)
	if err != nil {
		t.Fatal(err)
	}
	data := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: cert.Raw})
	pool, err := relayRoots("office.link.invalid", data)
	if err != nil || pool == nil {
		t.Fatal("missing trust", err)
	}
	if _, err := cert.Verify(x509.VerifyOptions{Roots: pool, DNSName: "office.link.invalid"}); err != nil {
		t.Fatal(err)
	}
	if unrelated, err := relayRoots("example.invalid", data); unrelated != nil || err != nil {
		t.Fatal("unexpected trust for unrelated name")
	}
}
