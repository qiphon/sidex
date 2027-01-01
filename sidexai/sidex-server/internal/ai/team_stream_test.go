package ai

import (
	"bytes"
	"io"
	"strings"
	"testing"
)

func TestCodexUsageFromCompletedResponse(t *testing.T) {
	var usages []*Usage
	body := strings.NewReader("data: {\"type\":\"response.completed\",\"response\":{\"usage\":{\"input_tokens\":56,\"output_tokens\":17,\"total_tokens\":73}}}\n\n")
	if err := parseCodexSSE(body, func(c StreamChunk) {
		if c.Type == "usage" {
			usages = append(usages, c.TokensUsed)
		}
	}); err != nil {
		t.Fatal(err)
	}
	if len(usages) != 1 || usages[0].PromptTokens != 56 || usages[0].CompletionTokens != 17 || usages[0].TotalTokens != 73 {
		t.Errorf("missing Codex usage %#v", usages)
	}
}

func TestIncompleteProviderStreams(t *testing.T) {
	ev := "{\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"partial\"}}"
	for _, test := range []struct {
		name  string
		read  io.Reader
		parse func(io.Reader, func(StreamChunk)) error
	}{
		{"OpenAI", strings.NewReader("data: {\"choices\":[{\"delta\":{\"content\":\"partial\"}}]}\n\n"), new(Client).parseSSEStream},
		{"Anthropic", strings.NewReader("data: " + ev + "\n\n"), parseAnthropicSSE},
		{"Bedrock", bytes.NewReader(bedrockChunkFrame(t, ev)), parseBedrockEventStream},
		{"Anthropic malformed", strings.NewReader("data: {broken\n\ndata: {\"type\":\"message_stop\"}\n\n"), parseAnthropicSSE},
		{"Bedrock malformed", bytes.NewReader(append(bedrockChunkFrame(t, "{broken"), bedrockChunkFrame(t, `{"type":"message_stop"}`)...)), parseBedrockEventStream},
		{"Codex malformed", strings.NewReader("data: {broken\n\ndata: {\"type\":\"response.completed\"}\n\n"), parseCodexSSE},
		{"Codex", strings.NewReader("data: {\"type\":\"response.output_text.delta\",\"delta\":\"partial\"}\n\n"), parseCodexSSE},
	} {
		t.Run(test.name, func(t *testing.T) {
			truncated := false
			if err := test.parse(test.read, func(c StreamChunk) {
				if c.Done {
					truncated = c.Incomplete
				}
			}); err == nil && !truncated {
				t.Error("expected incomplete provider stream")
			}
		})
	}
}

func TestOpenAIUsageRequestedOnlyForOfficialStreams(t *testing.T) {
	for _, tc := range []struct {
		base         string
		stream, want bool
	}{
		{DirectProviders["openai"], true, true},
		{DirectProviders["openai"], false, false},
		{"https://proxy.example/v1", true, false},
	} {
		args := map[string]any{"stream": tc.stream}
		c := &Client{baseURL: tc.base, provider: "openai"}
		c.applyChatParameters(args, "gpt-4o", 100, nil)
		options, _ := args["stream_options"].(map[string]any)
		if (options["include_usage"] == true) != tc.want {
			t.Errorf("unexpected usage request for %+v: %v", tc, args)
		}
	}
}
