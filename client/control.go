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
	"slices"
	"strconv"
	"strings"
	"time"
)

type command struct {
	Action   string
	Code     string
	RelayPEM string
	Relay    string
	Token    string
	Invite   string
	Daily    int64
	Models   []string
	ShareAll bool
	Quotas   bool
	Awake    bool
	Details  bool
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
	if (len(c.Models) == 0) != c.ShareAll {
		return errors.New("请选择共享项目，或明确开启共享全部模型")
	}
	if c.Daily < 0 || c.Daily > 1e12 || len(c.Models) > 500 {
		return errors.New("请检查每日限额和模型数量")
	}
	length := 0
	for _, id := range c.Models {
		length += len(id) + 1
		if !modelID.MatchString(id) || id == "none" || id == "all" {
			return errors.New("模型标识无效，请重新选择")
		}
	}
	if length > 30000 {
		return errors.New("所选模型名称总长度超出 Windows 限制，请减少选择")
	}
	return nil
}

func policyCommands(s state) [][]string {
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
	return [][]string{
		{"mcp", s.KeyID, "none"},
		append([]string{"models", s.KeyID}, models...),
		append([]string{"limit", s.KeyID}, budget...),
		{"quotas", s.KeyID, q},
	}
}

func (d *device) policy(s state, previous *state) error {
	var before [][]string
	if previous != nil && !previous.PolicyPending {
		before = policyCommands(*previous)
	}
	for i, args := range policyCommands(s) {
		if before != nil && slices.Equal(before[i], args) {
			continue
		}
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
	if c.Code != "" {
		v, cert, err := decodeCode(c.Code)
		if err != nil {
			return nil, err
		}
		c.Relay, c.Token, c.RelayPEM = v.Relay, v.Token, string(cert)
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
	if c.RelayPEM != "" {
		s.RelayCert = []byte(c.RelayPEM)
		if _, err = relayPool(s.Relay, s.RelayCert); err != nil {
			return nil, err
		}
	} else if dir := os.Getenv("LINK_BUNDLE"); filepath.IsAbs(dir) {
		s.RelayCert = bundledCertificate(dir, s.Relay)
	}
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
	if err = d.policy(s, nil); err == nil {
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
	return map[string]any{"phase": d.phase, "role": s.Role, "paired": len(s.Peer) > 0 && s.Secret == "", "paused": s.Paused, "expires": s.Expires, "relay": s.Relay, "provider": s.Provider, "bound": s.Bound, "models": s.Models, "daily": s.Daily, "quotas": s.Quotas, "awake": s.Awake, "latency": d.latency, "active": d.busy, "notice": d.notice, "catalogRevision": d.catalogRevision}
}

const providerName = "Magpie Link"

type linkedProvider struct {
	ID, Key, Preset, Chat, Name string
	Models                      []string
}

func (d *device) ownedProvider(s state) (*linkedProvider, error) {
	b, err := os.ReadFile(d.providersPath())
	if os.IsNotExist(err) {
		return nil, nil
	}
	var saved struct {
		Providers []linkedProvider
	}
	if err != nil || json.Unmarshal(b, &saved) != nil {
		return nil, errors.New("无法读取供应商列表")
	}
	for _, p := range saved.Providers {
		if p.ID != s.Provider {
			continue
		}
		if p.Preset != "remote-magpie" || !same(p.Key, s.Key) || p.Chat != d.api+"/v1" {
			return nil, errors.New("供应商配置已被修改，请在 Magpie 供应商页检查")
		}
		return &p, nil
	}
	return nil, nil
}

type catalogSyncError struct{ error }

func (d *device) bind(force bool) error {
	d.mu.Lock()
	s, conn := d.s, d.remote
	d.mu.Unlock()
	if s.Role != home || s.Secret != "" || s.Paused || conn == nil {
		return errors.New("设备尚未配对")
	}
	provider, err := d.ownedProvider(s)
	if err != nil {
		return err
	}

	items, err := d.catalog()
	if err != nil {
		return catalogSyncError{err}
	}
	ids := modelIDs(items)
	if provider != nil {
		if provider.Name == "公司电脑" && strings.HasPrefix(s.Provider, "office-") {
			if _, err = d.cli("", "provider", "set", s.Provider, "name="+providerName); err != nil {
				return errors.New("供应商名称更新失败，请点「刷新模型」重试")
			}
		}
		slices.Sort(provider.Models)
	}
	if force || provider == nil || !slices.Equal(ids, provider.Models) {
		if provider != nil {
			_, err = d.cli("", "provider", "refresh", s.Provider)
		} else {
			_, err = d.cli(s.Key+"\n", "provider", "add", "remote-magpie", "-", "url="+d.api, "id="+s.Provider, "name="+providerName)
		}
		if err != nil {
			return err
		}
		if len(ids) == 0 {
			ids = []string{"none"}
		}
		if _, err = d.cli("", append([]string{"provider", "models", s.Provider}, ids...)...); err != nil {
			return errors.New("模型同步失败，请点「刷新模型」重试")
		}
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.remote != conn {
		return errors.New("连接已中断，重连后将重新同步模型")
	}
	d.notice = ""
	d.catalogRevision++
	s = d.s
	if s.Bound {
		return nil
	}
	s.Bound = true
	return d.commitLocked(s)
}

func (d *device) runCommand(c command) (any, error) {
	if c.Action == "catalog" {
		items, err := d.catalog()
		if c.Details || err != nil {
			return items, err
		}
		return modelIDs(items), nil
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
		if len(next.RelayCert) == 0 {
			next.RelayCert = legacyCertificate(d.path, next.Relay)
		}
		return nil, d.replace(next)
	}
	if s.Role == "" {
		return nil, errors.New("请先配对设备")
	}
	switch c.Action {
	case "move":
		return nil, d.move(c.Code)
	case "certificate":
		data := []byte(c.RelayPEM)
		if _, err := relayPool(s.Relay, data); err != nil {
			return nil, err
		}
		d.mu.Lock()
		defer d.mu.Unlock()
		if d.busy != 0 || d.phase != "certificate" && d.phase != "relay" {
			return nil, errors.New("请在中继连接失败时导入证书")
		}
		next := d.s
		next.RelayCert = data
		if err := d.commitLocked(next); err != nil {
			return nil, err
		}
		d.restartLocked()
		return nil, nil
	case "refresh":
		return nil, d.bind(true)
	case "export":
		dir, err := downloadsFolder()
		if err != nil {
			return nil, errors.New("无法定位下载目录，请复制邀请")
		}
		return s.exportInvite(dir)
	case "invitation":
		if s.invite() == "" {
			return nil, errors.New("邀请已失效")
		}
		return map[string]string{"invite": s.invite()}, nil
	case "pause", "resume", "reset", "policy":
		if c.Action == "resume" && s.PolicyPending {
			if err := d.policy(s, nil); err != nil {
				return nil, errors.New("未能恢复原共享设置，连接仍暂停，请检查网关密钥")
			}
		}
		if c.Action == "policy" {
			if s.Role != office {
				return nil, errors.New("请在共享端设置权限")
			}
			if err := c.validate(); err != nil {
				return nil, err
			}
		}
		d.mu.Lock()
		s = d.s
		previous := s
		if c.Action == "policy" && !s.PolicyPending && s.Awake == c.Awake && s.Quotas == c.Quotas && s.Daily == c.Daily && slices.Equal(s.Models, c.Models) {
			d.mu.Unlock()
			return nil, nil
		}
		if c.Action == "policy" {
			s.PolicyPending = true
		}
		if c.Action == "resume" {
			s.PolicyPending = false
		}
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
			s.Paused, s.PolicyPending = previous.Paused, false
			s.Awake = c.Awake
			s.Daily, s.Quotas, s.Models = c.Daily, c.Quotas, c.Models
			err = d.policy(s, &previous)
			if err == nil {
				err = d.replace(s)
			}
			if err == nil {
				return nil, nil
			}
			if previous.PolicyPending || d.policy(previous, &s) != nil || d.replace(previous) != nil {
				return nil, errors.New("共享设置更新未完成，连接已暂停。恢复连接时将重新应用原设置")
			}
			return nil, err
		}
		if s.Role == office {
			if _, err = d.cli("", "gateway-key", "remove", s.KeyID); err != nil {
				rows, e := d.cli("", "gateway-key", "list")
				if e != nil || strings.Contains(rows, s.KeyID) {
					return nil, err
				}
			}
		} else {
			provider, err := d.ownedProvider(s)
			if err != nil {
				return nil, err
			}
			if provider != nil {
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
	var last *http.ClientConn
	attempts := 0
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
		conn := d.remote
		d.mu.Unlock()
		if conn != last {
			last, attempts = conn, 0
		}
		if conn != nil && attempts < 3 {
			attempts++
			err := d.bind(false)
			if _, transient := err.(catalogSyncError); !transient || attempts == 3 {
				attempts = 3
				if err != nil {
					d.mu.Lock()
					if d.remote == conn {
						d.notice = err.Error()
					}
					d.mu.Unlock()
				}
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
	s, err := loadDevice(path)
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
