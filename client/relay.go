package main

import (
	"crypto/tls"
	"crypto/x509"
	"encoding/pem"
	"errors"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
)

func setRelayTrust(client *http.Client, relay string) error {
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	data, err := os.ReadFile(filepath.Join(filepath.Dir(exe), "relay.pem"))
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	u, err := url.Parse(relay)
	if err != nil {
		return err
	}
	pool, err := relayRoots(u.Hostname(), data)
	if err != nil || pool == nil {
		return err
	}
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.TLSClientConfig = &tls.Config{RootCAs: pool, MinVersion: tls.VersionTLS13}
	client.Transport = transport
	return nil
}

func relayRoots(host string, data []byte) (*x509.CertPool, error) {
	block, _ := pem.Decode(data)
	if block == nil || block.Type != "CERTIFICATE" {
		return nil, errors.New("中继证书格式错误")
	}
	leaf, err := x509.ParseCertificate(block.Bytes)
	if err != nil {
		return nil, err
	}
	if leaf.IsCA {
		return nil, errors.New("请仅指定中继服务器证书")
	}
	if leaf.VerifyHostname(host) != nil {
		return nil, nil
	}
	roots := x509.NewCertPool()
	roots.AddCert(leaf)
	return roots, nil
}
