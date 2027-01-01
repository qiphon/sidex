package api

import (
	"fmt"

	"github.com/sidex-ai/sidex-server/internal/agent"
	"github.com/sidex-ai/sidex-server/internal/ai"
	"github.com/sidex-ai/sidex-server/internal/compress"
	"github.com/sidex-ai/sidex-server/internal/prompt"
	"github.com/sidex-ai/sidex-server/internal/session"
	"github.com/sidex-ai/sidex-server/internal/tools"
)

// The desktop owns task scheduling, approvals and persistence. Each delegated
// request gets one connection and one private, in-memory transcript. Solo is
// still an ordinary chat session, but may not delegate to another executor.
type teamRole string

func (r teamRole) delegated() bool {
	return r != "" && r != "solo"
}

func (r teamRole) validate(req ChatRequest) error {
	switch r {
	case "", "solo":
		return nil
	case "planner", "summary", "worker", "reviewer":
	default:
		return fmt.Errorf("invalid team role")
	}
	if !req.LocalExec || req.SandboxImage != "" || req.SandboxSetup != "" {
		return fmt.Errorf("team tasks require desktop tool execution")
	}
	switch agent.AgentMode(req.Mode) {
	case agent.ModeAsk, agent.ModePlan, agent.ModeAgent:
		return nil
	default:
		return fmt.Errorf("invalid team mode")
	}
}

func (r teamRole) prompt(cwd string) string {
	var guidance string
	switch r {
	case "worker":
		guidance = "Complete the assigned task only. Use the provided desktop tools with workspace-relative paths. Read files before editing. Respect file scope and report any blocked operations."
	case "reviewer":
		guidance = "Verify the assigned task using only read-only tools with workspace-relative paths. Report findings and unverified checks."
	case "planner":
		guidance = "Plan the requested tasks. Return only the requested structured output. Do not execute tools."
	case "summary":
		guidance = "Summarize task results and verification evidence. Distinguish incomplete or failed work. Do not execute tools."
	}
	if cwd != "" {
		if rules := prompt.LoadRulesPrompt(cwd); rules != "" {
			guidance += "\n\n" + rules
		}
	}
	return guidance
}

func (sc *safeConn) permitsTeamTool(name string, mode agent.AgentMode) bool {
	switch sc.teamRole {
	case "":
		return true
	case "solo":
		switch name {
		case "spawn_agents", "spawn_agent", "subagent", "delegate", "create_agent", "parallel_agents", "send_message", "agent_status", "parallel_plan_execute":
			return false
		}
		return true
	case "worker", "reviewer":
		if !agent.LocalExecTools[name] || !agent.IsToolAllowedInMode(name, mode) || agent.CheckPermission(name, sc.permMode) == agent.PermDeny {
			return false
		}
		switch name {
		case "cwd", "read_file", "list_dir", "tree", "search_files", "grep", "glob", "git_status", "git_log", "git_diff_file":
			return true
		case "write_file", "edit_file", "shell":
			return sc.teamRole == "worker" && mode == agent.ModeAgent
		}
	}
	return false
}

func (sc *safeConn) toolDefs(reg *tools.Registry, mode agent.AgentMode) []ai.ToolDef {
	defs := agent.FilterToolDefs(agent.BuildToolDefs(reg), mode)
	if sc.teamRole == "" {
		return defs
	}
	allowed := defs[:0]
	for _, d := range defs {
		if sc.permitsTeamTool(d.Function.Name, mode) {
			allowed = append(allowed, d)
		}
	}
	return allowed
}

// Do not rely on model compliance with the advertised tools. Reject an
// invalid batch before executing any member, including replayed call IDs.
func (sc *safeConn) checkTeamCalls(calls []ai.ToolCall, mode agent.AgentMode, seen map[string]bool) error {
	for _, tc := range calls {
		if !sc.permitsTeamTool(tc.Function.Name, mode) {
			return fmt.Errorf("tool %s is not allowed for %s in %s mode", tc.Function.Name, sc.teamRole, mode)
		}
		if sc.teamRole.delegated() {
			if tc.ID == "" || seen[tc.ID] {
				return fmt.Errorf("missing or duplicate team tool call ID")
			}
			seen[tc.ID] = true
		}
	}
	return nil
}

// Keep one outstanding operation per task. A rejected edit or command
// terminates this attempt, even if the model already queued another write.
func (sc *safeConn) runDelegatedTools(sess *session.Session, hooks *agent.HookRegistry, calls []ai.ToolCall, turn int, totalCost float64) error {
	local := localExecAdapter{sc: sc}
	for _, tc := range calls {
		if err := sc.requestContext().Err(); err != nil {
			return err
		}
		name := tc.Function.Name
		if fireBeforeToolUseHook(sc, sess, hooks, tc, turn, totalCost) {
			return fmt.Errorf("team operation %s blocked by policy", name)
		}
		if _, looped := agent.DetectLoop(sess.GetMessages(), tc); looped {
			return fmt.Errorf("repeated team operation %s", name)
		}
		sc.WriteJSON(ai.StreamChunk{Type: "tool_running", Content: name, ToolCalls: []ai.ToolCall{tc}})
		// No server fallback. All tool arguments, including reads, must be
		// validated against the assigned workspace by the desktop.
		output, errMsg := local.RunViaClient(tc)
		if errMsg != "" {
			if !agent.ReadOnlyTools[name] {
				return fmt.Errorf("team operation %s failed or was denied", name)
			}
			output = "ERROR: " + errMsg
		}
		if len(output) > 80000 {
			output = compress.SummarizeToolOutput(output, 80000)
		}
		sc.WriteJSON(ai.StreamChunk{Type: "tool_result", Content: output, ToolCalls: []ai.ToolCall{tc}})
		sess.AddMessage(ai.Message{Role: ai.RoleTool, Content: output, ToolCallID: tc.ID, Name: name})
	}
	return nil
}
