package api

import (
	"encoding/json"
	"net/http"
	"strings"

	"github.com/sidex-ai/sidex-server/internal/ai"
	"github.com/sidex-ai/sidex-server/internal/auth"
)

// ExtensionChat is text-only. Do not inject the current session, project, memories or agent tools.
func (h *Handler) ExtensionChat(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Model    string `json:"model"`
		Messages []struct {
			Role    ai.Role `json:"role"`
			Content string  `json:"content"`
		} `json:"messages"`
	}
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 2<<20))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&req); err != nil || strings.TrimSpace(req.Model) == "" || len(req.Messages) == 0 {
		http.Error(w, "Invalid extension chat request", http.StatusBadRequest)
		return
	}
	messages := make([]ai.Message, 0, len(req.Messages))
	for _, msg := range req.Messages {
		if msg.Role != ai.RoleUser && msg.Role != ai.RoleAssistant {
			http.Error(w, "Only text messages from users and assistants are supported", http.StatusBadRequest)
			return
		}
		messages = append(messages, ai.Message{Role: msg.Role, Content: msg.Content})
	}
	var output strings.Builder
	client := h.clientFor(req.Model, auth.UserIDFromContext(r.Context()))
	err := client.StreamChatWithOptions(messages, nil, "", &ai.StreamOptions{Context: r.Context()}, func(chunk ai.StreamChunk) {
		if chunk.Type == "text" {
			output.WriteString(chunk.Content)
		}
	})
	if err != nil {
		http.Error(w, "Language model request failed", http.StatusBadGateway)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(map[string]string{"text": output.String()})
}
