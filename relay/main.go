package main

import (
	"crypto/tls"
	"github.com/Oerroot/magpie-link/internal/broker"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"time"
)

func main() {
	token := os.Getenv("LINK_RELAY_TOKEN")
	if len(token) < 32 {
		log.Fatal("LINK_RELAY_TOKEN 至少 32 个字符")
	}
	addr := os.Getenv("LINK_LISTEN")
	if addr == "" {
		addr = "127.0.0.1:8787"
	}
	srv := http.Server{Addr: addr, Handler: broker.New(token, 64), ReadHeaderTimeout: 8 * time.Second, IdleTimeout: 60 * time.Second, MaxHeaderBytes: 8192}
	log.Printf("设备互联中继监听 %s", addr)
	if os.Getenv("LINK_TLS") == "1" {
		dir := os.Getenv("CREDENTIALS_DIRECTORY")
		if !filepath.IsAbs(dir) {
			log.Fatal("TLS 凭据目录未配置")
		}
		srv.TLSConfig = &tls.Config{MinVersion: tls.VersionTLS13}
		log.Fatal(srv.ListenAndServeTLS(filepath.Join(dir, "relay.pem"), filepath.Join(dir, "relay.key")))
	}
	host, _, err := net.SplitHostPort(addr)
	if err != nil || !net.ParseIP(host).IsLoopback() {
		log.Fatal("非回环地址需要启用 TLS")
	}
	log.Fatal(srv.ListenAndServe())
}
