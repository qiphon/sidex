package api

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/sidex-ai/sidex-server/internal/agent"
	"github.com/sidex-ai/sidex-server/internal/ai"
	"github.com/sidex-ai/sidex-server/internal/localexec"
)

func teamConnection(t *testing.T, role, mode string, model http.HandlerFunc) *websocket.Conn {
	t.Helper()
	provider := httptest.NewServer(model)
	t.Cleanup(provider.Close)
	t.Setenv("SIDEX_DATA_DIR", t.TempDir())
	t.Setenv("SIDEX_NO_AUTH", "1")
	t.Setenv("OPENROUTER_BASE_URL", provider.URL)
	t.Setenv("OPENROUTER_API_KEY", "mock")
	c := dialWS(t, bootTestServer(t))
	if err := c.WriteJSON(map[string]any{
		"sidex_team_role": role, "mode": mode, "local_exec": true, "model": "test-model", "session_id": "team-test", "cwd": t.TempDir(), "message": "Check startup behavior.",
	}); err != nil {
		t.Fatal(err)
	}
	_ = c.SetReadDeadline(time.Now().Add(4 * time.Second))
	return c
}

func readTeamFrame(t *testing.T, c *websocket.Conn) map[string]any {
	t.Helper()
	var frame map[string]any
	if err := c.ReadJSON(&frame); err != nil {
		t.Fatal(err)
	}
	return frame
}

func replyTeamTool(w http.ResponseWriter, name string) {
	fmt.Fprintf(w, "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"a\",\"function\":{\"name\":%q,\"arguments\":\"{}\"}}]},\"finish_reason\":\"tool_calls\"}]}\n\ndata: [DONE]\n\n", name)
}

func TestTeamServerRestrictsModelAndDispatch(t *testing.T) {
	for _, tc := range []struct{ role, mode, blocked string }{
		{"planner", "agent", "read_file"}, {"summary", "agent", "shell"}, {"worker", "ask", "edit_file"}, {"worker", "plan", "shell"},
		{"reviewer", "agent", "write_file"}, {"worker", "agent", "spawn_agents"}, {"worker", "agent", "enter_worktree"}, {"solo", "agent", "parallel_plan_execute"},
	} {
		t.Run(tc.role+"-"+tc.mode+"-"+tc.blocked, func(t *testing.T) {
			var calls atomic.Int32
			c := teamConnection(t, tc.role, tc.mode, func(w http.ResponseWriter, r *http.Request) {
				var body struct{ Tools []ai.ToolDef }
				if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
					t.Error(err)
				}
				if calls.Add(1) > 1 {
					http.Error(w, "unexpected follow-up", 400)
					return
				}
				for _, d := range body.Tools {
					switch d.Function.Name {
					case tc.blocked, "spawn_agents", "parallel_plan_execute", "send_message", "agent_status":
						t.Errorf("advertised forbidden tool %s", d.Function.Name)
					}
				}
				if (tc.role == "planner" || tc.role == "summary") && len(body.Tools) > 0 {
					t.Error("text role got tools")
				}
				replyTeamTool(w, tc.blocked)
			})
			for {
				f := readTeamFrame(t, c)
				switch f["type"] {
				case "tool_request", "permission_request", "done":
					t.Fatalf("forbidden call reached client or completed: %v", f)
				case "error":
					if calls.Load() != 1 || !strings.Contains(fmt.Sprint(f["error"]), tc.blocked) {
						t.Fatalf("expected explicit tool error, got %v", f)
					}
					return
				}
			}
		})
	}
}

func TestTeamWorkerUsesLocalBrokerAndReportsUnknownPrice(t *testing.T) {
	var calls atomic.Int32
	c := teamConnection(t, "worker", "agent", func(w http.ResponseWriter, r *http.Request) {
		data, _ := io.ReadAll(r.Body)
		if calls.Add(1) == 1 {
			replyTeamTool(w, "edit_file")
			return
		}
		if !strings.Contains(string(data), "local-result") {
			t.Error("missing local tool response")
		}
		io.WriteString(w, "data: {\"choices\":[{\"delta\":{\"content\":\"finished\"},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":14,\"completion_tokens\":4,\"total_tokens\":18}}\n\ndata: [DONE]\n\n")
	})
	tool, cost := false, false
	for {
		f := readTeamFrame(t, c)
		switch f["type"] {
		case "permission_request", "error":
			t.Fatalf("expected local tool approval via tool_request, got %v", f)
		case "tool_request":
			if tool || f["name"] != "edit_file" {
				t.Fatalf("unexpected tool %v", f)
			}
			tool = true
			if err := c.WriteJSON(map[string]any{"type": "tool_response", "tool_call_id": f["tool_call_id"], "output": "local-result"}); err != nil {
				t.Fatal(err)
			}
		case "cost_update":
			cost = f["pricing_known"] == false
		case "done":
			if !tool || !cost || calls.Load() != 2 {
				t.Fatalf("tool %v price %v calls %d", tool, cost, calls.Load())
			}
			return
		}
	}
}

func TestTeamClosingSocketCancelsProvider(t *testing.T) {
	for _, role := range []string{"worker", "solo"} {
		t.Run(role, func(t *testing.T) {
			cancelled, started, finish := make(chan struct{}), make(chan struct{}), make(chan struct{})
			defer close(finish)
			c := teamConnection(t, role, "agent", func(w http.ResponseWriter, r *http.Request) {
				io.Copy(io.Discard, r.Body)
				close(started)
				select {
				case <-r.Context().Done():
					close(cancelled)
				case <-finish:
				}
			})
			select {
			case <-started:
			case <-time.After(2 * time.Second):
				t.Fatal("provider did not start")
			}
			c.Close()
			select {
			case <-cancelled:
			case <-time.After(time.Second):
				t.Fatal("model stream continued after closing WS")
			}
		})
	}
}

func TestTeamRejectsUnscopedRequests(t *testing.T) {
	t.Setenv("SIDEX_DATA_DIR", t.TempDir())
	t.Setenv("SIDEX_NO_AUTH", "1")
	t.Setenv("OPENROUTER_BASE_URL", "http://127.0.0.1:0")
	s := bootTestServer(t)
	for _, body := range []map[string]any{
		{"sidex_team_role": "worker", "mode": "agent"},
		{"sidex_team_role": "unknown", "mode": "agent", "local_exec": true},
		{"sidex_team_role": "worker", "mode": "debug", "local_exec": true},
		{"sidex_team_role": "worker", "mode": "agent", "local_exec": true, "sandbox_setup": "echo example"},
	} {
		c := dialWS(t, s)
		body["cwd"] = t.TempDir()
		body["model"] = "test-model"
		if err := c.WriteJSON(body); err != nil {
			t.Fatal(err)
		}
		_ = c.SetReadDeadline(time.Now().Add(2 * time.Second))
		if f := readTeamFrame(t, c); f["type"] != "error" {
			t.Errorf("accepted invalid request %#v", f)
		}
		c.Close()
	}
}

func TestTeamRejectsReplayedToolID(t *testing.T) {
	c := teamConnection(t, "worker", "agent", func(w http.ResponseWriter, r *http.Request) {
		replyTeamTool(w, "read_file")
	})
	requests := 0
	for {
		f := readTeamFrame(t, c)
		switch f["type"] {
		case "tool_request":
			requests++
			if requests > 1 {
				t.Fatal("same tool request dispatched twice")
			}
			if err := c.WriteJSON(map[string]any{"type": "tool_response", "tool_call_id": f["tool_call_id"], "output": "ok"}); err != nil {
				t.Fatal(err)
			}
		case "error":
			if requests != 1 || !strings.Contains(fmt.Sprint(f["error"]), "tool call ID") {
				t.Fatalf("unexpected error %v", f)
			}
			return
		case "done":
			t.Fatal("replay marked complete")
		}
	}
}

func TestDisconnectReleasesApprovalAndLocalToolWaiters(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	c := &safeConn{ctx: ctx, broker: localexec.NewBroker(), permBroker: agent.NewPermissionBroker()}
	pending := c.broker.Register("tool")
	approval := c.permBroker.Register("approval")
	cancel()
	if _, err := c.broker.WaitContext(ctx, "tool", pending, 100*time.Millisecond); err != context.Canceled || c.broker.InFlight() != 0 {
		t.Errorf("pending local waiter on disconnect: %v", err)
	}
	if _, ok := c.permBroker.WaitContext(ctx, "approval", approval, 100*time.Millisecond); ok {
		t.Fatal("cancelled approval accepted")
	}
}

func TestTeamToolFailureStopsWrites(t *testing.T) {
	var calls atomic.Int32
	c := teamConnection(t, "worker", "agent", func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		io.WriteString(w, "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"a\",\"function\":{\"name\":\"write_file\",\"arguments\":\"{}\"}},{\"index\":1,\"id\":\"b\",\"function\":{\"name\":\"shell\",\"arguments\":\"{}\"}}]},\"finish_reason\":\"tool_calls\"}]}\n\ndata: [DONE]\n\n")
	})
	requests := 0
	for {
		f := readTeamFrame(t, c)
		switch f["type"] {
		case "tool_request":
			requests++
			if requests > 1 {
				t.Fatal("second write dispatched after denied operation")
			}
			if err := c.WriteJSON(map[string]any{"type": "tool_response", "tool_call_id": f["tool_call_id"], "error": "approval rejected"}); err != nil {
				t.Fatal(err)
			}
		case "error":
			if requests != 1 || calls.Load() != 1 || !strings.Contains(fmt.Sprint(f["error"]), "write_file") {
				t.Fatalf("unexpected error %v", f)
			}
			return
		case "done":
			t.Fatal("failed write marked complete")
		}
	}
}

func TestTeamInterruptedStreamIsNotSuccess(t *testing.T) {
	for _, reply := range []string{"data: {\"choices\":[{\"delta\":{\"content\":\"halfway\"}}]}\n\n", "data: [DONE]\n\n"} {
		c := teamConnection(t, "summary", "agent", func(w http.ResponseWriter, r *http.Request) {
			io.WriteString(w, reply)
		})
		for {
			f := readTeamFrame(t, c)
			if f["type"] == "error" {
				break
			}
			if f["type"] == "done" {
				t.Error("interrupted or empty stream reported success")
				break
			}
		}
	}
}

func TestTeamStreamWithBrokenToolDeltaIsNotDispatched(t *testing.T) {
	c := teamConnection(t, "worker", "agent", func(w http.ResponseWriter, r *http.Request) {
		io.WriteString(w, "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"a\",\"function\":{\"name\":\"write_file\",\"arguments\":\"{}\"}}]}}]}\n\ndata: {broken\n\ndata: {\"choices\":[{\"delta\":{},\"finish_reason\":\"tool_calls\"}]}\n\ndata: [DONE]\n\n")
	})
	for {
		f := readTeamFrame(t, c)
		switch f["type"] {
		case "error":
			return
		case "done", "tool_request":
			t.Fatalf("accepted broken call %v", f)
		}
	}
}

// Two attempts may receive identical provider call IDs. A response belongs
// only to the connection that requested it, even if client session IDs match.
func TestTeamParallelAttemptsIsolateConversationsAndToolCalls(t *testing.T) {
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		payload, _ := io.ReadAll(r.Body)
		body := string(payload)
		a, b := strings.Contains(body, "task-A"), strings.Contains(body, "task-B")
		if a == b {
			t.Error("unexpected or shared transcript")
		}
		id := "A"
		if b {
			id = "B"
		}
		if strings.Contains(body, "answer-") {
			if !strings.Contains(body, "answer-"+id) {
				t.Error("crossed tool response")
			}
			fmt.Fprintf(w, "data: {\"choices\":[{\"delta\":{\"content\":\"done-%s\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n", id)
			return
		}
		replyTeamTool(w, "read_file")
	}))
	t.Cleanup(provider.Close)
	t.Setenv("SIDEX_DATA_DIR", t.TempDir())
	t.Setenv("SIDEX_NO_AUTH", "1")
	t.Setenv("OPENROUTER_BASE_URL", provider.URL)
	t.Setenv("OPENROUTER_API_KEY", "mock")
	server := bootTestServer(t)
	conns := map[string]*websocket.Conn{}
	for _, id := range []string{"A", "B"} {
		c := dialWS(t, server)
		conns[id] = c
		_ = c.SetReadDeadline(time.Now().Add(4 * time.Second))
		if err := c.WriteJSON(map[string]any{"sidex_team_role": "worker", "mode": "agent", "permission_mode": "plan_only", "local_exec": true, "model": "test-model", "session_id": "same-id", "cwd": t.TempDir(), "message": "task-" + id}); err != nil {
			t.Fatal(err)
		}
	}
	sessions := map[any]bool{}
	for _, id := range []string{"A", "B"} {
		for {
			f := readTeamFrame(t, conns[id])
			if f["type"] == "session" {
				sessions[f["content"]] = true
			}
			if f["type"] == "tool_request" && f["tool_call_id"] == "a" {
				break
			}
			if f["type"] == "error" || f["type"] == "done" {
				t.Fatalf("unexpected frame %v", f)
			}
		}
	}
	if len(sessions) != 2 || sessions["same-id"] {
		t.Fatal("expected two separate ephemeral sessions")
	}
	for _, id := range []string{"B", "A"} {
		c := conns[id]
		if err := c.WriteJSON(map[string]any{"type": "tool_response", "tool_call_id": "a", "output": "answer-" + id}); err != nil {
			t.Fatal(err)
		}
		answer := ""
		for {
			f := readTeamFrame(t, c)
			if f["type"] == "text" {
				answer += fmt.Sprint(f["content"])
			}
			if f["type"] == "error" {
				t.Fatalf("unexpected frame %v", f)
			}
			if f["type"] == "done" {
				break
			}
		}
		if answer != "done-"+id {
			t.Fatalf("crossed answer %q for %s", answer, id)
		}
	}
}

func TestTeamSoloKeepsDebugWithoutEscalatingAskOrPlan(t *testing.T) {
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "end of debug mode test", 400)
	}))
	t.Cleanup(provider.Close)
	t.Setenv("SIDEX_DATA_DIR", t.TempDir())
	t.Setenv("SIDEX_NO_AUTH", "1")
	t.Setenv("OPENROUTER_BASE_URL", provider.URL)
	t.Setenv("OPENROUTER_API_KEY", "mock")
	server := bootTestServer(t)
	for _, mode := range []string{"agent", "ask", "plan"} {
		c := dialWS(t, server)
		_ = c.SetReadDeadline(time.Now().Add(4 * time.Second))
		if err := c.WriteJSON(map[string]any{"sidex_team_role": "solo", "mode": mode, "local_exec": true, "model": "test-model", "cwd": t.TempDir(), "message": "/debug sticky window"}); err != nil {
			t.Fatal(err)
		}
		debug := false
		for {
			f := readTeamFrame(t, c)
			if f["type"] == "mode_change" && f["mode"] == "debug" {
				debug = true
			}
			if f["type"] == "error" || f["type"] == "done" {
				break
			}
		}
		if debug != (mode == "agent") {
			t.Errorf("mode=%s, changed to debug=%t", mode, debug)
		}
	}
}
