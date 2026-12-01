//! LSP-to-SideX SDK conversion for Oxc's native TypeScript backend.
use serde_json::{json, Value};
use sidex_extension_sdk::prelude::*;

#[cfg(test)]
mod navigation_fallback_tests {
    use super::*;

    #[test]
    fn auto_navigation_falls_back_only_when_native_has_no_locations() {
        for method in ["textDocument/definition", "textDocument/references", "textDocument/typeDefinition", "textDocument/implementation", "textDocument/declaration"] {
            assert!(should_fallback_navigation("auto", method, &Value::Null));
            assert!(should_fallback_navigation("auto", method, &json!([])));
            assert!(!should_fallback_navigation("tsrs", method, &Value::Null));
            assert!(!should_fallback_navigation("auto", method, &json!([{"uri":"file:///a.ts","range":{"start":{"line":0,"character":0},"end":{"line":0,"character":1}}}])));
        }
        assert!(!should_fallback_navigation("auto", "textDocument/completion", &json!([])));
    }
}

fn should_fallback_navigation(backend: &str, method: &str, result: &Value) -> bool {
    backend == "auto"
        && matches!(method, "textDocument/definition" | "textDocument/references"
            | "textDocument/typeDefinition" | "textDocument/implementation" | "textDocument/declaration")
        && (result.is_null() || result.as_array().is_some_and(|locations| locations.is_empty()))
}

// None means use tsserver. In auto mode an unresolved navigation request can
// be answered by tsserver (e.g. a declaration in an external dependency).
// Explicit TSRS mode and stale document failures retain their native result.
pub(super) fn request(
    method: &str,
    ctx: &DocumentContext,
    pos: Option<&Position>,
    extra: Value,
) -> Option<Value> {
    let backend = host::execute_command("__sidex.tsBackend", "{}").unwrap_or_default();
    if backend != "tsrs" && backend != "auto" {
        return None;
    }
    let mut params = json!({"textDocument":{"uri":ctx.uri}});
    if let Some(pos) = pos {
        params["position"] = json!({"line":pos.line,"character":pos.character});
    }
    if let Some(fields) = extra.as_object() {
        for (key, value) in fields {
            params[key] = value.clone();
        }
    }
    let payload = json!({"method":method,"version":ctx.version,"params":params});
    match host::execute_command("__sidex.tsrs", &payload.to_string())
        .and_then(|s| serde_json::from_str(&s).map_err(|e| e.to_string()))
    {
        Ok(result) if should_fallback_navigation(&backend, method, &result) => {
            host::log_info(&format!("[SideX-TS] TSRS returned no locations for {method}; trying tsserver"));
            None
        }
        Ok(result) => Some(result),
        Err(error) => {
            host::log_warn(&format!("TSRS {method}: {error}"));
            if backend == "auto" && !error.contains("stale document") {
                None
            } else {
                Some(Value::Null)
            }
        }
    }
}

fn string(v: &Value) -> Option<String> {
    v.as_str().map(str::to_owned)
}
fn number(v: &Value) -> Option<u32> {
    v.as_u64().and_then(|x| u32::try_from(x).ok())
}
fn position(v: &Value) -> Option<Position> {
    Some(Position {
        line: number(&v["line"])?,
        character: number(&v["character"])?,
    })
}
fn range(v: &Value) -> Option<Range> {
    Some(Range {
        start: position(&v["start"])?,
        end: position(&v["end"])?,
    })
}
pub(super) fn range_json(v: &Range) -> Value {
    json!({"start":{"line":v.start.line,"character":v.start.character},"end":{"line":v.end.line,"character":v.end.character}})
}
fn markup(v: &Value) -> Option<String> {
    string(v).or_else(|| string(&v["value"]))
}

// The SDK uses Monaco's 0-based kinds rather than the LSP enum.
fn completion_kind(n: u32) -> u32 {
    match n {
        1 => 18,
        2 => 0,
        3 => 1,
        4 => 2,
        5 => 3,
        6 => 4,
        7 => 5,
        8 => 7,
        9 => 8,
        10 => 9,
        11 => 12,
        12 => 13,
        13 => 15,
        14 => 17,
        15 => 28,
        16 => 19,
        17 => 20,
        18 => 21,
        19 => 23,
        20 => 16,
        21 => 14,
        22 => 6,
        23 => 10,
        24 => 11,
        25 => 24,
        _ => 18,
    }
}

pub(super) fn completions(v: &Value, text: &str, pos: &Position) -> Option<CompletionList> {
    let line = text.split('\n').nth(pos.line as usize).unwrap_or("");
    let prefix: Vec<u16> = line.encode_utf16().take(pos.character as usize).collect();
    let mut word_start = prefix.len();
    while word_start > 0
        && u8::try_from(prefix[word_start - 1])
            .ok()
            .is_some_and(|c| c.is_ascii_alphanumeric() || b"_$-".contains(&c))
    {
        word_start -= 1;
    }
    let expected_range = json!({"start":{"line":pos.line,"character":word_start},"end":{"line":pos.line,"character":pos.character}});
    let items = v.as_array().or_else(|| v["items"].as_array())?;
    Some(CompletionList {
        is_incomplete: v["isIncomplete"].as_bool().unwrap_or(false),
        items: items
            .iter()
            .filter_map(|item| {
                // The current WIT completion item cannot represent additional edits,
                // insert/replace ranges, or snippets. Do not insert broken auto-imports.
                if item["additionalTextEdits"]
                    .as_array()
                    .is_some_and(|a| !a.is_empty())
                    || item["insertTextFormat"] == 2
                {
                    return None;
                }
                let insert_text = if item["textEdit"].is_null() {
                    string(&item["insertText"])
                } else {
                    let edit = &item["textEdit"];
                    if edit["range"] != expected_range {
                        return None;
                    }
                    Some(string(&edit["newText"])?)
                };
                Some(CompletionItem {
                    label: string(&item["label"])?,
                    kind: number(&item["kind"]).map(completion_kind),
                    detail: string(&item["detail"]),
                    documentation: markup(&item["documentation"]),
                    insert_text,
                    sort_text: string(&item["sortText"]),
                    filter_text: string(&item["filterText"]),
                })
            })
            .collect(),
    })
}

pub(super) fn hover(v: &Value) -> Option<HoverResult> {
    let contents = &v["contents"];
    let values = if let Some(array) = contents.as_array() {
        array.iter().filter_map(markup).collect()
    } else {
        vec![markup(contents)?]
    };
    Some(HoverResult {
        contents: values,
        range: range(&v["range"]),
    })
}

pub(super) fn locations(v: &Value) -> Vec<Location> {
    let values = v.as_array().cloned().unwrap_or_else(|| vec![v.clone()]);
    values
        .iter()
        .filter_map(|item| {
            Some(Location {
                uri: string(&item["uri"]).or_else(|| string(&item["targetUri"]))?,
                range: range(&item["range"]).or_else(|| range(&item["targetSelectionRange"]))?,
            })
        })
        .collect()
}

fn edit(v: &Value) -> Option<TextEdit> {
    Some(TextEdit {
        range: range(&v["range"])?,
        new_text: string(&v["newText"])?,
    })
}
pub(super) fn edits(v: &Value) -> Vec<TextEdit> {
    v.as_array()
        .and_then(|a| a.iter().map(edit).collect::<Option<Vec<_>>>())
        .unwrap_or_default()
}

pub(super) fn rename(v: &Value) -> Option<RenameResult> {
    let mut result = Vec::new();
    if let Some(changes) = v["changes"].as_object() {
        for (uri, edits) in changes {
            result.push(ResourceTextEdit {
                uri: uri.clone(),
                edits: edits
                    .as_array()?
                    .iter()
                    .map(edit)
                    .collect::<Option<Vec<_>>>()?,
            });
        }
    } else if let Some(changes) = v["documentChanges"].as_array() {
        for change in changes {
            result.push(ResourceTextEdit {
                uri: string(&change["textDocument"]["uri"])?,
                edits: change["edits"]
                    .as_array()?
                    .iter()
                    .map(edit)
                    .collect::<Option<Vec<_>>>()?,
            });
        }
    } else {
        return None;
    }
    Some(RenameResult { edits: result })
}

pub(super) fn symbols(v: &Value) -> Vec<DocumentSymbol> {
    fn visit(value: &Value, out: &mut Vec<DocumentSymbol>) {
        if let (Some(name), Some(kind), Some(r)) = (
            string(&value["name"]),
            number(&value["kind"]),
            range(&value["range"]).or_else(|| range(&value["location"]["range"])),
        ) {
            let selection_range = range(&value["selectionRange"]).unwrap_or_else(|| r.clone());
            out.push(DocumentSymbol {
                name,
                detail: string(&value["detail"]),
                kind: kind.saturating_sub(1),
                range: r,
                selection_range,
            });
        }
        if let Some(children) = value["children"].as_array() {
            for child in children {
                visit(child, out);
            }
        }
    }
    let mut out = Vec::new();
    if let Some(items) = v.as_array() {
        for item in items {
            visit(item, &mut out);
        }
    }
    out
}

pub(super) fn signature(v: &Value) -> Option<SignatureHelpResult> {
    let signatures = v["signatures"]
        .as_array()?
        .iter()
        .filter_map(|s| {
            Some(SignatureInfo {
                label: string(&s["label"])?,
                documentation: markup(&s["documentation"]),
                parameters: s["parameters"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|p| {
                        Some(ParameterInfo {
                            label: string(&p["label"])?,
                            documentation: markup(&p["documentation"]),
                        })
                    })
                    .collect(),
            })
        })
        .collect();
    Some(SignatureHelpResult {
        signatures,
        active_signature: number(&v["activeSignature"]).unwrap_or(0),
        active_parameter: number(&v["activeParameter"]).unwrap_or(0),
    })
}

pub(super) fn diagnostics(v: &Value) -> Option<Vec<Diagnostic>> {
    Some(
        v["items"]
            .as_array()?
            .iter()
            .filter_map(|d| {
                Some(Diagnostic {
                    range: range(&d["range"])?,
                    message: string(&d["message"])?,
                    severity: match number(&d["severity"]).unwrap_or(1) {
                        1 => DiagnosticSeverity::Error,
                        2 => DiagnosticSeverity::Warning,
                        3 => DiagnosticSeverity::Information,
                        _ => DiagnosticSeverity::Hint,
                    },
                    source: string(&d["source"]),
                    code: string(&d["code"]).or_else(|| d["code"].as_i64().map(|n| n.to_string())),
                })
            })
            .collect(),
    )
}

pub(super) fn highlights(v: &Value) -> Vec<DocumentHighlight> {
    v.as_array()
        .into_iter()
        .flatten()
        .filter_map(|d| {
            Some(DocumentHighlight {
                range: range(&d["range"])?,
                kind: number(&d["kind"]).unwrap_or(1),
            })
        })
        .collect()
}
pub(super) fn folding(v: &Value) -> Vec<FoldingRange> {
    v.as_array()
        .into_iter()
        .flatten()
        .filter_map(|d| {
            Some(FoldingRange {
                start_line: number(&d["startLine"])?,
                end_line: number(&d["endLine"])?,
                kind: match d["kind"].as_str() {
                    Some("comment") => Some(1),
                    Some("imports") => Some(2),
                    Some("region") => Some(3),
                    _ => None,
                },
            })
        })
        .collect()
}

pub(super) fn inlay_hints(v: &Value) -> Vec<InlayHint> {
    v.as_array()
        .into_iter()
        .flatten()
        .filter_map(|h| {
            let label = string(&h["label"]).or_else(|| {
                h["label"].as_array().map(|parts| {
                    parts
                        .iter()
                        .filter_map(|p| p["value"].as_str())
                        .collect::<String>()
                })
            })?;
            Some(InlayHint {
                position: position(&h["position"])?,
                label,
                kind: number(&h["kind"]),
                padding_left: h["paddingLeft"].as_bool().unwrap_or(false),
                padding_right: h["paddingRight"].as_bool().unwrap_or(false),
            })
        })
        .collect()
}

pub(super) fn code_actions(v: &Value) -> Vec<CodeAction> {
    v.as_array()
        .into_iter()
        .flatten()
        .filter_map(|a| {
            // Command-only actions and resource operations need an expanded SDK;
            // do not claim those actions are executable.
            let edit = rename(&a["edit"])?;
            Some(CodeAction {
                title: string(&a["title"])?,
                kind: string(&a["kind"]),
                diagnostics: vec![],
                is_preferred: a["isPreferred"].as_bool().unwrap_or(false),
                edit: Some(WorkspaceEdit { edits: edit.edits }),
            })
        })
        .collect()
}

pub(super) fn diagnostic_json(d: &Diagnostic) -> Value {
    json!({"range":range_json(&d.range),"message":d.message,"source":d.source,"code":d.code,
        "severity":match d.severity {DiagnosticSeverity::Error=>1,DiagnosticSeverity::Warning=>2,DiagnosticSeverity::Information=>3,DiagnosticSeverity::Hint=>4}})
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_range() -> Value {
        json!({"start":{"line":2,"character":4},"end":{"line":2,"character":9}})
    }

    #[test]
    fn hover_supports_plain_text_and_markdown_with_ranges() {
        let result = hover(&json!({"contents":[{"kind":"markdown","value":"**number**"},"documentation"],"range":sample_range()})).unwrap();
        assert_eq!(result.contents, vec!["**number**", "documentation"]);
        assert_eq!(result.range.unwrap().end.character, 9);
        assert!(hover(&Value::Null).is_none());
    }

    #[test]
    fn location_links_preserve_target_selection() {
        let result = locations(
            &json!([{"targetUri":"file:///target.ts","targetSelectionRange":sample_range()},{"uri":"file:///malformed.ts"}]),
        );
        assert_eq!(result.len(), 1);
        assert_eq!(result[0].uri, "file:///target.ts");
        assert_eq!(result[0].range.start.line, 2);
    }

    #[test]
    fn formatting_rejects_partial_malformed_edit_batches() {
        let valid = json!({"range":sample_range(),"newText":"foo"});
        assert_eq!(edits(&json!([valid.clone()]))[0].new_text, "foo");
        assert!(edits(&json!([valid,{"range":sample_range()}])).is_empty());
    }

    #[test]
    fn rename_preserves_edits_grouped_by_document() {
        let result = rename(&json!({"documentChanges":[
            {"textDocument":{"uri":"file:///a.ts","version":2},"edits":[{"range":sample_range(),"newText":"renamed"}]},
            {"textDocument":{"uri":"file:///b.ts","version":1},"edits":[{"range":sample_range(),"newText":"renamed"}]}
        ]})).unwrap();
        assert_eq!(result.edits.len(), 2);
        assert_eq!(result.edits[1].uri, "file:///b.ts");
        assert_eq!(result.edits[0].edits[0].range.end.character, 9);
    }

    #[test]
    fn document_symbols_flatten_children_without_losing_selection() {
        let result = symbols(
            &json!([{"name":"ClassA","kind":5,"range":sample_range(),"children":[
                {"name":"method","kind":6,"range":sample_range(),"selectionRange":sample_range()}
            ]}]),
        );
        assert_eq!(
            result.iter().map(|s| s.name.as_str()).collect::<Vec<_>>(),
            vec!["ClassA", "method"]
        );
        assert_eq!(result[1].selection_range.start.character, 4);
    }

    #[test]
    fn signature_keeps_active_parameter_and_documentation() {
        let result = signature(&json!({"signatures":[{"label":"add(a: number, b: number): number","documentation":{"kind":"markdown","value":"Adds numbers"},"parameters":[{"label":"a: number"},{"label":"b: number"}]}],"activeSignature":0,"activeParameter":1})).unwrap();
        assert_eq!(result.active_parameter, 1);
        assert_eq!(result.signatures[0].parameters.len(), 2);
        assert_eq!(
            result.signatures[0].documentation.as_deref(),
            Some("Adds numbers")
        );
    }

    #[test]
    fn diagnostic_report_preserves_source_code_and_severity() {
        let result = diagnostics(&json!({"kind":"full","items":[
            {"range":sample_range(),"message":"Type mismatch","severity":1,"source":"ts","code":2322},
            {"range":sample_range(),"message":"Unused name","severity":2,"source":"ts","code":"unused"}
        ]})).unwrap();
        assert_eq!(result.len(), 2);
        assert_eq!(diagnostic_json(&result[0])["code"], "2322");
        assert_eq!(diagnostic_json(&result[1])["severity"], 2);
        assert!(diagnostics(&json!({"kind":"full","items":[]}))
            .unwrap()
            .is_empty());
        assert!(diagnostics(&json!({"kind":"unchanged"})).is_none());
    }

    #[test]
    fn highlights_and_folding_keep_ranges_and_kind() {
        let highlighted = highlights(&json!([{"range":sample_range(),"kind":3}]));
        assert_eq!(highlighted[0].kind, 3);
        let result = folding(
            &json!([{"startLine":1,"endLine":4,"kind":"imports"},{"startLine":6,"endLine":8,"kind":"region"}]),
        );
        assert_eq!(result[0].kind, Some(2));
        assert_eq!(result[1].end_line, 8);
    }

    #[test]
    fn inlay_hints_join_label_parts() {
        let result = inlay_hints(
            &json!([{"position":{"line":1,"character":5},"label":[{"value":": "},{"value":"number"}],"kind":1,"paddingLeft":true}]),
        );
        assert_eq!(result[0].label, ": number");
        assert!(result[0].padding_left);
    }

    #[test]
    fn quick_fix_keeps_explicit_edits_and_drops_command_only_actions() {
        let result = code_actions(&json!([
            {"title":"Fix name","kind":"quickfix","isPreferred":true,"edit":{"changes":{"file:///a.ts":[{"range":sample_range(),"newText":"name"}]}}},
            {"title":"Command-only","command":{"command":"typescript.apply"}}
        ]));
        assert_eq!(result.len(), 1);
        assert!(result[0].is_preferred);
        assert_eq!(
            result[0].edit.as_ref().unwrap().edits[0].edits[0].new_text,
            "name"
        );
    }
    #[test]
    fn completion_keeps_simple_replacement_and_rejects_unrepresentable_edits() {
        let value = json!({"items":[
            {"label":"answer","kind":6,"textEdit":{"range":{"start":{"line":0,"character":6},"end":{"line":0,"character":8}},"newText":"answer"}},
            {"label":"autoImport","additionalTextEdits":[{"newText":"import x;"}]}
        ]});
        let list = completions(
            &value,
            "const an",
            &Position {
                line: 0,
                character: 8,
            },
        )
        .unwrap();
        assert_eq!(list.items.len(), 1);
        assert_eq!(list.items[0].insert_text.as_deref(), Some("answer"));
    }
    #[test]
    fn ranges_and_rename_preserve_full_coordinates() {
        let value = json!([{"uri":"file:///a.ts","range":{"start":{"line":1,"character":2},"end":{"line":1,"character":7}}}]);
        let loc = locations(&value).remove(0);
        assert_eq!(loc.range.end.character, 7);
        let change =
            json!({"changes":{"file:///a.ts":[{"range":value[0]["range"],"newText":"新名字"}]}});
        assert_eq!(
            rename(&change).unwrap().edits[0].edits[0].new_text,
            "新名字"
        );
        assert!(
            rename(&json!({"documentChanges":[{"kind":"rename","oldUri":"a","newUri":"b"}]}))
                .is_none()
        );
    }
}
