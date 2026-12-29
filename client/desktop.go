package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"slices"
	"time"
)

func (d *device) keepAwake(ctx context.Context) {
	ticker := time.NewTicker(30 * time.Second)
	defer ticker.Stop()
	for ctx.Err() == nil {
		s := d.snapshot()
		if s.Secret != "" && time.Now().Unix() >= s.Expires {
			return
		}
		preventSleep()
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

type catalogModel struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	DisplayName string `json:"display_name,omitempty"`
}

func (d *device) catalog() ([]catalogModel, error) {
	s := d.snapshot()
	endpoint, key := d.gateway, os.Getenv("MAGPIE_LOCAL_KEY")
	if s.Role == home {
		endpoint, key = d.api, s.Key
	}
	req, err := http.NewRequest("GET", endpoint+"/v1/models", nil)
	if err != nil {
		return nil, err
	}
	if key != "" {
		req.Header.Set("Authorization", "Bearer "+key)
	}
	cli := &http.Client{Timeout: 12 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	res, err := cli.Do(req)
	if err != nil {
		return nil, errors.New("模型列表暂不可用，请检查连接")
	}
	defer res.Body.Close()
	var data struct{ Data []catalogModel }
	if res.StatusCode != 200 || json.NewDecoder(io.LimitReader(res.Body, 8<<20)).Decode(&data) != nil {
		return nil, errors.New("读取模型失败，请检查网关权限")
	}
	if s.Role != home {
		picks, err := d.providerModels()
		if err != nil {
			return nil, err
		}
		data.Data = append(data.Data, picks...)
	}
	ids := []string{}
	models := make(map[string]catalogModel)
	for _, entry := range data.Data {
		if modelID.MatchString(entry.ID) {
			if _, exists := models[entry.ID]; !exists {
				ids = append(ids, entry.ID)
				models[entry.ID] = entry
			}
		}
	}
	slices.Sort(ids)
	items := make([]catalogModel, 0, len(ids))
	for _, id := range ids {
		items = append(items, models[id])
	}
	return items, nil
}

func modelIDs(items []catalogModel) []string {
	ids := make([]string, len(items))
	for i, item := range items {
		ids[i] = item.ID
	}
	return ids
}
