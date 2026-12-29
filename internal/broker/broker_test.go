package broker

import (
	"net/http/httptest"
	"strings"
	"testing"
)

func TestRegistration(t *testing.T) {
	token := strings.Repeat("x", 48)
	b := New(token, 2)
	for _, tc := range []struct {
		role, token string
		code        int
	}{
		{"office", "", 403}, {"office", "bad", 403}, {"home", "", 404}, {"admin", token, 400},
	} {
		r := httptest.NewRequest("GET", "/ws", nil)
		r.Header.Set("X-Link-Channel", strings.Repeat("a", 64))
		r.Header.Set("X-Link-Role", tc.role)
		r.Header.Set("Authorization", "Bearer "+tc.token)
		w := httptest.NewRecorder()
		b.ServeHTTP(w, r)
		if w.Code != tc.code {
			t.Errorf("%s got %d", tc.role, w.Code)
		}
	}
}
