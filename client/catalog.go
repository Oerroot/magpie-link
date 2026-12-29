package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
)

func (d *device) providersPath() string {
	return filepath.Join(filepath.Dir(filepath.Dir(filepath.Dir(d.path))), "providers.json")
}

func (d *device) providerModels() ([]catalogModel, error) {
	b, err := os.ReadFile(d.providersPath())
	if os.IsNotExist(err) {
		return nil, nil
	}
	var saved struct {
		Providers []struct {
			ID            string
			Off, NoModels bool
			Models        []string
		}
	}
	if err != nil || json.Unmarshal(b, &saved) != nil {
		return nil, errors.New("无法读取本机供应商模型")
	}
	var picks []catalogModel
	for _, p := range saved.Providers {
		if p.Off || p.NoModels || p.ID == "" || p.ID == "group" || p.ID == "auto" {
			continue
		}
		for _, name := range p.Models {
			id := p.ID + "/" + name
			if name != "" && modelID.MatchString(id) && !strings.Contains(id, "*") {
				picks = append(picks, catalogModel{ID: id, Name: name})
			}
		}
	}
	return picks, nil
}

type sharingRules struct {
	exact     map[string]bool
	patterns  []*regexp.Regexp
	providers bool
}

func compileRules(rules []string) sharingRules {
	var r sharingRules
	if len(rules) == 0 {
		r.providers = true
		return r
	}
	r.exact = make(map[string]bool, len(rules))
	for _, id := range rules {
		id = strings.ToLower(id)
		if !strings.HasPrefix(id, "group/") && !strings.HasPrefix(id, "auto/") {
			r.providers = true
		}
		if strings.Contains(id, "*") {
			r.patterns = append(r.patterns, regexp.MustCompile("^"+strings.ReplaceAll(regexp.QuoteMeta(id), "\\*", ".*")+"$"))
		} else {
			r.exact[id] = true
		}
	}
	return r
}

func (r sharingRules) allows(id string) bool {
	id = strings.ToLower(id)
	if r.exact == nil || r.exact[id] {
		return true
	}
	for _, p := range r.patterns {
		if p.MatchString(id) {
			return true
		}
	}
	return false
}

func (d *device) addSharedModels(res *http.Response, rules []string) error {
	allowed := compileRules(rules)
	var picks []catalogModel
	var err error
	if allowed.providers {
		picks, err = d.providerModels()
		if err != nil {
			return err
		}
	}
	var page map[string]json.RawMessage
	var entries []json.RawMessage
	defer res.Body.Close()
	if json.NewDecoder(io.LimitReader(res.Body, 8<<20)).Decode(&page) != nil || json.Unmarshal(page["data"], &entries) != nil {
		return errors.New("公司电脑返回的模型列表无效")
	}
	seen := make(map[string]bool)
	native := entries
	entries = make([]json.RawMessage, 0, len(native)+len(picks))
	for _, raw := range native {
		var item catalogModel
		if err := json.Unmarshal(raw, &item); err != nil {
			return err
		}
		if allowed.allows(item.ID) && !seen[item.ID] {
			entries = append(entries, raw)
			seen[item.ID] = true
		}
	}
	for _, pick := range picks {
		if seen[pick.ID] || !allowed.allows(pick.ID) {
			continue
		}
		owner, _, _ := strings.Cut(pick.ID, "/")
		entry, err := json.Marshal(map[string]string{
			"object": "model", "type": "model", "id": pick.ID, "owned_by": owner,
			"name": pick.Name, "display_name": pick.Name, "magpie_label": pick.Name + " · " + owner,
		})
		if err != nil {
			return err
		}
		entries = append(entries, entry)
		seen[pick.ID] = true
	}
	page["data"], err = json.Marshal(entries)
	if err != nil {
		return err
	}
	data, err := json.Marshal(page)
	if err != nil {
		return err
	}
	res.Body = io.NopCloser(bytes.NewReader(data))
	res.ContentLength = int64(len(data))
	res.Header.Set("Content-Length", strconv.Itoa(len(data)))
	res.Header.Del("ETag")
	res.Header.Set("Cache-Control", "no-store")
	return nil
}
