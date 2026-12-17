use std::path::Path;

use ropey::Rope;
use serde::{Deserialize, Serialize};
use tree_house::tree_sitter::{Grammar, InactiveQueryCursor, Parser, Query, RopeInput};

use crate::SupportedLanguage;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HighlightSpan {
    pub start_col: usize,
    pub end_col: usize,
    pub token: &'static str,
}

/// Highlights only lines in `[start_line, start_line + line_count)` for viewport memory efficiency.
pub fn highlight_viewport(
    lang: Option<SupportedLanguage>,
    source: &str,
    start_line: usize,
    line_count: usize,
) -> Vec<Vec<HighlightSpan>> {
    let lines: Vec<&str> = source.lines().collect();
    let total_lines = if source.ends_with('\n') {
        lines.len() + 1
    } else {
        lines.len().max(1)
    };
    let clamped_start = start_line.min(total_lines);
    let end_line = clamped_start.saturating_add(line_count).min(total_lines);
    let out_len = end_line.saturating_sub(clamped_start);
    let mut result = vec![Vec::new(); out_len];
    if out_len == 0 {
        return result;
    }

    let Some(lang) = lang else {
        return result;
    };

    if let Some((grammar, query_src)) = ts_grammar_and_query(lang) {
        if let Some(spans) =
            highlight_with_tree_sitter(grammar, query_src, source, clamped_start, end_line)
        {
            return spans;
        }
    }

    // Lightweight fallback lexer for properties/groovy/kotlin
    for (idx, line_idx) in (clamped_start..end_line).enumerate() {
        let line_text = lines.get(line_idx).copied().unwrap_or("");
        result[idx] = lex_line_fallback(lang, line_text);
    }
    result
}

pub(crate) fn ts_grammar_and_query(lang: SupportedLanguage) -> Option<(Grammar, &'static str)> {
    match lang {
        SupportedLanguage::Java => Grammar::try_from(tree_sitter_java::LANGUAGE)
            .ok()
            .map(|g| (g, tree_sitter_java::HIGHLIGHTS_QUERY)),
        SupportedLanguage::Json => Grammar::try_from(tree_sitter_json::LANGUAGE)
            .ok()
            .map(|g| (g, tree_sitter_json::HIGHLIGHTS_QUERY)),
        SupportedLanguage::Xml => Grammar::try_from(tree_sitter_xml::LANGUAGE_XML)
            .ok()
            .map(|g| (g, tree_sitter_xml::XML_HIGHLIGHT_QUERY)),
        SupportedLanguage::Toml => Grammar::try_from(tree_sitter_toml_ng::LANGUAGE)
            .ok()
            .map(|g| (g, tree_sitter_toml_ng::HIGHLIGHTS_QUERY)),
        SupportedLanguage::Yaml => Grammar::try_from(tree_sitter_yaml::LANGUAGE)
            .ok()
            .map(|g| (g, tree_sitter_yaml::HIGHLIGHTS_QUERY)),
        SupportedLanguage::Markdown => Grammar::try_from(tree_sitter_md::LANGUAGE)
            .ok()
            .map(|g| (g, tree_sitter_md::HIGHLIGHT_QUERY_BLOCK)),
        SupportedLanguage::Properties | SupportedLanguage::Groovy | SupportedLanguage::Kotlin => {
            None
        }
    }
}

fn highlight_with_tree_sitter(
    grammar: Grammar,
    query_src: &str,
    source: &str,
    start_line: usize,
    end_line: usize,
) -> Option<Vec<Vec<HighlightSpan>>> {
    let mut parser = Parser::new();
    parser.set_grammar(grammar).ok()?;
    let rope = Rope::from_str(source);
    let tree = parser.parse(RopeInput::new(rope.slice(..)), None)?;
    let query = Query::new(grammar, query_src, |_, _| Ok(())).ok()?;

    let line_offsets = compute_line_byte_ranges(source);
    let viewport_count = end_line.saturating_sub(start_line);
    let mut out = vec![Vec::new(); viewport_count];
    if viewport_count == 0 {
        return Some(out);
    }

    let range_start_byte = line_offsets
        .get(start_line)
        .map(|(s, _)| *s)
        .unwrap_or(source.len());
    let range_end_byte = line_offsets
        .get(end_line.saturating_sub(1))
        .map(|(_, e)| *e)
        .unwrap_or(source.len());

    let inactive = InactiveQueryCursor::new(range_start_byte as u32..range_end_byte as u32, u32::MAX);
    let root = tree.root_node();
    let mut cursor = inactive.execute_query(&query, &root, RopeInput::new(rope.slice(..)));

    while let Some((mat, capture_idx)) = cursor.next_matched_node() {
        let matched = mat.matched_node(capture_idx);
        let node = &matched.node;
        let cap_name = query.capture_name(matched.capture);
        let token = normalize_token_kind(cap_name);

        let n_start = node.start_byte() as usize;
        let n_end = node.end_byte() as usize;
        if n_start >= n_end {
            continue;
        }

        let start_row = byte_to_line(&line_offsets, n_start).max(start_line);
        let end_row = byte_to_line(&line_offsets, n_end.saturating_sub(1))
            .min(end_line.saturating_sub(1));

        for row in start_row..=end_row {
            let Some(&(line_start_b, line_end_b)) = line_offsets.get(row) else {
                continue;
            };
            let slice_start_b = n_start.max(line_start_b);
            let slice_end_b = n_end.min(line_end_b);
            if slice_start_b >= slice_end_b {
                continue;
            }
            let line_str = &source[line_start_b..line_end_b];
            let start_col = line_str[..(slice_start_b - line_start_b)].chars().count();
            let end_col = line_str[..(slice_end_b - line_start_b)].chars().count();
            if start_col < end_col {
                out[row - start_line].push(HighlightSpan {
                    start_col,
                    end_col,
                    token,
                });
            }
        }
    }

    for row_spans in &mut out {
        row_spans.sort_by_key(|s| (s.start_col, s.end_col));
    }

    Some(out)
}

pub(crate) fn compute_line_byte_ranges(source: &str) -> Vec<(usize, usize)> {
    let mut ranges = Vec::new();
    let mut line_start = 0usize;
    for (idx, b) in source.bytes().enumerate() {
        if b == b'\n' {
            let line_end = if idx > line_start && source.as_bytes()[idx - 1] == b'\r' {
                idx - 1
            } else {
                idx
            };
            ranges.push((line_start, line_end));
            line_start = idx + 1;
        }
    }
    if line_start <= source.len() {
        let line_end = source.trim_end_matches('\r').len();
        ranges.push((line_start, line_end.max(line_start)));
    }
    ranges
}

pub(crate) fn byte_to_line(line_offsets: &[(usize, usize)], byte_idx: usize) -> usize {
    match line_offsets.binary_search_by_key(&byte_idx, |(s, _)| *s) {
        Ok(i) => i,
        Err(i) => i.saturating_sub(1),
    }
}

fn normalize_token_kind(capture: &str) -> &'static str {
    let head = capture.split('.').next().unwrap_or(capture);
    match head {
        "keyword" => "keyword",
        "type" | "constructor" => "type",
        "function" | "method" => "function",
        "string" => "string",
        "number" | "float" | "constant" | "boolean" => "constant",
        "comment" => "comment",
        "operator" => "operator",
        "punctuation" => "punctuation",
        "property" | "attribute" | "tag" => "property",
        "variable" => "variable",
        _ => "text",
    }
}

fn lex_line_fallback(lang: SupportedLanguage, line: &str) -> Vec<HighlightSpan> {
    let mut spans = Vec::new();
    let trimmed = line.trim_start();
    let lead_ws = line.chars().count() - trimmed.chars().count();

    match lang {
        SupportedLanguage::Properties => {
            if trimmed.starts_with('#') || trimmed.starts_with('!') {
                spans.push(HighlightSpan {
                    start_col: lead_ws,
                    end_col: line.chars().count(),
                    token: "comment",
                });
                return spans;
            }
            if let Some(eq_idx) = line.find(['=', ':']) {
                let key_end = line[..eq_idx].chars().count();
                if key_end > lead_ws {
                    spans.push(HighlightSpan {
                        start_col: lead_ws,
                        end_col: key_end,
                        token: "property",
                    });
                }
                let val_start = key_end + 1;
                let total_chars = line.chars().count();
                if total_chars > val_start {
                    spans.push(HighlightSpan {
                        start_col: val_start,
                        end_col: total_chars,
                        token: "string",
                    });
                }
            }
        }
        SupportedLanguage::Groovy | SupportedLanguage::Kotlin => {
            if let Some(comment_pos) = line.find("//") {
                let col = line[..comment_pos].chars().count();
                spans.push(HighlightSpan {
                    start_col: col,
                    end_col: line.chars().count(),
                    token: "comment",
                });
            }
            for kw in [
                "fun", "val", "var", "class", "interface", "object", "def", "import", "package",
                "return", "if", "else", "for", "while", "plugins", "dependencies", "repositories",
                "implementation", "testImplementation", "id", "apply",
            ] {
                let mut offset = 0;
                while let Some(pos) = line[offset..].find(kw) {
                    let abs = offset + pos;
                    let before_ok = abs == 0
                        || !line[..abs]
                            .chars()
                            .next_back()
                            .is_some_and(|c| c.is_alphanumeric() || c == '_');
                    let after_idx = abs + kw.len();
                    let after_ok = after_idx == line.len()
                        || !line[after_idx..]
                            .chars()
                            .next()
                            .is_some_and(|c| c.is_alphanumeric() || c == '_');
                    if before_ok && after_ok {
                        let start_col = line[..abs].chars().count();
                        let end_col = start_col + kw.chars().count();
                        spans.push(HighlightSpan {
                            start_col,
                            end_col,
                            token: "keyword",
                        });
                    }
                    offset = after_idx;
                }
            }
        }
        _ => {}
    }

    spans.sort_by_key(|s| (s.start_col, s.end_col));
    spans
}

pub fn detect_language_from_path(path: &Path) -> Option<SupportedLanguage> {
    SupportedLanguage::from_path(path)
}
