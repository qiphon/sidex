//! One persistent Oxlint language server per workspace, independent of TSRS.

use crate::{stdio_process::StdioProcess, tsserver::decode_file_uri};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
};

pub struct OxlintSession {
    client: StdioProcess,
    root: PathBuf,
    documents: HashMap<String, i32>,
}

impl OxlintSession {
    pub fn start(bun: &str, cli: &Path, root_uri: &str) -> Result<Self, String> {
        let root = decode_file_uri(root_uri)?;
        let cli = cli.to_str().ok_or("Invalid Oxlint path")?;
        // Oxlint enables pull diagnostics when refresh support is advertised. It reads
        // the project's configuration directly, without a workspace/configuration round trip.
        let client = StdioProcess::start_with_workspace_capabilities(
            "oxlint",
            bun,
            &["--no-install", cli, "--lsp"],
            root_uri,
            &json!({"workspaceFolders":true, "configuration":false, "diagnostics":{"refreshSupport":true}}),
        )?;
        if !client.capabilities()["diagnosticProvider"].is_object() {
            return Err("Oxlint did not negotiate pull diagnostics".into());
        }
        Ok(Self {
            client,
            root,
            documents: HashMap::new(),
        })
    }

    pub fn lint(&mut self, uri: &str, language: &str, text: &str) -> Result<Vec<Value>, String> {
        if !decode_file_uri(uri)?.starts_with(&self.root) {
            return Err("Document is outside the Oxlint workspace".into());
        }
        if let Some(version) = self.documents.get_mut(uri) {
            *version = version
                .checked_add(1)
                .ok_or("Oxlint document version overflow")?;
            self.client.notify(
                "textDocument/didChange",
                json!({
                    "textDocument":{"uri":uri,"version":*version}, "contentChanges":[{"text":text}]
                }),
            )?;
        } else {
            self.client.notify(
                "textDocument/didOpen",
                json!({
                    "textDocument":{"uri":uri,"languageId":language,"version":1,"text":text}
                }),
            )?;
            self.documents.insert(uri.into(), 1);
        }
        let mut report = self.client.request(
            "textDocument/diagnostic",
            json!({"textDocument":{"uri":uri}}),
        )?;
        match report["items"].take() {
            Value::Array(items) => Ok(items),
            _ => Err("Invalid Oxlint diagnostic report".into()),
        }
    }

    pub fn quick_fixes(&mut self, uri: &str, range: &Value) -> Result<Vec<Value>, String> {
        if !self.documents.contains_key(uri) {
            return Ok(Vec::new());
        }
        let result = self.client.request(
            "textDocument/codeAction",
            json!({
                "textDocument": {"uri":uri}, "range":range,
                "context":{"diagnostics":[], "only":["quickfix"]}
            }),
        )?;
        Ok(match result {
            Value::Array(actions) => actions,
            _ => Vec::new(),
        })
    }

    pub fn close(&mut self, uri: &str) -> Result<(), String> {
        if self.documents.remove(uri).is_some() {
            self.client
                .notify("textDocument/didClose", json!({"textDocument":{"uri":uri}}))?;
        }
        Ok(())
    }

    pub fn is_empty(&self) -> bool {
        self.documents.is_empty()
    }
}
