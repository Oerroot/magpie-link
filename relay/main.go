package main

import (
	"github.com/Oerroot/magpie-link/internal/broker"
	"log"
	"net/http"
	"os"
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
	log.Fatal(srv.ListenAndServe())
}
