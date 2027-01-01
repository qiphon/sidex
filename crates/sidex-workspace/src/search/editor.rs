//! Find in Files. Its edit ranges use UTF-16 columns and normalized line endings.
//! The older workspace and replacement APIs use byte offsets and stay separate.
use super::{
    workspace_walker, ContextLine, QuickOpenOptions, SearchEngine, BINARY_CHECK_BYTES,
    DEFAULT_MAX_FILE_SIZE, DEFAULT_MAX_RESULTS,
};
use crate::error::{WorkspaceError, WorkspaceResult};
use globset::{GlobBuilder, GlobSet, GlobSetBuilder};
use rayon::prelude::*;
use regex::{Regex, RegexBuilder};
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
#[allow(clippy::struct_excessive_bools)] // Mirrors independent workbench search switches.
pub struct EditorSearchOptions {
    #[serde(flatten)]
    walk: QuickOpenOptions,
    case_sensitive: bool,
    whole_word: bool,
    word_separators: Option<String>,
    is_regex: bool,
    is_multiline: bool,
    max_results: Option<usize>,
    max_file_size: Option<u64>,
    context_lines: usize,
    preview_chars: Option<usize>,
    ignore_glob_case: bool,
    include: Vec<String>,
    exclude: Vec<String>,
    sibling_excludes: Vec<SiblingExclude>,
}

#[derive(Debug, Deserialize)]
struct SiblingExclude {
    pattern: String,
    when: String,
}

#[derive(Debug, Serialize)]
pub struct EditorTextMatch {
    path: String,
    line_number: usize,
    end_line_number: usize,
    line_content: String,
    column: usize,
    end_column: usize,
    preview_column: usize,
    match_length: usize,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    context: Vec<ContextLine>,
}

fn globs(patterns: &[String], ignore_case: bool) -> WorkspaceResult<GlobSet> {
    let mut builder = GlobSetBuilder::new();
    for pattern in patterns {
        let glob = GlobBuilder::new(pattern)
            .case_insensitive(ignore_case)
            .literal_separator(true)
            .build()
            .map_err(|e| WorkspaceError::Other(e.to_string()))?;
        builder.add(glob);
    }
    builder
        .build()
        .map_err(|e| WorkspaceError::Other(e.to_string()))
}

impl SearchEngine {
    /// Apply exclusions before counting results, and stop walking once the limit is reached.
    pub fn search_with_options_for_editor(
        root: &Path,
        pattern: &str,
        options: &EditorSearchOptions,
    ) -> WorkspaceResult<Vec<EditorTextMatch>> {
        if pattern.is_empty() || options.max_results == Some(0) {
            return Ok(Vec::new());
        }
        let mut expression = if options.is_regex {
            pattern.to_owned()
        } else {
            regex::escape(&pattern.replace("\r\n", "\n"))
        };
        if options.whole_word && options.word_separators.is_none() {
            expression = format!(r"\b(?:{expression})\b");
        }
        let re = RegexBuilder::new(&expression)
            .case_insensitive(!options.case_sensitive)
            .multi_line(true)
            .build()?;
        let include = globs(&options.include, options.ignore_glob_case)?;
        let exclude = globs(&options.exclude, options.ignore_glob_case)?;
        let siblings = globs(
            &options
                .sibling_excludes
                .iter()
                .map(|s| s.pattern.clone())
                .collect::<Vec<_>>(),
            options.ignore_glob_case,
        )?;
        let base = root.to_owned();
        let count = AtomicUsize::new(0);
        let limit = options.max_results.unwrap_or(DEFAULT_MAX_RESULTS);
        let walk = workspace_walker(root, &options.walk)
            .max_filesize(Some(options.max_file_size.unwrap_or(DEFAULT_MAX_FILE_SIZE)))
            .filter_entry(move |entry| {
                entry.depth() == 0
                    || !exclude.is_match(entry.path().strip_prefix(&base).unwrap_or(entry.path()))
            })
            .build();
        let multiline = options.is_multiline || pattern.contains('\n');
        let hits = walk
            .take_while(|_| count.load(Ordering::Relaxed) < limit)
            .filter_map(Result::ok)
            .filter(|entry| entry.file_type().is_some_and(|ft| ft.is_file()))
            .par_bridge()
            .flat_map_iter(|entry| {
                let path = entry.path();
                let rel = path.strip_prefix(root).unwrap_or(path);
                if !include.is_empty() && !include.is_match(rel) {
                    return vec![];
                }
                for index in siblings.matches(rel) {
                    let stem = path.file_stem().unwrap_or_default().to_string_lossy();
                    let name = options.sibling_excludes[index]
                        .when
                        .replace("$(basename)", &stem);
                    if !name.contains(['/', '\\'])
                        && !name.is_empty()
                        && path.with_file_name(name).is_file()
                    {
                        return vec![];
                    }
                }
                let Ok(bytes) = std::fs::read(path) else {
                    return vec![];
                };
                if bytes[..bytes.len().min(BINARY_CHECK_BYTES)].contains(&0) {
                    return vec![];
                }
                let text = String::from_utf8_lossy(&bytes);
                let text = text.strip_prefix('\u{feff}').unwrap_or(&text);
                let normalized;
                let text = if text.contains('\r') {
                    normalized = text.replace("\r\n", "\n").replace('\r', "\n");
                    &normalized
                } else {
                    text
                };
                search_document(path, text, &re, multiline, options, || {
                    count.fetch_add(1, Ordering::Relaxed) < limit
                })
            })
            .collect();
        Ok(hits)
    }
}

// Mirror Monaco's isValidMatch. A separator just inside a match also
// establishes a boundary, for example when finding "C++" or ".config".
fn editor_word(text: &str, start: usize, end: usize, separators: &str) -> bool {
    let separates = |ch: char| matches!(ch, ' ' | '\t' | '\r' | '\n') || separators.contains(ch);
    let found = &text[start..end];
    (start == 0
        || text[..start].chars().next_back().is_some_and(separates)
        || found.chars().next().is_some_and(separates))
        && (end == text.len()
            || text[end..].chars().next().is_some_and(separates)
            || found.chars().next_back().is_some_and(separates))
}

fn search_document(
    path: &Path,
    text: &str,
    re: &Regex,
    multiline: bool,
    options: &EditorSearchOptions,
    reserve: impl Fn() -> bool,
) -> Vec<EditorTextMatch> {
    // Build the line index only for files that actually match. The offsets of a
    // regex match refer to its actual text, never to the typed expression.
    let mut starts = Vec::new();
    let mut hits = Vec::new();
    let mut previous_end = 0;
    let mut previous_column = 0;
    let preview = options.preview_chars.unwrap_or(1000).clamp(20, 10000);
    let mut emit = |start: usize, end: usize| {
        if options.whole_word
            && options
                .word_separators
                .as_deref()
                .is_some_and(|separators| !editor_word(text, start, end, separators))
        {
            return true;
        }
        if !reserve() {
            return false;
        }
        if starts.is_empty() {
            starts.push(0);
            starts.extend(memchr::memchr_iter(b'\n', text.as_bytes()).map(|i| i + 1));
        }
        let first = starts.partition_point(|&offset| offset <= start) - 1;
        let last = starts.partition_point(|&offset| offset <= end) - 1;
        let line_end = starts.get(last + 1).map_or(text.len(), |n| n - 1);
        // Count only the gap since the previous hit on a long minified line.
        let column = if previous_end > starts[first] {
            previous_column + text[previous_end..start].encode_utf16().count()
        } else {
            text[starts[first]..start].encode_utf16().count()
        };
        let preview_start =
            text.ceil_char_boundary(starts[first].max(start.saturating_sub(preview / 5)));
        let preview_end = text.floor_char_boundary(line_end.min(end + preview));
        let match_length = text[start..end].encode_utf16().count();
        previous_end = end;
        previous_column = if first == last {
            column + match_length
        } else {
            text[starts[last]..end].encode_utf16().count()
        };
        hits.push(EditorTextMatch {
            path: path.to_string_lossy().into_owned(),
            line_number: first + 1,
            end_line_number: last + 1,
            line_content: text[preview_start..preview_end].to_owned(),
            preview_column: text[preview_start..start].encode_utf16().count(),
            column,
            end_column: previous_column,
            match_length,
            context: Vec::new(),
        });
        true
    };
    if multiline {
        for m in re.find_iter(text) {
            if !emit(m.start(), m.end()) {
                break;
            }
        }
    } else {
        let mut offset = 0;
        'lines: for line in text.split_terminator('\n') {
            for m in re.find_iter(line) {
                if !emit(offset + m.start(), offset + m.end()) {
                    break 'lines;
                }
            }
            offset += line.len() + 1;
        }
    }
    if options.context_lines > 0 && !hits.is_empty() {
        add_context(&mut hits, text, &starts, options.context_lines);
    }
    hits
}

// Context and hits use the same snapshot. Each surrounding line is returned once.
fn add_context(hits: &mut [EditorTextMatch], text: &str, starts: &[usize], count: usize) {
    let mut next = 0;
    let lines = starts.len() - usize::from(text.ends_with('\n'));
    for index in 0..hits.len() {
        let next_match = hits.get(index + 1).map_or(lines, |m| m.line_number - 1);
        let hit = &mut hits[index];
        let start = hit.line_number - 1;
        let after = hit.end_line_number;
        let stop = next_match.min(after.saturating_add(count));
        for line in (next.max(start.saturating_sub(count))..start).chain(after..stop) {
            let end = starts.get(line + 1).map_or(text.len(), |n| n - 1);
            hit.context.push(ContextLine {
                line_number: line + 1,
                text: text[starts[line]..end].to_owned(),
            });
        }
        next = stop;
    }
}
