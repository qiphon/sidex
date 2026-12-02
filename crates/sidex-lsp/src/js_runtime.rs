//! Explicit JS engine selection for language services and the extension host.
use std::{path::Path, process::{Command, Stdio}};

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum JsRuntimeKind {
    #[default]
    Node,
    Bun,
}

impl JsRuntimeKind {
    pub fn from_preference(value: Option<&str>) -> Self {
        if value.is_some_and(|v| v.eq_ignore_ascii_case("bun")) { Self::Bun } else { Self::Node }
    }

    /// Desktop defaults to Bun, with Node as its compatible fallback.
    /// A role-specific choice overrides the shared preference.
    pub fn desktop_runtime_order(role: Option<&str>, shared: Option<&str>) -> &'static [Self] {
        match Self::from_preference(role.or(shared).or(Some("bun"))) {
            Self::Bun => &[Self::Bun, Self::Node],
            Self::Node => &[Self::Node],
        }
    }

    pub fn as_str(self) -> &'static str {
        match self { Self::Node => "node", Self::Bun => "bun" }
    }

    pub fn extension_host_args(self) -> &'static [&'static str] {
        match self { Self::Node => &["--max-old-space-size=3072"], Self::Bun => &["--no-install"] }
    }

    pub fn tsserver_args(self) -> &'static [&'static str] {
        match self { Self::Node => &[], Self::Bun => &["--no-install"] }
    }
}

/// A version string alone cannot distinguish Node and Bun. Do not pass
/// Node-specific flags to an executable merely because it runs --version.
pub fn probe_runtime(binary: &Path, kind: JsRuntimeKind) -> Option<String> {
    let output = Command::new(binary)
        .args(kind.tsserver_args())
        .args(["-e", "if(process.versions.bun)console.log('bun:'+process.versions.bun);else if(process.versions.node)console.log('node:'+process.version);"])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output().ok()?;
    if !output.status.success() { return None; }
    let stdout = String::from_utf8(output.stdout).ok()?;
    let (engine, version) = stdout.trim().split_once(':')?;
    (engine == kind.as_str() && !version.is_empty()).then(|| version.to_owned())
}
