//! Explicit JS engine selection for language services and the extension host.
use std::{path::Path, process::{Command, Stdio}};

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum JsRuntimeKind {
    Node,
    #[default]
    Bun,
}

impl JsRuntimeKind {
    pub fn from_preference(_value: Option<&str>) -> Self {
        Self::Bun
    }

    /// There is no Node fallback, including for legacy preference values.
    pub fn desktop_runtime_order(_role: Option<&str>, _shared: Option<&str>) -> &'static [Self] {
        &[Self::Bun]
    }

    pub fn as_str(self) -> &'static str {
        match self { Self::Node => "node", Self::Bun => "bun" }
    }

    pub fn extension_host_args(self) -> &'static [&'static str] {
        &["--no-install"]
    }

    pub fn tsserver_args(self) -> &'static [&'static str] {
        &["--no-install"]
    }
}

/// A version string alone cannot distinguish Node and Bun. Do not pass
/// Node-specific flags to an executable merely because it runs --version.
pub fn probe_runtime(binary: &Path, kind: JsRuntimeKind) -> Option<String> {
    if kind != JsRuntimeKind::Bun { return None; }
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
