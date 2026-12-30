package ai

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestChatCompletionParameters(t *testing.T) {
	for _, tc := range []struct {
		provider, model, effort string
		limit, wantLimit        int
		wantEffort              string
		temperature             bool
	}{
		{"openai", "gpt-5.4-mini", "medium", 20000, 16000, "medium", false},
		{"openai", "gpt-6.2-sol", "high", 8192, 8192, "high", false},
		{"openai", "o3-mini", "none", 128, 128, "", false},
		{"openai", "gpt-4o", "medium", 512, 512, "", true},
		{"openrouter", "openai/gpt-5.4-mini", "medium", 512, 4512, "medium", true},
		{"openai-compatible", "local-model", "", 1024, 1024, "", true},
	} {
		t.Run(tc.provider+"/"+tc.model, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				var body map[string]any
				if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
					t.Error(err)
					return
				}
				if r.URL.Path != "/v1/chat/completions" || r.Header.Get("Authorization") != "Bearer test-key" ||
					body["model"] != tc.model || body["stream"] != true || body["tools"] == nil || body["tool_choice"] != "auto" {
					t.Errorf("unexpected chat request: %v", body)
				}
				if tc.provider == "openai" && body["max_tokens"] != nil {
					http.Error(w, `{"error":{"message":"Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.","type":"invalid_request_error","param":"max_tokens","code":"unsupported_parameter"}}`, 400)
					return
				}
				key, unwanted := "max_tokens", "max_completion_tokens"
				if tc.provider == "openai" {
					key, unwanted = unwanted, key
					if _, ok := body["reasoning"]; ok {
						t.Error("OpenRouter reasoning sent to OpenAI")
					}
					if effort, _ := body["reasoning_effort"].(string); effort != tc.wantEffort {
						t.Errorf("reasoning_effort = %q, want %q", effort, tc.wantEffort)
					}
				} else if tc.wantEffort != "" {
					reasoning, _ := body["reasoning"].(map[string]any)
					if reasoning["effort"] != tc.wantEffort || reasoning["max_tokens"] != float64(4000) {
						t.Errorf("router reasoning = %v", reasoning)
					}
				}
				if _, ok := body[unwanted]; ok || body[key] != float64(tc.wantLimit) {
					t.Errorf("want only %s=%d, got %v", key, tc.wantLimit, body)
				}
				if temp, ok := body["temperature"]; ok != tc.temperature || (ok && temp != float64(0)) {
					t.Errorf("unexpected temperature: %v", temp)
				}
				fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"ok\"}}]}\n\ndata: [DONE]\n\n")
			}))
			defer server.Close()
			client := NewClient().WithModel(tc.provider + "/" + tc.model).WithProviderConfig(ProviderConfig{
				Provider: tc.provider, APIKey: "test-key", BaseURL: server.URL + "/v1", Enabled: true,
			})
			var reply string
			var done bool
			err := client.StreamChatWithOptions([]Message{{Role: RoleUser, Content: "ping"}}, []ToolDef{{Type: "function", Function: ToolFuncDef{Name: "read_file"}}}, "",
				&StreamOptions{Effort: tc.effort, MaxTokensOverride: tc.limit}, func(chunk StreamChunk) { reply += chunk.Content; done = done || chunk.Done })
			if err != nil || reply != "ok" || !done {
				t.Fatalf("reply=%q done=%v error=%v", reply, done, err)
			}
		})
	}
}

func TestOpenAIInlineCompletionParameters(t *testing.T) {
	t.Setenv("COMPLETION_SERVER_URL", "")
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Error(err)
			return
		}
		if body["model"] != "gpt-5.4-mini" || body["max_completion_tokens"] != float64(200) || body["max_tokens"] != nil || body["temperature"] != nil {
			t.Errorf("unexpected OpenAI completion request: %v", body)
		}
		fmt.Fprint(w, `{"choices":[{"message":{"content":"answer"}}]}`)
	}))
	defer server.Close()
	c := NewClient().WithModel("openai/gpt-5.4-mini").WithProviderConfig(ProviderConfig{
		Provider: "openai", APIKey: "test-key", BaseURL: server.URL + "/v1", Enabled: true,
	})
	result, err := c.CompleteWithTimeout(CompletionRequest{Prefix: "x = "}, 3*time.Second)
	if err != nil || result.Completion != "answer" {
		t.Fatalf("result=%v, error=%v", result, err)
	}
}
