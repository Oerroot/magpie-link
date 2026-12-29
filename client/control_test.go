package main

import (
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestPolicyRollback(t *testing.T) {
	for _, paused := range []bool{false, true} {
		d := &device{path: filepath.Join(t.TempDir(), "device"), s: state{Role: office, Relay: "ws://127.0.0.1:1/ws", Paused: paused, Models: []string{"group/work"}, KeyID: "test"}}
		var calls []string
		d.cli = func(_ string, args ...string) (string, error) {
			calls = append(calls, args[1])
			if args[1] == "limit" && args[3] == "day" {
				return "", errors.New("limit failed")
			}
			return "", nil
		}
		_, err := d.runCommand(command{Action: "policy", Models: []string{"demo/a"}, Daily: 90})
		if d.stop != nil {
			d.stop()
		}
		if err == nil {
			t.Fatal("expected failure")
		}
		s, err := load(d.path)
		if err != nil || s.Paused != paused || s.Daily != 0 || !slices.Equal(s.Models, []string{"group/work"}) {
			t.Fatalf("rollback paused=%v, want %v, err=%v", s.Paused, paused, err)
		}
		if slices.Contains(calls, "quotas") {
			t.Fatal("unmodified quota was written")
		}
	}
}

func TestPolicySelection(t *testing.T) {
	if (command{}).validate() == nil {
		t.Fatal("empty policy implicitly grants every model")
	}
}

func BenchmarkSharedCatalog(b *testing.B) {
	rules := make([]string, 500)
	for i := range rules {
		rules[i] = "demo/" + strconv.Itoa(i)
	}
	b.ReportAllocs()
	for b.Loop() {
		filter := compileRules(rules)
		n := 0
		for _, id := range rules {
			if filter.allows(id) {
				n++
			}
		}
		if n != len(rules) {
			b.Fatal(n)
		}
	}
}

func TestPendingPolicyRecovery(t *testing.T) {
	d := &device{path: filepath.Join(t.TempDir(), "device"), s: state{Role: office, Relay: "ws://127.0.0.1:1/ws", Models: []string{"group/work"}, KeyID: "test"}}
	d.cli = func(_ string, args ...string) (string, error) { return "", errors.New("failed") }
	_, err := d.runCommand(command{Action: "policy", Models: []string{"demo/a"}})
	if err == nil || !d.snapshot().Paused || !d.snapshot().PolicyPending {
		t.Fatal("must remain paused while unsynced")
	}
	if _, err = d.runCommand(command{Action: "resume"}); err == nil || !d.snapshot().Paused {
		t.Fatal("resumed with incomplete policy")
	}
	var applied []string
	d.cli = func(_ string, args ...string) (string, error) {
		if args[1] == "models" {
			applied = args[3:]
		}
		return "", nil
	}
	if _, err = d.runCommand(command{Action: "resume"}); err != nil {
		t.Fatal(err)
	}
	d.stop()
	if !slices.Equal(applied, []string{"group/work"}) || d.snapshot().Paused || d.snapshot().PolicyPending {
		t.Fatal("original policy not restored")
	}
}

func TestSingleSettingWrite(t *testing.T) {
	d := &device{path: filepath.Join(t.TempDir(), "device"), s: state{Role: office, Paused: true, Models: []string{"group/work"}, KeyID: "test"}}
	var calls []string
	d.cli = func(_ string, args ...string) (string, error) { calls = append(calls, args[1]); return "", nil }
	for range 2 {
		if _, err := d.runCommand(command{Action: "policy", Models: []string{"group/work"}, Quotas: true}); err != nil {
			t.Fatal(err)
		}
	}
	defer d.stop()
	if !slices.Equal(calls, []string{"quotas"}) {
		t.Fatal(calls)
	}
}

func TestExportInvite(t *testing.T) {
	s, err := identity(office)
	if err != nil {
		t.Fatal(err)
	}
	s.Relay = "ws://127.0.0.1:1234/ws"
	s.Secret = randomID()
	s.Channel = randomID()
	s.Expires = time.Now().Add(time.Hour).Unix()
	dir := t.TempDir()
	result, err := s.exportInvite(dir)
	if err != nil {
		t.Fatal(err)
	}
	name := result.(map[string]string)["path"]
	raw, err := os.ReadFile(name)
	if err != nil || filepath.Dir(name) != dir || string(raw) != s.invite() {
		t.Fatal("invalid exported invitation")
	}
	if _, err = join(string(raw)); err != nil {
		t.Fatal(err)
	}
	s.Channel = "z" + s.Channel[1:]
	if _, err = join(s.invite()); err == nil {
		t.Fatal("invalid channel accepted")
	}
	s.Expires = 1
	if _, err = s.exportInvite(dir); err == nil {
		t.Fatal("expired invitation exported")
	}
}

func TestReconnectUnchangedProvider(t *testing.T) {
	gateway := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, `{"data":[{"id":"group/office"}]}`) }))
	defer gateway.Close()
	d := &device{api: gateway.URL, path: filepath.Join(t.TempDir(), "plugin-data", "link", "device.bin"), remote: &http.ClientConn{}, s: state{Role: home, Bound: true, Key: "local", Provider: "office-test"}}
	saved := `{"providers":[{"id":"office-test","preset":"remote-magpie","chat":"` + gateway.URL + `/v1","key":"local","models":["group/office"]}]}`
	if err := os.WriteFile(d.providersPath(), []byte(saved), 0600); err != nil {
		t.Fatal(err)
	}
	calls := 0
	d.cli = func(string, ...string) (string, error) { calls++; return "", nil }
	if err := d.bind(false); err != nil || calls != 0 {
		t.Fatal(calls, err)
	}
	if err := d.bind(true); err != nil || calls != 2 {
		t.Fatal(calls, err)
	}
	for _, name := range []string{"自定义名称", "Magpie Link", "公司电脑"} {
		data := strings.Replace(saved, `"preset":`, `"name":"`+name+`","preset":`, 1)
		if err := os.WriteFile(d.providersPath(), []byte(data), 0600); err != nil {
			t.Fatal(err)
		}
		var commands []string
		d.cli = func(_ string, args ...string) (string, error) {
			commands = append(commands, strings.Join(args, " "))
			return "", nil
		}
		if err := d.bind(false); err != nil {
			t.Fatal(err)
		}
		var want []string
		if name == "公司电脑" {
			want = []string{"provider set office-test name=Magpie Link"}
		}
		if !slices.Equal(commands, want) {
			t.Fatalf("%s: got %v, want %v", name, commands, want)
		}
	}
}
