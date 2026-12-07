//! Native TypeScript language service (Oxc TSRS) using the standard LSP.

use crate::{
    document_sync::compute_incremental_changes,
    stdio_process::StdioProcess,
    tsserver::{decode_file_uri, project_root, record_workspace_alias, restore_workspace_paths},
};
use serde_json::{json, Value};
use std::{collections::HashMap, path::{Path, PathBuf}};

/// Prefer native TSRS only when the binary and WASM component are present.
/// Auto retains the established tsserver fallback on native request errors.
pub fn select_backend(preference: Option<&str>, native_available: bool, wasm_available: bool) -> &'static str {
    if !native_available || !wasm_available { return "tsserver"; }
    match preference {
        Some("tsserver" | "legacy") => "tsserver",
        Some("tsrs") => "tsrs",
        _ => "auto",
    }
}

pub struct TsrsSession {
    client: StdioProcess,
    documents: HashMap<String, (String, String, u32)>,
    workspace_aliases: HashMap<PathBuf, PathBuf>,
}

impl TsrsSession {
    pub fn start(binary: &str, root_uri: &str) -> Result<Self, String> {
        let started = std::time::Instant::now();
        let failure = crate::startup_log::StartupFailure::new("tsrs", started);
        log::info!(target: "sidex_navigation", "[Startup] service=tsrs state=starting elapsed_ms=0");
        let client = StdioProcess::start("tsrs", binary, &["--lsp", "-stdio"], root_uri)?;
        if let Some(encoding) = client
            .capabilities()
            .get("positionEncoding")
            .and_then(Value::as_str)
        {
            if encoding != "utf-16" {
                return Err(format!("unsupported TSRS position encoding: {encoding}"));
            }
        }
        log::info!(target: "sidex_navigation", "[Startup] service=tsrs state=ready elapsed_ms={}", started.elapsed().as_millis());
        failure.complete();
        let mut workspace_aliases = HashMap::new();
        if let Ok(root) = decode_file_uri(root_uri) {
            record_workspace_alias(&root, &mut workspace_aliases);
        }
        Ok(Self {
            client,
            documents: HashMap::new(),
            workspace_aliases,
        })
    }

    pub fn sync(&mut self, uri: &str, language: &str, text: &str) -> Result<(), String> {
        if let Some((old_language, old_text, version)) = self.documents.get(uri) {
            if old_language == language && old_text == text {
                return Ok(());
            }
            if old_language != language {
                self.close(uri)?;
            } else {
                let version = version.checked_add(1).ok_or("document version overflow")?;
                let sync = self.client.capabilities().get("textDocumentSync");
                let incremental = sync.and_then(|v| v.as_u64().or_else(|| v.get("change").and_then(Value::as_u64))) == Some(2);
                let changes = if incremental {
                    serde_json::to_value(compute_incremental_changes(old_text, text)).map_err(|e| e.to_string())?
                } else {
                    json!([{ "text": text }])
                };
                self.client.notify("textDocument/didChange", json!({"textDocument":{"uri":uri,"version":version},"contentChanges":changes}))?;
                self.documents
                    .insert(uri.into(), (language.into(), text.into(), version));
                return Ok(());
            }
        }
        self.client.notify(
            "textDocument/didOpen",
            json!({"textDocument":{"uri":uri,"languageId":language,"version":1,"text":text}}),
        )?;
        self.documents
            .insert(uri.into(), (language.into(), text.into(), 1));
        Ok(())
    }

    pub fn close(&mut self, uri: &str) -> Result<(), String> {
        if self.documents.remove(uri).is_some() {
            self.client
                .notify("textDocument/didClose", json!({"textDocument":{"uri":uri}}))?;
        }
        Ok(())
    }

    pub fn request(&mut self, method: &str, params: Value) -> Result<Value, String> {
        let capability = match method {
            "textDocument/completion" => "completionProvider",
            "textDocument/hover" => "hoverProvider",
            "textDocument/definition" => "definitionProvider",
            "textDocument/references" => "referencesProvider",
            "textDocument/rename" => "renameProvider",
            "textDocument/documentSymbol" => "documentSymbolProvider",
            "textDocument/signatureHelp" => "signatureHelpProvider",
            "textDocument/typeDefinition" => "typeDefinitionProvider",
            "textDocument/implementation" => "implementationProvider",
            "textDocument/declaration" => "declarationProvider",
            "textDocument/documentHighlight" => "documentHighlightProvider",
            "textDocument/formatting" => "documentFormattingProvider",
            "textDocument/rangeFormatting" => "documentRangeFormattingProvider",
            "textDocument/foldingRange" => "foldingRangeProvider",
            "textDocument/diagnostic" => "diagnosticProvider",
            "textDocument/inlayHint" => "inlayHintProvider",
            "textDocument/codeAction" => "codeActionProvider",
            _ => return Err(format!("unsupported TSRS request: {method}")),
        };
        if !self
            .client
            .capabilities()
            .get(capability)
            .is_some_and(|v| v == true || v.is_object())
        {
            return Err(format!("TSRS does not advertise {capability}"));
        }
        let mut result = self.client.request(method, params)?;
        restore_workspace_paths(&mut result, &self.workspace_aliases);
        Ok(result)
    }
}

/// Navigation through the bundled LSP when the extension component is unavailable.
#[derive(Default)]
pub struct DirectTsrsNavigation {
    session: Option<(PathBuf, PathBuf, TsrsSession)>,
}

impl DirectTsrsNavigation {
    pub fn definition<'a>(
        &mut self,
        binary: &Path,
        uri: &str,
        (line, character): (u32, u32),
        documents: impl IntoIterator<Item = (&'a str, &'a str, &'a str)>,
        folders: &[String],
    ) -> Result<Vec<Value>, String> {
        let file = decode_file_uri(uri)?;
        let root = project_root(&file, folders).ok_or("TSRS: no workspace root")?;
        if !self.session.as_ref().is_some_and(|(path, project, _)| path == binary && project == &root) {
            let root_uri = url::Url::from_directory_path(&root).map_err(|()| "TSRS: invalid workspace root")?;
            let executable = binary.to_str().ok_or("TSRS: invalid executable path")?;
            self.session = Some((binary.to_owned(), root.clone(), TsrsSession::start(executable, root_uri.as_str())?));
        }
        let (_, _, session) = self.session.as_mut().ok_or("TSRS: session unavailable")?;
        let result = (|| {
            for (doc_uri, language, text) in documents {
                if decode_file_uri(doc_uri).is_ok_and(|path| path.starts_with(&root)) {
                    session.sync(doc_uri, language, text)?;
                }
            }
            session.request("textDocument/definition", json!({
                "textDocument": { "uri": uri },
                "position": { "line": line, "character": character }
            }))
        })();
        if result.is_err() {
            self.reset();
        }
        let result = result?;
        let locations = result.as_array().map_or_else(|| std::slice::from_ref(&result), Vec::as_slice);
        Ok(locations.iter().filter_map(|location| {
            let uri = location.get("uri").or_else(|| location.get("targetUri"))?.as_str()?;
            let range = location.get("range").or_else(|| location.get("targetSelectionRange"))?;
            Some(json!({ "uri": uri, "range": range }))
        }).collect())
    }

    pub fn close(&mut self, uri: &str) {
        if let Some((_, _, session)) = self.session.as_mut() {
            if session.close(uri).is_err() {
                self.reset();
            }
        }
    }

    pub fn reset(&mut self) {
        self.session = None;
    }
}

pub fn is_typescript_language(language: &str) -> bool {
    matches!(
        language,
        "typescript" | "typescriptreact" | "javascript" | "javascriptreact"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn native_session() -> (TsrsSession, String) {
        let binary = std::env::var("SIDEX_TSRS_BINARY").expect("set SIDEX_TSRS_BINARY");
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/tsrs");
        let root = format!(
            "file:///{}",
            path.to_string_lossy()
                .replace('\\', "/")
                .trim_start_matches('/')
        );
        (TsrsSession::start(&binary, &root).unwrap(), root)
    }

    // Void's smoke tests use editor cursor positions. This adapter uses a
    // marker to construct the same UTF-16 position for the native LSP.
    fn open_marked(service: &mut TsrsSession, uri: &str, source: &str) -> Value {
        let (before, after) = source.split_once("/*caret*/").expect("cursor marker");
        let line = before.bytes().filter(|b| *b == b'\n').count();
        let character = before
            .rsplit('\n')
            .next()
            .unwrap_or("")
            .encode_utf16()
            .count();
        service
            .sync(uri, "typescript", &format!("{before}{after}"))
            .unwrap();
        json!({"textDocument":{"uri":uri},"position":{"line":line,"character":character}})
    }

    #[test]
    #[ignore = "requires pinned TSRS executable; run with SIDEX_TSRS_BINARY"]
    fn real_tsrs_basic_variable_completion_and_signature_help() {
        let (mut service, root) = native_session();
        let uri = format!("{root}/a.ts");
        let params = open_marked(&mut service, &uri, "const myValue = 1;\nmyV/*caret*/");
        let completed = service.request("textDocument/completion", params).unwrap();
        assert!(completed.to_string().contains("myValue"), "{completed}");
        let params = open_marked(
            &mut service,
            &uri,
            "function add(a: number, b: number) { return a+b; }\nadd(1, /*caret*/)",
        );
        let signature = service
            .request("textDocument/signatureHelp", params)
            .unwrap();
        assert!(signature.to_string().contains("add"), "{signature}");
        assert_eq!(signature["activeParameter"], 1);
    }

    #[test]
    #[ignore = "requires pinned TSRS executable; run with SIDEX_TSRS_BINARY"]
    fn real_tsrs_diagnostics_clear_after_unsaved_correction() {
        let (mut service, root) = native_session();
        let uri = format!("{root}/a.ts");
        let params = json!({"textDocument":{"uri":uri}});
        service
            .sync(&uri, "typescript", "const value: string = 1;")
            .unwrap();
        let invalid = service
            .request("textDocument/diagnostic", params.clone())
            .unwrap();
        assert!(invalid.to_string().contains("2322"), "{invalid}");
        service
            .sync(&uri, "typescript", "const value: string = 'ok';")
            .unwrap();
        let corrected = service.request("textDocument/diagnostic", params).unwrap();
        assert!(!corrected.to_string().contains("2322"), "{corrected}");
        service.close(&uri).unwrap();
    }

    #[test]
    #[ignore = "requires pinned TSRS executable; run with SIDEX_TSRS_BINARY"]
    fn real_tsrs_formatting_and_document_symbols() {
        let (mut service, root) = native_session();
        let uri = format!("{root}/a.ts");
        service
            .sync(&uri, "typescript", "function demo(){return 1;}")
            .unwrap();
        let edits = service
            .request(
                "textDocument/formatting",
                json!({"textDocument":{"uri":uri},"options":{"tabSize":2,"insertSpaces":true}}),
            )
            .unwrap();
        assert!(edits.as_array().is_some_and(|a| !a.is_empty()), "{edits}");
        let symbols = service
            .request(
                "textDocument/documentSymbol",
                json!({"textDocument":{"uri":uri}}),
            )
            .unwrap();
        assert!(symbols.to_string().contains("demo"), "{symbols}");
    }

    #[test]
    #[ignore = "requires the pinned native TSRS executable via SIDEX_TSRS_BINARY"]
    fn real_tsrs_cross_file_language_features() {
        let binary = std::env::var("SIDEX_TSRS_BINARY").expect("set SIDEX_TSRS_BINARY");
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/tsrs");
        let root = format!(
            "file:///{}",
            path.to_string_lossy()
                .replace('\\', "/")
                .trim_start_matches('/')
        );
        let a = format!("{root}/a.ts");
        let b = format!("{root}/b.ts");
        let mut service = TsrsSession::start(&binary, &root).unwrap();
        service
            .sync(
                &a,
                "typescript",
                &std::fs::read_to_string(path.join("a.ts")).unwrap(),
            )
            .unwrap();
        service
            .sync(
                &b,
                "typescript",
                &std::fs::read_to_string(path.join("b.ts")).unwrap(),
            )
            .unwrap();
        let params = json!({"textDocument":{"uri":b},"position":{"line":1,"character":16}});
        let definition = service
            .request("textDocument/definition", params.clone())
            .unwrap();
        assert!(definition.to_string().contains("a.ts"), "{definition}");
        let mut references = params.clone();
        references["context"] = json!({"includeDeclaration":true});
        let result = service
            .request("textDocument/references", references)
            .unwrap();
        assert!(
            result.to_string().contains("a.ts") && result.to_string().contains("b.ts"),
            "{result}"
        );
        let mut rename = params.clone();
        rename["newName"] = json!("newAnswer");
        let edits = service.request("textDocument/rename", rename).unwrap();
        assert!(edits.to_string().contains("newAnswer"), "{edits}");
        service
            .sync(
                &b,
                "typescript",
                "import { answer } from './a';\nconst result = ans",
            )
            .unwrap();
        let completions = service
            .request(
                "textDocument/completion",
                json!({"textDocument":{"uri":b},"position":{"line":1,"character":18}}),
            )
            .unwrap();
        assert!(completions.to_string().contains("answer"), "{completions}");
        service
            .sync(&b, "typescript", "const value: string = 123;")
            .unwrap();
        let diagnostics = service
            .request("textDocument/diagnostic", json!({"textDocument":{"uri":b}}))
            .unwrap();
        assert!(diagnostics.to_string().contains("2322"), "{diagnostics}");
        service.close(&b).unwrap();
    }
}
