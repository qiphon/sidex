//! JSON with Comments (JSONC) parser — strips `//`, `/* */` comments and
//! trailing commas before delegating to `serde_json`.

use anyhow::{Context, Result};
use serde_json::Value;
use std::fmt;

#[derive(Debug, Clone)]
pub struct JsoncError {
    pub line: u32,
    pub column: u32,
    pub message: String,
}

impl fmt::Display for JsoncError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}:{}: {}", self.line, self.column, self.message)
    }
}
impl std::error::Error for JsoncError {}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CommentKind {
    Line,
    Block,
}

#[derive(Debug, Clone)]
pub struct JsoncComment {
    pub line: u32,
    pub text: String,
    pub kind: CommentKind,
}

/// Parse a JSONC string into a `serde_json::Value`.
pub fn parse_jsonc(input: &str) -> Result<Value> {
    let stripped = strip_comments(input);
    let cleaned = remove_trailing_commas(&stripped);
    serde_json::from_str(&cleaned).context("failed to parse JSONC")
}

/// Parse JSONC, returning the value and all extracted comments for round-tripping.
pub fn parse_jsonc_with_comments(input: &str) -> Result<(Value, Vec<JsoncComment>)> {
    Ok((parse_jsonc(input)?, extract_comments(input)))
}

/// Remove comments but preserve line numbers (replace comment chars with spaces).
pub fn strip_comments(input: &str) -> String {
    let b = input.as_bytes();
    let (len, mut out, mut i) = (b.len(), String::with_capacity(b.len()), 0);
    if input.starts_with('\u{feff}') {
        out.push_str("   ");
        i = 3;
    }
    while i < len {
        match b[i] {
            b'"' => {
                out.push('"');
                i += 1;
                i = skip_string(input, i, &mut out);
            }
            b'/' if i + 1 < len && b[i + 1] == b'/' => {
                out.push_str("  ");
                i += 2;
                while i < len && b[i] != b'\n' {
                    out.push(' ');
                    i += 1;
                }
            }
            b'/' if i + 1 < len && b[i + 1] == b'*' => {
                out.push_str("  ");
                i += 2;
                let mut depth: u32 = 1;
                while i < len && depth > 0 {
                    if i + 1 < len && b[i] == b'/' && b[i + 1] == b'*' {
                        depth += 1;
                        out.push_str("  ");
                        i += 2;
                    } else if i + 1 < len && b[i] == b'*' && b[i + 1] == b'/' {
                        depth -= 1;
                        out.push_str("  ");
                        i += 2;
                    } else {
                        out.push(if b[i] == b'\n' { '\n' } else { ' ' });
                        i += 1;
                    }
                }
            }
            _ => {
                out.push(b[i] as char);
                i += 1;
            }
        }
    }
    out
}

/// Pretty-print a `serde_json::Value` as JSONC-compatible JSON.
pub fn format_jsonc(value: &Value, indent: u32) -> String {
    fmt_val(value, &" ".repeat(indent as usize), 0)
}

/// Edit a value at the given key path inside a JSONC document, preserving formatting/comments.
pub fn modify_jsonc(input: &str, path: &[&str], value: &Value) -> Result<String> {
    if path.is_empty() {
        return Ok(format_jsonc(value, 2));
    }
    // Mask comments and trailing commas without moving any byte offsets. Use
    // serde's token boundaries, including for escaped keys and nested values.
    let clean = remove_trailing_commas(&strip_comments(input));
    let root = serde_json::from_str::<Value>(&clean).context("failed to parse JSONC")?;
    if path.iter().try_fold(&root, |obj, key| obj.get(*key)) == Some(value) {
        return Ok(input.to_owned());
    }
    let skip = |pos| clean.len() - clean[pos..].trim_start().len();
    let mut open = skip(0);
    for (i, key) in path.iter().enumerate() {
        anyhow::ensure!(
            clean[open..].starts_with('{'),
            "expected an object for '{key}'"
        );
        let mut pos = skip(open + 1);
        let empty = clean[pos..].starts_with('}');
        let mut found = None;
        while !clean[pos..].starts_with('}') {
            let mut names = serde_json::Deserializer::from_str(&clean[pos..]).into_iter::<String>();
            let name = names.next().context("missing settings key")??;
            pos = skip(pos + names.byte_offset());
            anyhow::ensure!(clean[pos..].starts_with(':'), "expected ':' after key");
            let start = skip(pos + 1);
            let mut values = serde_json::Deserializer::from_str(&clean[start..])
                .into_iter::<serde::de::IgnoredAny>();
            values.next().context("missing settings value")??;
            let end = start + values.byte_offset();
            if name == *key {
                // JSON parsers use the last occurrence for duplicate keys.
                found = Some(start..end);
            }
            pos = skip(end);
            if clean[pos..].starts_with(',') {
                pos = skip(pos + 1);
            }
        }

        if let Some(span) = found {
            if i + 1 == path.len() {
                let mut result = input.to_owned();
                result.replace_range(span, &serde_json::to_string(value)?);
                return Ok(result);
            }
            open = span.start;
        } else {
            // Insert before the first existing member. This also handles an
            // existing trailing comma or a comment after the last member.
            let mut new = value.clone();
            for nested in path[i + 1..].iter().rev() {
                new = serde_json::json!({ (*nested): new });
            }
            let body = &input[open + 1..pos];
            let mut entry = String::new();
            if body.contains('\n') {
                entry.push_str(if body.contains("\r\n") { "\r\n" } else { "\n" });
                let line = body.lines().skip(1).find(|line| !line.trim().is_empty());
                let indent = line.map_or("  ", |s| &s[..s.len() - s.trim_start().len()]);
                entry.push_str(indent);
            }
            entry.push_str(&serde_json::to_string(key)?);
            entry.push_str(": ");
            entry.push_str(&serde_json::to_string(&new)?);
            if !empty {
                entry.push(',');
            }
            let mut result = input.to_owned();
            result.insert_str(open + 1, &entry);
            return Ok(result);
        }
    }
    anyhow::bail!("invalid settings path")
}

// --- helpers ---

fn skip_string(input: &str, mut i: usize, out: &mut String) -> usize {
    // Scan delimiters as bytes, but copy the original UTF-8 string in one piece.
    let b = input.as_bytes();
    let start = i;
    while i < b.len() {
        if b[i] == b'\\' && i + 1 < b.len() {
            i += 2;
        } else {
            i += 1;
            if b[i - 1] == b'"' {
                break;
            }
        }
    }
    out.push_str(&input[start..i]);
    i
}

fn fmt_val(v: &Value, ind: &str, d: usize) -> String {
    match v {
        Value::Object(m) if m.is_empty() => "{}".into(),
        Value::Array(a) if a.is_empty() => "[]".into(),
        Value::Object(m) => {
            let ip = ind.repeat(d + 1);
            let op = ind.repeat(d);
            let e: Vec<String> = m
                .iter()
                .map(|(k, v)| {
                    format!(
                        "{ip}{}: {}",
                        serde_json::to_string(k).unwrap(),
                        fmt_val(v, ind, d + 1)
                    )
                })
                .collect();
            format!("{{\n{}\n{op}}}", e.join(",\n"))
        }
        Value::Array(a) => {
            let ip = ind.repeat(d + 1);
            let op = ind.repeat(d);
            let e: Vec<String> = a
                .iter()
                .map(|v| format!("{ip}{}", fmt_val(v, ind, d + 1)))
                .collect();
            format!("[\n{}\n{op}]", e.join(",\n"))
        }
        _ => serde_json::to_string(v).unwrap(),
    }
}

fn extract_comments(input: &str) -> Vec<JsoncComment> {
    let b = input.as_bytes();
    let (len, mut comments, mut i, mut line) = (b.len(), Vec::new(), 0, 1u32);
    while i < len {
        match b[i] {
            b'\n' => {
                line += 1;
                i += 1;
            }
            b'"' => {
                i += 1;
                while i < len {
                    if b[i] == b'\\' && i + 1 < len {
                        i += 2;
                    } else if b[i] == b'"' {
                        i += 1;
                        break;
                    } else {
                        if b[i] == b'\n' {
                            line += 1;
                        }
                        i += 1;
                    }
                }
            }
            b'/' if i + 1 < len && b[i + 1] == b'/' => {
                let sl = line;
                i += 2;
                let ts = i;
                while i < len && b[i] != b'\n' {
                    i += 1;
                }
                comments.push(JsoncComment {
                    line: sl,
                    text: input[ts..i].trim().into(),
                    kind: CommentKind::Line,
                });
            }
            b'/' if i + 1 < len && b[i + 1] == b'*' => {
                let sl = line;
                i += 2;
                let ts = i;
                let mut depth: u32 = 1;
                while i < len && depth > 0 {
                    if i + 1 < len && b[i] == b'/' && b[i + 1] == b'*' {
                        depth += 1;
                        i += 2;
                    } else if i + 1 < len && b[i] == b'*' && b[i + 1] == b'/' {
                        depth -= 1;
                        if depth == 0 {
                            comments.push(JsoncComment {
                                line: sl,
                                text: input[ts..i].trim().into(),
                                kind: CommentKind::Block,
                            });
                        }
                        i += 2;
                    } else {
                        if b[i] == b'\n' {
                            line += 1;
                        }
                        i += 1;
                    }
                }
            }
            _ => {
                i += 1;
            }
        }
    }
    comments
}

fn remove_trailing_commas(input: &str) -> String {
    let b = input.as_bytes();
    let (len, mut out, mut i) = (b.len(), String::with_capacity(b.len()), 0);
    while i < len {
        if b[i] == b'"' {
            out.push('"');
            i += 1;
            i = skip_string(input, i, &mut out);
        } else if b[i] == b',' {
            let mut j = i + 1;
            while j < len && matches!(b[j], b' ' | b'\t' | b'\n' | b'\r') {
                j += 1;
            }
            if j < len && matches!(b[j], b']' | b'}') {
                out.push(' ');
                i += 1;
            } else {
                out.push(',');
                i += 1;
            }
        } else {
            out.push(b[i] as char);
            i += 1;
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_strips_comments_and_trailing_commas() {
        let v = parse_jsonc("{\n // c\n \"a\": 1,\n /* b */ \"b\": 2,\n}").unwrap();
        assert_eq!(v["a"], 1);
        assert_eq!(v["b"], 2);
    }
    #[test]
    fn comments_inside_strings_preserved() {
        let v = parse_jsonc(r#"{"u":"https://x.com","n":"/* not */"}"#).unwrap();
        assert_eq!(v["u"], "https://x.com");
        assert_eq!(v["n"], "/* not */");
    }
    #[test]
    fn escaped_quotes() {
        assert_eq!(parse_jsonc(r#"{"k":"v\"al"}"#).unwrap()["k"], "v\"al");
    }
    #[test]
    fn strip_preserves_line_count() {
        let s = "{\n  // comment\n  \"a\": 1\n}";
        assert_eq!(strip_comments(s).lines().count(), s.lines().count());
    }
    #[test]
    fn format_round_trip() {
        let v = parse_jsonc(r#"{"a":1,"b":[2,3]}"#).unwrap();
        assert_eq!(v, parse_jsonc(&format_jsonc(&v, 2)).unwrap());
    }
    #[test]
    fn with_comments_extracts() {
        let (v, c) = parse_jsonc_with_comments("{\n // l\n /* b */\n \"a\":1\n}").unwrap();
        assert_eq!(v["a"], 1);
        assert_eq!(c.len(), 2);
        assert_eq!(c[0].kind, CommentKind::Line);
        assert_eq!(c[1].kind, CommentKind::Block);
    }
    #[test]
    fn modify_preserves_comments() {
        let r = modify_jsonc("{\n // keep\n \"f\": 14\n}", &["f"], &Value::from(16)).unwrap();
        assert!(r.contains("// keep"));
        assert_eq!(parse_jsonc(&r).unwrap()["f"], 16);
    }
    #[test]
    fn nested_block_comments() {
        assert_eq!(
            parse_jsonc("{\n /* o /* i */ s */\n \"a\":1\n}").unwrap()["a"],
            1
        );
    }
}
