package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
)

type command struct {
	Action  string
	Relay   string
	Token   string
	Invite  string
	Daily   int64
	Models  []string
	Quotas  bool
	Awake   bool
	Details bool
}

func magpie(input string, args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 35*time.Second)
	defer cancel()
	path := os.Getenv("MAGPIE_EXE")
	if path == "" {
		return "", errors.New("Magpie 未提供 CLI 路径")
	}
	cmd := exec.CommandContext(ctx, path, args...)
	cmd.Stdin = strings.NewReader(input)
	out, err := cmd.Output()
	if err != nil {
		return "", fmt.Errorf("Magpie 操作失败（%s %s），请检查版本和权限", args[0], args[1])
	}
	return string(out), nil
}

var modelID = regexp.MustCompile("^[[:alnum:]_][[:alnum:]._@:/+*~-]{0,199}$")

func (c command) validate() error {
	if c.Daily < 0 || c.Daily > 1e12 || len(c.Models) > 500 {
		return errors.New("请检查每日限额和模型数量")
	}
	for _, id := range c.Models {
		if !modelID.MatchString(id) || id == "none" || id == "all" {
			return errors.New("请使用供应商/模型 ID，例如 codex/*")
		}
	}
	return nil
}

func (d *device) policy(s state) error {
	models := s.Models
	if len(models) == 0 {
		models = []string{"all"}
	}
	budget := []string{"off"}
	if s.Daily > 0 {
		budget = []string{"day", "--tokens", strconv.FormatInt(s.Daily, 10)}
	}
	q := "off"
	if s.Quotas {
		q = "on"
	}
	for _, args := range [][]string{
		{"mcp", s.KeyID, "none"},
		append([]string{"models", s.KeyID}, models...),
		append([]string{"limit", s.KeyID}, budget...),
		{"quotas", s.KeyID, q},
	} {
		if _, err := d.cli("", append([]string{"gateway-key"}, args...)...); err != nil {
			return err
		}
	}
	return nil
}

func (d *device) create(c command) (any, error) {
	if err := c.validate(); err != nil {
		return nil, err
	}
	if err := validateRelay(c.Relay); err != nil {
		return nil, err
	}
	if len(c.Token) < 32 || strings.ContainsAny(c.Token, " \r\n\t") {
		return nil, errors.New("请填写中继服务配置的完整接入凭据")
	}
	s, err := identity(office)
	if err != nil {
		return nil, err
	}
	s.Relay, s.Token, s.Channel, s.Secret = c.Relay, c.Token, randomID(), randomID()
	s.Expires = time.Now().Add(24 * time.Hour).Unix()
	s.Awake = c.Awake
	s.Daily, s.Models, s.Quotas = c.Daily, c.Models, c.Quotas
	name := "Link-" + s.Channel[:12]
	if _, err = d.cli(s.Key+"\n", "gateway-key", "add", name, "--key", "-"); err != nil {
		return nil, err
	}
	rows, err := d.cli("", "gateway-key", "list")
	for _, row := range strings.Split(rows, "\n") {
		cols := strings.Fields(row)
		if len(cols) > 1 && cols[1] == name {
			s.KeyID = cols[0]
		}
	}
	if s.KeyID == "" || err != nil {
		return nil, fmt.Errorf("未能确认密钥，请在网关页移除 %s 后重试", name)
	}
	if err = d.policy(s); err == nil {
		_, err = d.cli("", "lan", "tunnels", "on")
	}
	if err == nil {
		err = d.replace(s)
	}
	if err != nil {
		if _, removeErr := d.cli("", "gateway-key", "remove", s.KeyID); removeErr != nil {
			return nil, fmt.Errorf("配置未完成，请在网关页移除 %s", name)
		}
		return nil, err
	}
	return map[string]string{"invite": s.invite()}, nil
}

func (d *device) replace(s state) error {
	d.mu.Lock()
	defer d.mu.Unlock()
	if err := d.commitLocked(s); err != nil {
		return err
	}
	d.restartLocked()
	return nil
}

func (d *device) snapshot() state {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.s
}

func (d *device) status() any {
	d.mu.Lock()
	defer d.mu.Unlock()
	s := d.s
	return map[string]any{"phase": d.phase, "role": s.Role, "paired": len(s.Peer) > 0 && s.Secret == "", "paused": s.Paused, "expires": s.Expires, "relay": s.Relay, "provider": s.Provider, "bound": s.Bound, "models": s.Models, "daily": s.Daily, "quotas": s.Quotas, "awake": s.Awake, "latency": d.latency, "active": d.busy, "notice": d.notice}
}

func (d *device) owns(s state) (bool, error) {
	b, err := os.ReadFile(filepath.Join(filepath.Dir(filepath.Dir(filepath.Dir(d.path))), "providers.json"))
	if os.IsNotExist(err) {
		return false, nil
	}
	var saved struct {
		Providers []struct{ ID, Key, Preset, Chat string }
	}
	if err != nil || json.Unmarshal(b, &saved) != nil {
		return false, errors.New("无法读取供应商列表")
	}
	for _, p := range saved.Providers {
		if p.ID != s.Provider {
			continue
		}
		if p.Preset != "remote-magpie" || !same(p.Key, s.Key) || p.Chat != d.api+"/v1" {
			return false, errors.New("供应商配置已被修改，请在 Magpie 供应商页检查")
		}
		return true, nil
	}
	return false, nil
}

func (d *device) bind() error {
	s := d.snapshot()
	if s.Role != home || s.Secret != "" || s.Paused {
		return errors.New("设备尚未配对")
	}
	exists, err := d.owns(s)
	if err != nil {
		return err
	}
	if exists {
		_, err = d.cli("", "provider", "refresh", s.Provider)
	} else {
		_, err = d.cli(s.Key+"\n", "provider", "add", "remote-magpie", "-", "url="+d.api, "id="+s.Provider, "name=公司电脑")
	}
	if err != nil {
		return err
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	d.notice = ""
	s = d.s
	s.Bound = true
	return d.commitLocked(s)
}

func (d *device) runCommand(c command) (any, error) {
	if c.Action == "catalog" {
		return d.catalog(c.Details)
	}
	if c.Action == "status" {
		return d.status(), nil
	}
	d.control.Lock()
	defer d.control.Unlock()
	s := d.snapshot()
	if c.Action == "create" || c.Action == "join" {
		if s.Role != "" {
			return nil, errors.New("已有设备配置，请先解除")
		}
		if c.Action == "create" {
			return d.create(c)
		}
		next, err := join(c.Invite)
		if err != nil {
			return nil, err
		}
		return nil, d.replace(next)
	}
	if s.Role == "" {
		return nil, errors.New("请先配对设备")
	}
	switch c.Action {
	case "refresh":
		return nil, d.bind()
	case "invitation":
		if s.invite() == "" {
			return nil, errors.New("邀请已失效")
		}
		return map[string]string{"invite": s.invite()}, nil
	case "pause", "resume", "reset", "policy":
		if c.Action == "policy" {
			if s.Role != office {
				return nil, errors.New("请在公司电脑设置权限")
			}
			if err := c.validate(); err != nil {
				return nil, err
			}
		}
		d.mu.Lock()
		s = d.s
		wasPaused := s.Paused
		s.Paused = c.Action != "resume"
		err := d.commitLocked(s)
		if err == nil {
			d.restartLocked()
			d.notice = ""
		}
		d.mu.Unlock()
		if err != nil || c.Action == "pause" || c.Action == "resume" {
			return nil, err
		}
		if c.Action == "policy" {
			s.Awake = c.Awake
			s.Daily, s.Quotas, s.Models = c.Daily, c.Quotas, c.Models
			if err := d.policy(s); err != nil {
				if rollback := d.policy(d.snapshot()); rollback != nil {
					return nil, errors.New("规则更新失败，连接已暂停。请重新保存规则")
				}
				return nil, err
			}
			s.Paused = wasPaused
			return nil, d.replace(s)
		}
		if s.Role == office {
			if _, err = d.cli("", "gateway-key", "remove", s.KeyID); err != nil {
				rows, e := d.cli("", "gateway-key", "list")
				if e != nil || strings.Contains(rows, s.KeyID) {
					return nil, err
				}
			}
		} else {
			exists, err := d.owns(s)
			if err != nil {
				return nil, err
			}
			if exists {
				if _, err = d.cli("", "provider", "rm", s.Provider); err != nil {
					return nil, err
				}
			}
		}
		return nil, d.replace(state{})
	}
	return nil, errors.New("未知操作")
}

func (d *device) autoBind(ctx context.Context) {
	tick := time.NewTicker(time.Second)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		}
		if !d.control.TryLock() {
			continue
		}
		d.mu.Lock()
		ready := d.remote != nil && !d.s.Bound && d.notice == ""
		d.mu.Unlock()
		if ready {
			if err := d.bind(); err != nil {
				d.mu.Lock()
				d.notice = err.Error()
				d.mu.Unlock()
			}
		}
		d.control.Unlock()
	}
}

func (d *device) rpc(input io.Reader, output io.Writer) {
	scan := bufio.NewScanner(input)
	scan.Buffer(make([]byte, 4096), 128<<10)
	enc := json.NewEncoder(output)
	for scan.Scan() {
		var c command
		var result any
		err := json.Unmarshal(scan.Bytes(), &c)
		if err == nil {
			result, err = d.runCommand(c)
		}
		if err != nil {
			enc.Encode(map[string]string{"error": err.Error()})
		} else {
			enc.Encode(map[string]any{"ok": true, "result": result})
		}
	}
}

func start() error {
	path := os.Getenv("LINK_STATE")
	addr := os.Getenv("LINK_LISTEN")
	target := os.Getenv("LINK_GATEWAY")
	for _, a := range []string{addr, target} {
		h, _, err := net.SplitHostPort(a)
		if err != nil || h != "127.0.0.1" {
			return errors.New("仅支持本机 IPv4 回环监听")
		}
	}
	if target == addr || !filepath.IsAbs(path) {
		return errors.New("请检查端口与配置目录")
	}
	listener, err := net.Listen("tcp", addr)
	if err != nil {
		return errors.New("本地转发端口已被占用")
	}
	defer listener.Close()
	s, err := load(path)
	if err != nil {
		return errors.New("无法读取本机设备身份")
	}
	d := &device{path: path, gateway: "http://" + target, api: "http://" + addr, s: s, cli: magpie}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	srv := &http.Server{Handler: d, ReadHeaderTimeout: 10 * time.Second, IdleTimeout: 90 * time.Second}
	go srv.Serve(listener)
	defer srv.Close()
	d.mu.Lock()
	d.restartLocked()
	d.mu.Unlock()
	go d.autoBind(ctx)
	d.rpc(os.Stdin, os.Stdout)
	d.mu.Lock()
	d.stop()
	d.mu.Unlock()
	return nil
}

func main() {
	if err := start(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
