package tools

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/sidex-ai/sidex-server/internal/prompt"
)

func TestUserLocationsInAgent(t *testing.T) {
	root := t.TempDir()
	t.Setenv("SIDEX_HOME", filepath.Join(root, "profile"))
	locations := filepath.Join(root, "customization-locations.json")
	t.Setenv("SIDEX_CUSTOMIZATION_LOCATIONS", locations)
	write := func(path, body string) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(body), 0600); err != nil {
			t.Fatal(err)
		}
	}
	rules := filepath.Join(root, "自定义 规则")
	skills := filepath.Join(root, "自定义 技能")
	workspace := filepath.Join(root, "project")
	write(filepath.Join(root, "profile/rules/default.md"), "old rule")
	write(filepath.Join(workspace, ".sidex/rules/local.md"), "project rule")
	write(filepath.Join(rules, "rule.mdc"), "user rule")
	write(filepath.Join(skills, "example/SKILL.md"), "---\nname: example\n---\nuser skill")
	data, err := json.Marshal(map[string]string{"rules": rules, "skills": skills})
	if err != nil {
		t.Fatal(err)
	}
	write(locations, string(data))
	text := prompt.LoadRulesPrompt(workspace)
	if !strings.Contains(text, "user rule") || !strings.Contains(text, "project rule") || strings.Contains(text, "old rule") {
		t.Errorf("unexpected rules: %s", text)
	}
	registry := NewRegistry(workspace)
	run := func() string { return registry.invokeSkill(map[string]interface{}{"name": "example"}).Output }
	if got := run(); !strings.Contains(got, "user skill") {
		t.Errorf("missing user skill: %v", got)
	}
	write(filepath.Join(workspace, ".sidex/skills/example.md"), "project skill")
	if got := run(); !strings.Contains(got, "project skill") {
		t.Errorf("missing project override: %s", got)
	}
	write(locations, "{}")
	if text := prompt.LoadRulesPrompt(workspace); !strings.Contains(text, "old rule") || strings.Contains(text, "user rule") {
		t.Fatal(text)
	}
}
