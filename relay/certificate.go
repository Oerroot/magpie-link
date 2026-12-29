package main

import (
	"bytes"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"math/big"
	"net"
	"path/filepath"
	"sync"
	"time"
)

type credentials struct {
	mu   sync.Mutex
	pair *tls.Certificate
}

func readPair(dir string) (*tls.Certificate, error) {
	pair, err := tls.LoadX509KeyPair(filepath.Join(dir, "relay.pem"), filepath.Join(dir, "relay.key"))
	if err != nil {
		return nil, err
	}
	pair.Leaf, err = x509.ParseCertificate(pair.Certificate[0])
	return &pair, err
}

func managed(pair *tls.Certificate) bool {
	c := pair.Leaf
	return len(pair.Certificate) == 1 && !c.IsCA && bytes.Equal(c.RawSubject, c.RawIssuer) && c.CheckSignature(c.SignatureAlgorithm, c.RawTBSCertificate, c.Signature) == nil
}

func (c *credentials) current(now time.Time) (*tls.Certificate, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	old := c.pair.Leaf
	if old.NotAfter.After(now.Add(30*24*time.Hour)) || !managed(c.pair) {
		return c.pair, nil
	}
	serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 128))
	if err != nil {
		return nil, err
	}
	template := &x509.Certificate{SerialNumber: serial, Subject: old.Subject, IPAddresses: old.IPAddresses, DNSNames: old.DNSNames, NotBefore: now.Add(-5 * time.Minute), NotAfter: now.AddDate(2, 0, 0), KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}, BasicConstraintsValid: true}
	der, err := x509.CreateCertificate(rand.Reader, template, template, old.PublicKey, c.pair.PrivateKey)
	if err != nil {
		return nil, err
	}
	leaf, err := x509.ParseCertificate(der)
	if err != nil {
		return nil, err
	}
	c.pair = &tls.Certificate{Certificate: [][]byte{der}, PrivateKey: c.pair.PrivateKey, Leaf: leaf}
	return c.pair, nil
}

func (c *credentials) get(*tls.ClientHelloInfo) (*tls.Certificate, error) {
	return c.current(time.Now())
}

func connectionCode(pair *tls.Certificate, addr, token string) (string, error) {
	_, port, err := net.SplitHostPort(addr)
	if err != nil || !managed(pair) || len(pair.Leaf.IPAddresses) != 1 || port == "" || len(token) < 32 {
		return "", errors.New("请检查独立端口、IP 证书与接入凭据")
	}
	sum := sha256.Sum256(pair.Leaf.RawSubjectPublicKeyInfo)
	b, err := json.Marshal(map[string]string{"Relay": "wss://" + net.JoinHostPort(pair.Leaf.IPAddresses[0].String(), port) + "/ws", "Token": token, "Pin": hex.EncodeToString(sum[:])})
	if err != nil {
		return "", err
	}
	return "MLR1." + base64.RawURLEncoding.EncodeToString(b), nil
}
