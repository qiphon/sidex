package api

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/sidex-ai/sidex-server/internal/agent"
)

func TestLoadSessionHooks(t *testing.T) {
	root := t.TempDir()
	t.Setenv("SIDEX_CUSTOMIZATION_LOCATIONS", filepath.Join(root, "customization-locations.json"))
	custom := filepath.Join(root, "自定义.json")
	project := filepath.Join(root, "project")
	if err := os.MkdirAll(filepath.Join(project, ".sidex"), 0700); err != nil {
		t.Fatal(err)
	}
	write := func(p, s string) {
		t.Helper()
		if err := os.WriteFile(p, []byte(s), 0600); err != nil {
			t.Fatal(err)
		}
	}
	data, err := json.Marshal(map[string]string{"hooks": custom})
	if err != nil {
		t.Fatal(err)
	}
	write(os.Getenv("SIDEX_CUSTOMIZATION_LOCATIONS"), string(data))
	write(custom, `{"hooks":[{"name":"active","events":["after_edit"],"builtin":"auto_format"},{"name":"off","events":["on_error"],"builtin":"auto_format","enabled":false}]}`)
	write(filepath.Join(project, ".sidex/hooks.json"), `{"hooks":[{"name":"project","events":["after_shell"],"builtin":"auto_format"}]}`)
	registry := agent.NewHookRegistry()
	loadSessionHooks(registry, project)
	if !registry.HasHandlers(agent.HookAfterEdit) || registry.HasHandlers(agent.HookOnError) || !registry.HasHandlers(agent.HookAfterShell) {
		t.Fatal("expected user and project hooks, without disabled entries")
	}
	write(os.Getenv("SIDEX_CUSTOMIZATION_LOCATIONS"), "{}")
	registry = agent.NewHookRegistry()
	loadSessionHooks(registry, project)
	if registry.HasHandlers(agent.HookAfterEdit) || !registry.HasHandlers(agent.HookAfterShell) {
		t.Fatal("reset did not clear user override")
	}
}
