package main

import (
	"crypto/tls"
	"fmt"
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
	if len(os.Args) > 1 {
		if len(os.Args) != 2 || os.Args[1] != "code" || os.Getenv("LINK_TLS") != "1" {
			log.Fatal("仅独立 TLS 模式支持生成连接码")
		}
		pair, err := readPair("/etc/magpie-link")
		if err != nil {
			log.Fatal(err)
		}
		code, err := connectionCode(pair, addr, token)
		if err != nil {
			log.Fatal(err)
		}
		fmt.Println(code)
		return
	}
	log.Printf("设备互联中继监听 %s", addr)
	if os.Getenv("LINK_TLS") == "1" {
		dir := os.Getenv("CREDENTIALS_DIRECTORY")
		if !filepath.IsAbs(dir) {
			log.Fatal("TLS 凭据目录未配置")
		}
		pair, err := readPair(dir)
		if err != nil {
			log.Fatal(err)
		}
		creds := &credentials{pair: pair}
		if _, err = creds.current(time.Now()); err != nil {
			log.Fatal(err)
		}
		srv.TLSConfig = &tls.Config{MinVersion: tls.VersionTLS13, GetCertificate: creds.get}
		log.Fatal(srv.ListenAndServeTLS("", ""))
	}
	host, _, err := net.SplitHostPort(addr)
	if err != nil || !net.ParseIP(host).IsLoopback() {
		log.Fatal("非回环地址需要启用 TLS")
	}
	log.Fatal(srv.ListenAndServe())
}
