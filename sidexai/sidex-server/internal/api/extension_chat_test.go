package api

import (
	"net/http/httptest"
	"strings"
	"testing"
)

func TestExtensionModelRequestsAreTextOnly(t *testing.T) {
	for _, body := range []string{
		"{}",
		`{"model":"a","messages":[]}`,
		`{"model":"a","messages":[{"role":"tool","content":"bad"}]}`,
		`{"model":"a","messages":[{"role":"user","content":"ok"}],"tools":[{}]}`,
	} {
		response := httptest.NewRecorder()
		(&Handler{}).ExtensionChat(response, httptest.NewRequest("POST", "/v1/extension-chat", strings.NewReader(body)))
		if response.Code != 400 {
			t.Errorf("unexpected result %d", response.Code)
		}
	}
}
