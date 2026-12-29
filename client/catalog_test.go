package main

import (
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestSharedCatalog(t *testing.T) {
	d := device{path: filepath.Join(t.TempDir(), "plugin-data", "link", "device.bin")}
	config := `{"providers":[
 {"id":"a","unlisted":true,"models":["small","big","big"],"key":"local-secret"},
 {"id":"b","models":["small"]},
 {"id":"paused","off":true,"models":["private"]},
 {"id":"empty","noModels":true,"models":["private"]}
 ]}`
	if err := os.WriteFile(d.providersPath(), []byte(config), 0600); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ rules, want []string }{
		{[]string{"group/work"}, []string{}},
		{[]string{"a/b*"}, []string{"a/big"}},
		{nil, []string{"a/small", "a/big", "b/small"}},
		{[]string{"a/*"}, []string{"a/small", "a/big"}},
		{[]string{"a/small", "b/small"}, []string{"a/small", "b/small"}},
		{[]string{"a/small", "paused/private", "empty/private"}, []string{"a/small"}},
	} {
		res := &http.Response{Header: make(http.Header), Body: io.NopCloser(strings.NewReader(`{"object":"list","data":[{"id":"a/small","tool_call":true}]}`))}
		if err := d.addSharedModels(res, tc.rules); err != nil {
			t.Fatal(err)
		}
		raw, err := io.ReadAll(res.Body)
		res.Body.Close()
		if err != nil || strings.Contains(string(raw), "local-secret") || int64(len(raw)) != res.ContentLength {
			t.Fatal("目录内容或长度错误")
		}
		var page struct {
			Data []struct {
				ID    string
				Tools bool `json:"tool_call"`
			}
		}
		if err := json.Unmarshal(raw, &page); err != nil {
			t.Fatal(err)
		}
		ids := []string{}
		for _, item := range page.Data {
			ids = append(ids, item.ID)
		}
		if !reflect.DeepEqual(ids, tc.want) || (len(ids) > 0 && ids[0] == "a/small" && !page.Data[0].Tools) {
			t.Fatalf("unexpected entries %v", page.Data)
		}
	}
}
