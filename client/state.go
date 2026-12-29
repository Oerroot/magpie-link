package main

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"math/big"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const office = "office"
const home = "home"

type invitation struct {
	Relay       string
	Channel     string
	Secret      string
	Certificate []byte
	RelayCert   []byte `json:",omitempty"`
	Expires     int64
}

type state struct {
	Role          string
	Pending       *destination `json:",omitempty"`
	RelayCert     []byte       `json:",omitempty"`
	Relay         string
	Token         string
	Channel       string
	Secret        string
	Expires       int64
	Cert          []byte
	Private       []byte
	Peer          []byte
	Key           string
	KeyID         string
	Provider      string
	Bound         bool
	Paused        bool
	PolicyPending bool
	Models        []string
	Daily         int64
	Quotas        bool
	Awake         bool
}

func randomID() string {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return hex.EncodeToString(b)
}

func identity(role string) (state, error) {
	s := state{Role: role, Key: "ml_" + randomID()}
	pub, key, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return state{}, err
	}
	t := x509.Certificate{SerialNumber: big.NewInt(1), DNSNames: []string{role + ".link.invalid"}, NotBefore: time.Now().Add(-5 * time.Minute), NotAfter: time.Now().AddDate(5, 0, 0), KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth, x509.ExtKeyUsageClientAuth}}
	s.Cert, err = x509.CreateCertificate(rand.Reader, &t, &t, pub, key)
	s.Private = key
	return s, err
}

func validateRelay(raw string) error {
	u, err := url.Parse(raw)
	if err != nil || u.Hostname() == "" || u.User != nil || u.Opaque != "" || u.ForceQuery || u.RawPath != "" || strings.Contains(raw, "#") || u.RawQuery != "" || u.Fragment != "" || u.Path != "/ws" || !(u.Scheme == "wss" || u.Scheme == "ws" && u.Hostname() == "127.0.0.1") {
		return errors.New("请填写 wss://地址:端口/ws，本机测试可使用 ws://127.0.0.1:端口/ws")
	}
	return nil
}

func (s state) invite() string {
	if s.Role != office || s.Secret == "" || time.Now().Unix() >= s.Expires {
		return ""
	}
	b, _ := json.Marshal(invitation{Relay: s.Relay, Channel: s.Channel, Secret: s.Secret, Certificate: s.Cert, RelayCert: s.RelayCert, Expires: s.Expires})
	return "ML1." + base64.RawURLEncoding.EncodeToString(b)
}

func (s state) exportInvite(dir string) (any, error) {
	invite := s.invite()
	if invite == "" {
		return nil, errors.New("邀请已失效")
	}
	fail := errors.New("保存失败，请检查下载目录或使用复制邀请")
	f, err := os.CreateTemp(dir, "Magpie-Link-*.txt")
	if err != nil {
		return nil, fail
	}
	_, writeErr := f.WriteString(invite)
	if closeErr := f.Close(); writeErr != nil || closeErr != nil {
		os.Remove(f.Name())
		return nil, fail
	}
	return map[string]string{"path": f.Name()}, nil
}

func join(raw string) (state, error) {
	raw = strings.TrimSpace(raw)
	b, err := base64.RawURLEncoding.DecodeString(strings.TrimPrefix(raw, "ML1."))
	var i invitation
	if !strings.HasPrefix(raw, "ML1.") || err != nil || json.Unmarshal(b, &i) != nil || !validID(i.Secret) || !validID(i.Channel) || validateRelay(i.Relay) != nil {
		return state{}, errors.New("邀请格式无效")
	}
	if time.Now().Unix() >= i.Expires {
		return state{}, errors.New("邀请已过期，请在共享端重新生成")
	}
	cert, err := x509.ParseCertificate(i.Certificate)
	if err != nil || cert.VerifyHostname("office.link.invalid") != nil || time.Now().After(cert.NotAfter) || time.Now().Before(cert.NotBefore) {
		return state{}, errors.New("邀请中的设备证书无效")
	}
	if len(i.RelayCert) > 0 {
		if _, err := relayPool(i.Relay, i.RelayCert); err != nil {
			return state{}, err
		}
	}
	s, err := identity(home)
	s.RelayCert = i.RelayCert
	s.Relay, s.Channel, s.Peer, s.Secret, s.Expires = i.Relay, i.Channel, i.Certificate, i.Secret, i.Expires
	s.Provider = "link-" + randomID()[:8]
	return s, err
}

func validID(value string) bool {
	if len(value) != 64 {
		return false
	}
	_, err := hex.DecodeString(value)
	return err == nil && value == strings.ToLower(value)
}

func (s state) tlsConfig() (*tls.Config, error) {
	if len(s.Private) != ed25519.PrivateKeySize {
		return nil, errors.New("设备身份无效")
	}
	cfg := &tls.Config{MinVersion: tls.VersionTLS13, NextProtos: []string{"h2"}, Certificates: []tls.Certificate{{Certificate: [][]byte{s.Cert}, PrivateKey: ed25519.PrivateKey(s.Private)}}, SessionTicketsDisabled: true}
	pool := x509.NewCertPool()
	if len(s.Peer) > 0 {
		cert, err := x509.ParseCertificate(s.Peer)
		if err != nil {
			return nil, err
		}
		pool.AddCert(cert)
		cfg.VerifyConnection = func(cs tls.ConnectionState) error {
			if len(cs.PeerCertificates) != 1 || !bytes.Equal(s.Peer, cs.PeerCertificates[0].Raw) {
				return errors.New("设备身份不匹配")
			}
			return nil
		}
	}
	if s.Role == home {
		cfg.RootCAs = pool
		cfg.ServerName = "office.link.invalid"
	} else {
		cfg.ClientAuth = tls.RequireAnyClientCert
		if len(s.Peer) > 0 {
			cfg.ClientCAs = pool
			cfg.ClientAuth = tls.RequireAndVerifyClientCert
		}
	}
	return cfg, nil
}

func save(path string, s state) error {
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		return err
	}
	data, err := json.Marshal(s)
	if err != nil {
		return err
	}
	sealed, err := protect(data)
	if err != nil {
		return err
	}
	file, err := os.CreateTemp(filepath.Dir(path), ".device-*")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	_, err = file.Write(sealed)
	if err == nil {
		err = file.Sync()
	}
	closeErr := file.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	return os.Rename(file.Name(), path)
}

func load(path string) (state, error) {
	var s state
	b, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return s, nil
	}
	if err != nil {
		return s, err
	}
	b, err = unprotect(b)
	if err != nil {
		return s, err
	}
	err = json.Unmarshal(b, &s)
	return s, err
}
