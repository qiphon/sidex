//! Machine-local user overrides shared by the workbench and its agent process.
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

pub const LOCATIONS_FILE: &str = "customization-locations.json";

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Rules,
    Skills,
    Hooks,
}

#[derive(Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(default)]
pub struct Locations {
    pub rules: Option<PathBuf>,
    pub skills: Option<PathBuf>,
    pub hooks: Option<PathBuf>,
}

fn read<T: serde::de::DeserializeOwned + Default>(path: &Path) -> Result<T, String> {
    match fs::read(path) {
        Ok(data) => serde_json::from_slice(&data).map_err(|e| format!("{}: {e}", path.display())),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(T::default()),
        Err(e) => Err(format!("{}: {e}", path.display())),
    }
}

fn save(file: &Path, value: &impl Serialize) -> Result<(), String> {
    let dir = file.parent().ok_or("Missing parent folder")?;
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let mut tmp = tempfile::NamedTempFile::new_in(dir).map_err(|e| e.to_string())?;
    serde_json::to_writer_pretty(&mut tmp, value).map_err(|e| e.to_string())?;
    tmp.persist(file).map_err(|e| e.to_string())?;
    Ok(())
}

impl Locations {
    pub fn load(file: &Path) -> Result<Self, String> {
        let locations: Self = read(file)?;
        for path in [&locations.rules, &locations.skills, &locations.hooks]
            .into_iter()
            .flatten()
        {
            if !path.is_absolute() {
                return Err(format!("Expected an absolute path: {}", path.display()));
            }
        }
        Ok(locations)
    }

    pub fn set(file: &Path, kind: Kind, path: Option<PathBuf>) -> Result<(), String> {
        let mut locations = Self::load(file)?;
        if let Some(target) = &path {
            if !target.is_absolute()
                || target
                    .components()
                    .any(|c| c == std::path::Component::ParentDir)
            {
                return Err("Select an absolute path without '..'.".into());
            }
            let meta = fs::metadata(target).map_err(|e| format!("{}: {e}", target.display()))?;
            match kind {
                Kind::Rules | Kind::Skills if !meta.is_dir() => {
                    return Err("Select a folder.".into())
                }
                Kind::Hooks => {
                    if !meta.is_file()
                        || !target
                            .extension()
                            .is_some_and(|ext| ext.eq_ignore_ascii_case("json"))
                    {
                        return Err("Select a hooks JSON file.".into());
                    }
                    HookDocument::read(target)?;
                }
                _ => {}
            }
        }
        match kind {
            Kind::Rules => locations.rules = path,
            Kind::Skills => locations.skills = path,
            Kind::Hooks => locations.hooks = path,
        }
        save(file, &locations)
    }
}

// These are also the types used for execution by the desktop hook commands.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Hook {
    pub name: String,
    pub event: HookEvent,
    pub matchers: Option<HookMatchers>,
    pub action: HookAction,
    pub enabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum HookEvent {
    AfterFileEdit,
    BeforeFileEdit,
    AfterShell,
    AfterAgentTurn,
    OnError,
    BeforeCommit,
    OnSessionStart,
    OnSessionEnd,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HookMatchers {
    pub file_patterns: Option<Vec<String>>,
    pub tool_names: Option<Vec<String>>,
    pub content_match: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum HookAction {
    #[serde(rename = "command")]
    Command {
        command: String,
        args: Option<Vec<String>>,
        cwd: Option<String>,
        timeout_ms: Option<u64>,
    },
    #[serde(rename = "script")]
    Script {
        path: String,
        timeout_ms: Option<u64>,
    },
    #[serde(rename = "inject_message")]
    InjectMessage {
        content: String,
        role: Option<String>,
    },
    #[serde(rename = "reject")]
    Reject { reason: String },
}

/// Keep extra fields and agent entries intact when a desktop hook is edited.
#[derive(Debug, Default, Deserialize, Serialize)]
pub struct HookDocument {
    pub hooks: Vec<Value>,
    #[serde(flatten)]
    other: serde_json::Map<String, Value>,
}

impl HookDocument {
    pub fn read(path: &Path) -> Result<Self, String> {
        let doc: Self = read(path)?;
        doc.desktop_hooks()
            .map_err(|e| format!("{}: {e}", path.display()))?;
        for hook in doc.hooks.iter().filter(|hook| hook.get("event").is_none()) {
            // The agent server uses an events array and an inline command or builtin.
            let nonempty = |v: &Value| v.as_str().is_some_and(|s| !s.trim().is_empty());
            if !nonempty(&hook["name"])
                || !hook["events"]
                    .as_array()
                    .is_some_and(|events| !events.is_empty() && events.iter().all(nonempty))
                || !(nonempty(&hook["command"]) || nonempty(&hook["builtin"]))
                || hook.get("enabled").is_some_and(|v| !v.is_boolean())
            {
                return Err(format!("Invalid hook in {}", path.display()));
            }
        }
        Ok(doc)
    }

    pub fn read_desktop(path: &Path) -> Result<Vec<Hook>, String> {
        let doc: Self = read(path)?;
        doc.desktop_hooks()
    }

    fn desktop_hooks(&self) -> Result<Vec<Hook>, String> {
        let mut hooks = Vec::<Hook>::new();
        for entry in &self.hooks {
            if entry.get("event").is_none() {
                continue;
            }
            let hook = Hook::deserialize(entry).map_err(|e| e.to_string())?;
            if let Some(old) = hooks.iter_mut().find(|h| h.name == hook.name) {
                *old = hook;
            } else {
                hooks.push(hook);
            }
        }
        Ok(hooks)
    }

    pub fn save(&self, path: &Path) -> Result<(), String> {
        save(path, self)
    }
}
