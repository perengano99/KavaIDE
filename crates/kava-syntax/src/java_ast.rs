use ropey::Rope;
use serde::{Deserialize, Serialize};
use tree_house::tree_sitter::{Grammar, Node, Parser, RopeInput};

use crate::{
    highlight::{byte_to_line, compute_line_byte_ranges, ts_grammar_and_query},
    SupportedLanguage,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SymbolKind {
    Class,
    Interface,
    Enum,
    Record,
    Method,
    Constructor,
    Field,
    EnumConstant,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AstSymbol {
    pub name: String,
    pub kind: SymbolKind,
    pub signature: String,
    pub start_line: usize,
    pub end_line: usize,
    pub start_byte: usize,
    pub end_byte: usize,
    pub children: Vec<AstSymbol>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SyntaxDiagnostic {
    pub line: usize,
    pub column: usize,
    pub end_line: usize,
    pub end_column: usize,
    pub message: String,
}

/// Extracts hierarchical Java AST outline (classes, interfaces, enums, records, methods, fields).
pub fn extract_java_outline(source: &str) -> Vec<AstSymbol> {
    let Ok(grammar) = Grammar::try_from(tree_sitter_java::LANGUAGE) else {
        return Vec::new();
    };
    let mut parser = Parser::new();
    if parser.set_grammar(grammar).is_err() {
        return Vec::new();
    }
    let rope = Rope::from_str(source);
    let Some(tree) = parser.parse(RopeInput::new(rope.slice(..)), None) else {
        return Vec::new();
    };
    let line_offsets = compute_line_byte_ranges(source);
    collect_java_symbols(tree.root_node(), source, &line_offsets)
}

/// Finds a symbol by dot-separated path (e.g. `"Main.run"` or `"run"`).
pub fn find_java_symbol(source: &str, symbol_path: &str) -> Option<AstSymbol> {
    let outline = extract_java_outline(source);
    let parts: Vec<&str> = symbol_path.split('.').filter(|p| !p.is_empty()).collect();
    if parts.is_empty() {
        return None;
    }

    if let Some(exact) = find_path_recursive(&outline, &parts) {
        return Some(exact);
    }
    if parts.len() == 1 {
        return find_first_by_name(&outline, parts[0]);
    }
    None
}

fn find_path_recursive(nodes: &[AstSymbol], parts: &[&str]) -> Option<AstSymbol> {
    let head = parts[0];
    for sym in nodes {
        if sym.name == head {
            if parts.len() == 1 {
                return Some(sym.clone());
            }
            if let Some(found) = find_path_recursive(&sym.children, &parts[1..]) {
                return Some(found);
            }
        }
    }
    None
}

fn find_first_by_name(nodes: &[AstSymbol], target: &str) -> Option<AstSymbol> {
    for sym in nodes {
        if sym.name == target {
            return Some(sym.clone());
        }
        if let Some(child) = find_first_by_name(&sym.children, target) {
            return Some(child);
        }
    }
    None
}

fn collect_java_symbols(
    node: Node<'_>,
    source: &str,
    line_offsets: &[(usize, usize)],
) -> Vec<AstSymbol> {
    let mut symbols = Vec::new();

    for child in node.children() {
        match child.kind() {
            "class_declaration" => {
                if let Some(sym) = build_type_symbol(child, SymbolKind::Class, source, line_offsets)
                {
                    symbols.push(sym);
                }
            }
            "interface_declaration" | "annotation_type_declaration" => {
                if let Some(sym) =
                    build_type_symbol(child, SymbolKind::Interface, source, line_offsets)
                {
                    symbols.push(sym);
                }
            }
            "enum_declaration" => {
                if let Some(sym) = build_type_symbol(child, SymbolKind::Enum, source, line_offsets)
                {
                    symbols.push(sym);
                }
            }
            "record_declaration" => {
                if let Some(sym) =
                    build_type_symbol(child, SymbolKind::Record, source, line_offsets)
                {
                    symbols.push(sym);
                }
            }
            "method_declaration" => {
                if let Some(sym) =
                    build_callable_symbol(child, SymbolKind::Method, source, line_offsets)
                {
                    symbols.push(sym);
                }
            }
            "constructor_declaration" => {
                if let Some(sym) =
                    build_callable_symbol(child, SymbolKind::Constructor, source, line_offsets)
                {
                    symbols.push(sym);
                }
            }
            "field_declaration" => {
                collect_field_symbols(child, source, line_offsets, &mut symbols);
            }
            "enum_constant" => {
                if let Some(name) = node_field_text(&child, "name", source) {
                    let sb = child.start_byte() as usize;
                    let eb = child.end_byte() as usize;
                    symbols.push(AstSymbol {
                        name: name.to_string(),
                        kind: SymbolKind::EnumConstant,
                        signature: name.to_string(),
                        start_line: byte_to_line(line_offsets, sb),
                        end_line: byte_to_line(line_offsets, eb.saturating_sub(1)),
                        start_byte: sb,
                        end_byte: eb,
                        children: Vec::new(),
                    });
                }
            }
            _ => {
                let nested = collect_java_symbols(child, source, line_offsets);
                symbols.extend(nested);
            }
        }
    }
    symbols
}

fn build_type_symbol(
    node: Node<'_>,
    kind: SymbolKind,
    source: &str,
    line_offsets: &[(usize, usize)],
) -> Option<AstSymbol> {
    let name = node_field_text(&node, "name", source)?.to_string();
    let body = child_by_field(&node, "body");
    let children = body
        .as_ref()
        .map(|b| collect_java_symbols(b.clone(), source, line_offsets))
        .unwrap_or_default();

    let sb = node.start_byte() as usize;
    let eb = node.end_byte() as usize;
    let sig_end = body.map(|b| b.start_byte() as usize).unwrap_or(eb);
    let signature = source[sb..sig_end]
        .trim()
        .replace('\n', " ")
        .replace('\r', "");

    Some(AstSymbol {
        name,
        kind,
        signature,
        start_line: byte_to_line(line_offsets, sb),
        end_line: byte_to_line(line_offsets, eb.saturating_sub(1)),
        start_byte: sb,
        end_byte: eb,
        children,
    })
}

fn build_callable_symbol(
    node: Node<'_>,
    kind: SymbolKind,
    source: &str,
    line_offsets: &[(usize, usize)],
) -> Option<AstSymbol> {
    let name = node_field_text(&node, "name", source)?.to_string();
    let sb = node.start_byte() as usize;
    let eb = node.end_byte() as usize;
    let body_start = child_by_field(&node, "body")
        .map(|b| b.start_byte() as usize)
        .unwrap_or(eb);
    let signature = source[sb..body_start]
        .trim()
        .replace('\n', " ")
        .replace('\r', "");

    Some(AstSymbol {
        name,
        kind,
        signature,
        start_line: byte_to_line(line_offsets, sb),
        end_line: byte_to_line(line_offsets, eb.saturating_sub(1)),
        start_byte: sb,
        end_byte: eb,
        children: Vec::new(),
    })
}

fn collect_field_symbols(
    node: Node<'_>,
    source: &str,
    line_offsets: &[(usize, usize)],
    out: &mut Vec<AstSymbol>,
) {
    let sb = node.start_byte() as usize;
    let eb = node.end_byte() as usize;
    let signature = source[sb..eb]
        .trim()
        .replace('\n', " ")
        .replace('\r', "");

    for child in node.children() {
        if child.kind() == "variable_declarator" {
            if let Some(name) = node_field_text(&child, "name", source) {
                out.push(AstSymbol {
                    name: name.to_string(),
                    kind: SymbolKind::Field,
                    signature: signature.clone(),
                    start_line: byte_to_line(line_offsets, sb),
                    end_line: byte_to_line(line_offsets, eb.saturating_sub(1)),
                    start_byte: sb,
                    end_byte: eb,
                    children: Vec::new(),
                });
            }
        }
    }
}

fn child_by_field<'t>(node: &Node<'t>, field: &str) -> Option<Node<'t>> {
    let mut cursor = node.walk();
    if !cursor.goto_first_child() {
        return None;
    }
    loop {
        if cursor.field_name() == Some(field) {
            return Some(cursor.node());
        }
        if !cursor.goto_next_sibling() {
            break;
        }
    }
    None
}

fn node_field_text<'a>(node: &Node<'_>, field: &str, source: &'a str) -> Option<&'a str> {
    let child = child_by_field(node, field)?;
    source.get(child.start_byte() as usize..child.end_byte() as usize)
}

/// Collects Tree-sitter syntax errors (`ERROR` / `MISSING` nodes) for supported languages.
pub fn syntax_errors(lang: SupportedLanguage, source: &str) -> Vec<SyntaxDiagnostic> {
    let Some((grammar, _)) = ts_grammar_and_query(lang) else {
        return Vec::new();
    };
    let mut parser = Parser::new();
    if parser.set_grammar(grammar).is_err() {
        return Vec::new();
    }
    let rope = Rope::from_str(source);
    let Some(tree) = parser.parse(RopeInput::new(rope.slice(..)), None) else {
        return Vec::new();
    };
    let line_offsets = compute_line_byte_ranges(source);
    let mut diags = Vec::new();
    collect_error_nodes(tree.root_node(), source, &line_offsets, &mut diags);
    diags
}

fn collect_error_nodes(
    node: Node<'_>,
    source: &str,
    line_offsets: &[(usize, usize)],
    out: &mut Vec<SyntaxDiagnostic>,
) {
    if node.kind() == "ERROR" || node.is_missing() {
        let sb = node.start_byte() as usize;
        let eb = node.end_byte() as usize;
        let (line, column) = byte_to_line_col(source, line_offsets, sb);
        let (end_line, end_column) = byte_to_line_col(source, line_offsets, eb);
        let message = if node.is_missing() {
            format!("missing syntax token `{}`", node.kind())
        } else {
            "syntax error".to_string()
        };
        out.push(SyntaxDiagnostic {
            line,
            column,
            end_line,
            end_column,
            message,
        });
        return;
    }

    for child in node.children() {
        collect_error_nodes(child, source, line_offsets, out);
    }
}

fn byte_to_line_col(
    source: &str,
    line_offsets: &[(usize, usize)],
    byte_idx: usize,
) -> (usize, usize) {
    let line = byte_to_line(line_offsets, byte_idx);
    let line_start = line_offsets.get(line).map(|(s, _)| *s).unwrap_or(0);
    let clamped = byte_idx.min(source.len()).max(line_start);
    let col = source
        .get(line_start..clamped)
        .map(|s| s.chars().count())
        .unwrap_or(0);
    (line, col)
}
