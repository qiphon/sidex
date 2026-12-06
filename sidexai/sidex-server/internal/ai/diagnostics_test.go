package ai

import (
	"bytes"
	"log"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestProviderStreamDiagnostics(t *testing.T) {
	var output bytes.Buffer
	previous := log.Writer()
	log.SetOutput(&output)
	defer log.SetOutput(previous)

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = w.Write([]byte("data: {\"choices\":[{\"delta\":{\"content\":\"private-response-marker\"}}]}\n\ndata: [DONE]\n\n"))
	}))
	defer server.Close()
	c := &Client{provider: "openai-compatible", apiKey: "test-secret-marker", baseURL: server.URL, model: "test-model", httpClient: server.Client()}
	if err := c.StreamChat([]Message{{Role: RoleUser, Content: "private-prompt-marker"}}, nil, "", func(StreamChunk) {}); err != nil {
		t.Fatal(err)
	}
	for _, expected := range []string{"service=ai-provider-stream state=starting", "service=ai-provider-first-response state=ready", "service=ai-provider-stream state=ready"} {
		if !strings.Contains(output.String(), expected) {
			t.Errorf("missing lifecycle event: %s", expected)
		}
	}
	for _, sensitive := range []string{"private-prompt-marker", "private-response-marker", "test-secret-marker", server.URL} {
		if strings.Contains(output.String(), sensitive) {
			t.Fatal("diagnostic disclosed request data")
		}
	}

	output.Reset()
	c = &Client{model: "openai/not-connected"}
	if err := c.StreamChat(nil, nil, "", func(StreamChunk) {}); err == nil {
		t.Fatal("missing provider must fail without sending a request")
	}
	if !strings.Contains(output.String(), "service=ai-provider-stream state=failed") || !strings.Contains(output.String(), "service=ai-provider-first-response state=failed") {
		t.Fatal("missing failure lifecycle events")
	}
}
