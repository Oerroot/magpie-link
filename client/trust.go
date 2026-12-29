package main

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"net/http"
	"net/url"
	"strings"
	"time"
)

func digest(b []byte) string {
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}

func relayPin(data []byte) string {
	block, _ := pem.Decode(data)
	if block == nil || block.Type != "CERTIFICATE" {
		return ""
	}
	leaf, err := x509.ParseCertificate(block.Bytes)
	if err != nil || leaf.IsCA {
		return ""
	}
	return digest(leaf.RawSubjectPublicKeyInfo)
}

func (s state) lookup() string {
	return digest([]byte("magpie-link/lookup/v1\x00" + s.Channel))
}

func (s state) assertion(pin string) []byte {
	return []byte("magpie-link/relay/v1\x00" + s.Channel + "\x00" + s.Relay + "\x00" + pin)
}

func (s state) proof() string {
	pin := relayPin(s.RelayCert)
	if s.Role != office || pin == "" || len(s.Private) != ed25519.PrivateKeySize {
		return ""
	}
	return s.lookup() + base64.RawURLEncoding.EncodeToString(ed25519.Sign(s.Private, s.assertion(pin)))
}

func (s state) verifiesProof(proof, pin string) bool {
	if s.Role != home || s.Secret != "" || !validID(s.Channel) || !validID(pin) {
		return false
	}
	peer, err := x509.ParseCertificate(s.Peer)
	if err != nil || peer.VerifyHostname("office.link.invalid") != nil || time.Now().Before(peer.NotBefore) || time.Now().After(peer.NotAfter) {
		return false
	}
	key, ok := peer.PublicKey.(ed25519.PublicKey)
	sig, err := base64.RawURLEncoding.DecodeString(proof)
	return ok && err == nil && ed25519.Verify(key, s.assertion(pin), sig)
}

func relayURL(relay, path string) string {
	return "https" + strings.TrimSuffix(strings.TrimPrefix(relay, "wss"), "/ws") + path
}

func candidate(ctx context.Context, relay string) ([]byte, error) {
	if validateRelay(relay) != nil || !strings.HasPrefix(relay, "wss://") {
		return nil, errors.New("中继地址无效")
	}
	req, err := http.NewRequestWithContext(ctx, "GET", relayURL(relay, "/healthz"), nil)
	if err != nil {
		return nil, err
	}
	tr := http.DefaultTransport.(*http.Transport).Clone()
	tr.TLSClientConfig = &tls.Config{RootCAs: x509.NewCertPool(), MinVersion: tls.VersionTLS13}
	res, err := tr.RoundTrip(req)
	if res != nil {
		res.Body.Close()
	}
	var failed *tls.CertificateVerificationError
	if !errors.As(err, &failed) || len(failed.UnverifiedCertificates) != 1 {
		return nil, errors.New("未取得中继身份，请检查网络和中继地址")
	}
	leaf := failed.UnverifiedCertificates[0]
	if !bytes.Equal(leaf.RawIssuer, leaf.RawSubject) || leaf.CheckSignature(leaf.SignatureAlgorithm, leaf.RawTBSCertificate, leaf.Signature) != nil {
		return nil, errors.New("中继签名无效")
	}
	data := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: leaf.Raw})
	if _, err = relayPool(relay, data); err != nil {
		return nil, err
	}
	return data, nil
}

func (s state) peerProof(ctx context.Context, data []byte) bool {
	if s.Role != home || s.Secret != "" || len(s.Peer) == 0 || !validID(s.Channel) {
		return false
	}
	client, err := (state{Relay: s.Relay, RelayCert: data}).relayClient()
	if err != nil {
		return false
	}
	defer client.CloseIdleConnections()
	req, err := http.NewRequestWithContext(ctx, "GET", relayURL(s.Relay, "/proof"), nil)
	if err != nil {
		return false
	}
	req.Header.Set("X-Link-Lookup", s.lookup())
	res, err := client.Do(req)
	if err != nil {
		return false
	}
	defer res.Body.Close()
	return res.StatusCode == 204 && s.verifiesProof(res.Header.Get("X-Link-Proof"), relayPin(data))
}

func (d *device) recoverRelay(run context.Context, s state) string {
	ctx, cancel := context.WithTimeout(run, 9*time.Second)
	defer cancel()
	pin := relayPin(s.RelayCert)
	if len(s.RelayCert) > 0 && pin == "" || pin == "" && (s.Role != home || len(s.Peer) == 0 || s.Secret != "") {
		return "certificate"
	}
	data, err := candidate(ctx, s.Relay)
	if err != nil {
		return "certificate"
	}
	if pin != "" {
		if pin != relayPin(data) || bytes.Equal(data, s.RelayCert) {
			return "certificate"
		}
	} else if !s.peerProof(ctx, data) {
		return "unconfirmed"
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.run != run {
		return "offline"
	}
	next := d.s
	if next.Channel != s.Channel || next.Relay != s.Relay || !bytes.Equal(next.RelayCert, s.RelayCert) || ctx.Err() != nil {
		return "offline"
	}
	next.RelayCert = data
	if d.commitLocked(next) != nil {
		return "storage"
	}
	return "connecting"
}

type relayCode struct {
	Relay, Token, Pin string
}

func decodeCode(raw string) (relayCode, []byte, error) {
	var v relayCode
	raw = strings.TrimSpace(raw)
	data, err := base64.RawURLEncoding.DecodeString(strings.TrimPrefix(raw, "MLR1."))
	if !strings.HasPrefix(raw, "MLR1.") || len(raw) > 4096 || err != nil || json.Unmarshal(data, &v) != nil || !validID(v.Pin) || len(v.Token) < 32 || strings.ContainsAny(v.Token, " \r\n\t") || validateRelay(v.Relay) != nil {
		return v, nil, errors.New("请粘贴完整的中继连接码")
	}
	u, _ := url.Parse(v.Relay)
	if u.Scheme != "wss" {
		return v, nil, errors.New("连接码需要加密中继")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	cert, err := candidate(ctx, v.Relay)
	if err != nil {
		return v, nil, err
	}
	if relayPin(cert) != v.Pin {
		return v, nil, errors.New("中继身份与连接码不一致")
	}
	return v, cert, nil
}
