package main

import (
	"bytes"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"errors"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
)

func relayRoots(host string, data []byte) (*x509.CertPool, error) {
	data = bytes.TrimSpace(data)
	block, rest := pem.Decode(data)
	if len(data) > 8192 || !bytes.HasPrefix(data, []byte("-----BEGIN CERTIFICATE-----")) || bytes.Count(data, []byte("-----BEGIN")) != 1 || block == nil || block.Type != "CERTIFICATE" || len(block.Headers) != 0 || len(bytes.TrimSpace(rest)) != 0 {
		return nil, errors.New("请选择只含一张中继公钥证书的 PEM 文件")
	}
	leaf, err := x509.ParseCertificate(block.Bytes)
	if err != nil || leaf.IsCA {
		return nil, errors.New("请仅指定中继服务器证书")
	}
	if leaf.VerifyHostname(host) != nil {
		return nil, nil
	}
	roots := x509.NewCertPool()
	roots.AddCert(leaf)
	if _, err := leaf.Verify(x509.VerifyOptions{Roots: roots, DNSName: host}); err != nil {
		return nil, errors.New("中继证书无效，请检查有效期和证书用途")
	}
	return roots, nil
}

func relayPool(relay string, data []byte) (*x509.CertPool, error) {
	u, err := url.Parse(relay)
	if err != nil || u.Scheme != "wss" {
		return nil, errors.New("中继证书仅用于 WSS 连接")
	}
	pool, err := relayRoots(u.Hostname(), data)
	if err == nil && pool == nil {
		return nil, errors.New("中继证书与地址不匹配")
	}
	return pool, err
}

func (s state) relayClient() (*http.Client, error) {
	client := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	if len(s.RelayCert) > 0 {
		pool, err := relayPool(s.Relay, s.RelayCert)
		if err != nil {
			return nil, err
		}
		transport := http.DefaultTransport.(*http.Transport).Clone()
		transport.TLSClientConfig = &tls.Config{RootCAs: pool, MinVersion: tls.VersionTLS13}
		client.Transport = transport
	}
	return client, nil
}

func bundledCertificate(dir, relay string) []byte {
	path := filepath.Join(dir, "bin", "relay.pem")
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Size() > 8192 {
		return nil
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return nil
	}
	if _, err := relayPool(relay, data); err != nil {
		return nil
	}
	return data
}

func legacyCertificate(path, relay string) []byte {
	if !strings.HasPrefix(relay, "wss://") {
		return nil
	}
	if dir := os.Getenv("LINK_BUNDLE"); filepath.IsAbs(dir) {
		if data := bundledCertificate(dir, relay); len(data) > 0 {
			return data
		}
	}
	config := filepath.Dir(filepath.Dir(filepath.Dir(path)))
	var saved struct {
		Plugins []struct {
			Spec string
			Off  bool
		}
	}
	b, err := os.ReadFile(filepath.Join(config, "plugins.json"))
	if err != nil || json.Unmarshal(b, &saved) != nil {
		return nil
	}
	var found []byte
	for _, item := range saved.Plugins {
		dir := item.Spec
		if !item.Off || !filepath.IsAbs(dir) || strings.HasPrefix(dir, `\\`) {
			continue
		}
		var pkg struct{ Name string }
		manifest, err := os.ReadFile(filepath.Join(dir, "package.json"))
		if err != nil || json.Unmarshal(manifest, &pkg) != nil || pkg.Name != "oerroot-magpie-link" {
			continue
		}
		if data := bundledCertificate(dir, relay); len(data) > 0 {
			if found != nil && !bytes.Equal(data, found) {
				return nil
			}
			found = data
		}
	}
	return found
}

func loadDevice(path string) (state, error) {
	s, err := load(path)
	if err != nil || s.Role == "" || len(s.RelayCert) > 0 {
		return s, err
	}
	if data := legacyCertificate(path, s.Relay); len(data) > 0 {
		s.RelayCert = data
		if err = save(path, s); err != nil {
			return state{}, err
		}
	}
	return s, nil
}
