//! Oxc's Rust syntax and scope analysis. No TypeScript type inference is
//! inferred from these local symbols; the TSRS LSP remains authoritative.
use oxc_allocator::Allocator;
use oxc_diagnostics::OxcDiagnostic;
use oxc_parser::Parser;
use oxc_semantic::SemanticBuilder;
use oxc_span::SourceType;
use sidex_extension_sdk::prelude::*;

fn source_type(language: &str, uri: &str) -> SourceType {
    let source = match language {
        "typescriptreact" => SourceType::tsx(),
        "typescript" => SourceType::ts(),
        "javascriptreact" => SourceType::jsx(),
        _ => SourceType::mjs(),
    };
    source.with_typescript_definition(
        uri.ends_with(".d.ts") || uri.ends_with(".d.mts") || uri.ends_with(".d.cts"),
    )
}

fn byte_position(text: &str, offset: usize) -> Position {
    let mut offset = offset.min(text.len());
    while !text.is_char_boundary(offset) {
        offset -= 1;
    }
    let prefix = &text[..offset];
    let line = prefix.bytes().filter(|b| *b == b'\n').count();
    let column = prefix
        .rsplit('\n')
        .next()
        .unwrap_or("")
        .encode_utf16()
        .count();
    Position {
        line: u32::try_from(line).unwrap_or(u32::MAX),
        character: u32::try_from(column).unwrap_or(u32::MAX),
    }
}

fn diagnostic(text: &str, error: &OxcDiagnostic) -> Diagnostic {
    let (start, end) = error
        .labels
        .as_ref()
        .and_then(|labels| labels.first())
        .map_or((0, 0), |label| {
            (label.offset(), label.offset().saturating_add(label.len()))
        });
    Diagnostic {
        range: Range {
            start: byte_position(text, start),
            end: byte_position(text, end),
        },
        message: error.message.to_string(),
        severity: DiagnosticSeverity::Error,
        source: Some("oxc".into()),
        code: None,
    }
}

pub(super) fn analyze(
    text: &str,
    language: &str,
    uri: &str,
) -> (Vec<Diagnostic>, Vec<DocumentSymbol>) {
    let allocator = Allocator::default();
    let parsed = Parser::new(&allocator, text, source_type(language, uri)).parse();
    let mut diagnostics: Vec<_> = parsed
        .errors
        .iter()
        .map(|error| diagnostic(text, error))
        .collect();
    if parsed.panicked {
        return (diagnostics, Vec::new());
    }
    let analysis = SemanticBuilder::new()
        .with_check_syntax_error(true)
        .build(&parsed.program);
    diagnostics.extend(analysis.errors.iter().map(|error| diagnostic(text, error)));
    let scopes = analysis.semantic.scoping();
    let symbols = scopes
        .symbol_ids()
        .filter_map(|id| {
            let flags = scopes.symbol_flags(id);
            if scopes.symbol_scope_id(id) != scopes.root_scope_id() || flags.is_import() {
                return None;
            }
            let kind = if flags.is_function() {
                11
            } else if flags.is_class() {
                4
            } else if flags.is_interface() {
                10
            } else if flags.is_enum() {
                9
            } else if flags.is_type_alias() {
                25
            } else if flags.is_const_variable() {
                13
            } else {
                12
            };
            let span = scopes.symbol_span(id);
            let range = Range {
                start: byte_position(text, span.start as usize),
                end: byte_position(text, span.end as usize),
            };
            Some(DocumentSymbol {
                name: scopes.symbol_name(id).to_owned(),
                detail: None,
                kind,
                selection_range: range.clone(),
                range,
            })
        })
        .collect();
    (diagnostics, symbols)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn accepts_javascript_typescript_and_both_jsx_modes() {
        for (text, lang, uri) in [
            ("const value = 1;", "javascript", "file:///a.js"),
            ("const value: number = 1;", "typescript", "file:///a.ts"),
            ("const value = <div />;", "javascriptreact", "file:///a.jsx"),
            ("const value = <div />;", "typescriptreact", "file:///a.tsx"),
        ] {
            let (errors, symbols) = analyze(text, lang, uri);
            assert!(errors.is_empty(), "{lang}");
            assert!(symbols.iter().any(|s| s.name == "value"), "{lang}");
        }
    }
    #[test]
    fn outline_reports_top_level_symbols_not_nested_shadowing() {
        let (errors, symbols) = analyze(
            "const value = 1; function example(){const value = 2; return value;}",
            "typescript",
            "file:///a.ts",
        );
        assert!(errors.is_empty());
        assert_eq!(symbols.iter().filter(|s| s.name == "value").count(), 1);
        assert!(symbols.iter().any(|s| s.name == "example"));
    }
    #[test]
    fn declaration_files_and_unicode_symbol_ranges() {
        let (errors, symbols) = analyze(
            "/* 😀 */ declare const 中文: string;",
            "typescript",
            "file:///a.d.ts",
        );
        assert!(errors.is_empty());
        let symbol = symbols.iter().find(|s| s.name == "中文").unwrap();
        assert_eq!(symbol.range.start.character, 23);
    }
    #[test]
    #[ignore = "known parity gap: Oxc symbol span includes the declaration's type annotation"]
    fn declaration_symbol_selection_excludes_type_annotation() {
        let (errors, symbols) = analyze(
            "/* 😀 */ declare const 中文: string;",
            "typescript",
            "file:///a.d.ts",
        );
        assert!(errors.is_empty());
        let symbol = symbols.iter().find(|s| s.name == "中文").unwrap();
        assert_eq!(symbol.range.end.character - symbol.range.start.character, 2);
    }
    #[test]
    fn unicode_and_crlf_offsets() {
        let text = "😀x\r\n中文";
        assert_eq!(byte_position(text, 4).character, 2);
        assert_eq!(byte_position(text, 5).character, 3);
        assert_eq!(byte_position(text, 7).line, 1);
        assert_eq!(byte_position(text, text.len()).character, 2);
    }
    #[test]
    fn parses_tsx_and_detects_invalid_syntax() {
        let (errors, symbols) =
            analyze("const view = <div />;", "typescriptreact", "file:///a.tsx");
        assert!(errors.is_empty());
        assert!(symbols.iter().any(|s| s.name == "view"));
        assert!(!analyze("const = ;", "typescript", "file:///a.ts")
            .0
            .is_empty());
    }
}
