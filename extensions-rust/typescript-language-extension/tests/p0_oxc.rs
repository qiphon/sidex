// Test-first acceptance tests for P0.1, against the actual Oxc adapter.
// The production crate is a cdylib, so import the source without changing it.
#[path = "../src/syntax.rs"]
mod syntax;

use std::time::{Duration, Instant};

const URI: &str = "file:///p0-benchmark.ts";

#[test]
fn p0_oxc_reports_parser_and_semantic_errors_at_their_source_lines() {
    for source in ["// 😀\nconst x = ;", "// 😀\nbreak;"] {
        let (errors, _) = syntax::analyze(source, "typescript", URI);
        assert!(errors.iter().any(|error| error.range.start.line == 1), "{source}");
    }
}

fn declarations(n: usize) -> String {
    (0..n)
        .map(|i| format!("export const value{i}: number = {i};\n"))
        .collect()
}

fn median_analysis(n: usize) -> Duration {
    let source = declarations(n);
    let mut samples = Vec::new();
    for _ in 0..5 {
        let start = Instant::now();
        let (errors, symbols) = syntax::analyze(&source, "typescript", URI);
        samples.push(start.elapsed());
        assert!(errors.is_empty());
        assert_eq!(symbols.len(), n);
        assert_eq!(symbols.last().unwrap().range.start.line, (n - 1) as u32);
    }
    samples.sort_unstable();
    samples[2]
}

#[test]
fn p0_oxc_large_document_scales_near_linearly() {
    // 4x as many declarations must not approach the 16x quadratic cost.
    // Relative budget avoids relying solely on one machine's CPU speed.
    let small = median_analysis(2_000);
    let large = median_analysis(8_000);
    let ratio = large.as_secs_f64() / small.as_secs_f64();
    eprintln!("2k={small:?}; 8k={large:?}; ratio={ratio:.2}");
    assert!(ratio <= 7.0, "Oxc scaling regression: {ratio:.2}x for 4x input");
}

#[test]
fn p0_oxc_symbol_ranges_are_utf16_and_exclude_type_annotations() {
    let source = "/* 😀 */\r\n/* 😀 */ export const 中文: string = 'ok';\r\nexport const café = 1;";
    let (errors, symbols) = syntax::analyze(source, "typescript", URI);
    assert!(errors.is_empty());
    let chinese = symbols.iter().find(|s| s.name == "中文").unwrap();
    assert_eq!(chinese.selection_range.start.line, 1);
    assert_eq!(chinese.selection_range.start.character, 22);
    assert_eq!(chinese.selection_range.end.character, 24);
    let cafe = symbols.iter().find(|s| s.name == "café").unwrap();
    assert_eq!(cafe.selection_range.start.line, 2);
    assert_eq!(cafe.selection_range.end.character - cafe.selection_range.start.character, 4);
}

#[test]
fn p0_oxc_changed_source_never_reuses_stale_symbols_or_diagnostics() {
    let (_, original) = syntax::analyze("export const before = 1;", "typescript", URI);
    assert!(original.iter().any(|symbol| symbol.name == "before"));
    let (bad, _) = syntax::analyze("export const = ;", "typescript", URI);
    assert!(!bad.is_empty());
    let (fixed, after) = syntax::analyze("export const after = 1;", "typescript", URI);
    assert!(fixed.is_empty());
    assert!(after.iter().any(|symbol| symbol.name == "after"));
    assert!(!after.iter().any(|symbol| symbol.name == "before"));
}

#[test]
fn p0_oxc_tsx_and_jsx_preserve_outer_symbol_locations() {
    for (language, uri, text) in [
        ("typescriptreact", "file:///a.tsx", "\nexport const view: JSX.Element = <div />;"),
        ("javascriptreact", "file:///a.jsx", "\nexport const view = <div />;"),
    ] {
        let (errors, symbols) = syntax::analyze(text, language, uri);
        assert!(errors.is_empty(), "{language}");
        let view = symbols.iter().find(|s| s.name == "view").unwrap();
        assert_eq!(view.selection_range.start.line, 1);
        assert_eq!(view.selection_range.start.character, 13);
        assert_eq!(view.selection_range.end.character, 17);
    }
}
