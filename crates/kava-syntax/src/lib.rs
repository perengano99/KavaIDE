pub mod highlight;
pub mod java_ast;

use std::path::Path;

use helix_core::syntax::Loader;
use serde::{Deserialize, Serialize};
use thiserror::Error;

pub use highlight::{detect_language_from_path, highlight_viewport, HighlightSpan};
pub use java_ast::{
    extract_java_outline, find_java_symbol, syntax_errors, AstSymbol, SymbolKind, SyntaxDiagnostic,
};

/// Supported Java-ecosystem languages loaded from KavaIDE's pruned `languages.toml`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SupportedLanguage {
    Java,
    Json,
    Xml,
    Yaml,
    Properties,
    Groovy,
    Kotlin,
    Toml,
    Markdown,
}

impl SupportedLanguage {
    pub fn id(self) -> &'static str {
        match self {
            Self::Java => "java",
            Self::Json => "json",
            Self::Xml => "xml",
            Self::Yaml => "yaml",
            Self::Properties => "properties",
            Self::Groovy => "groovy",
            Self::Kotlin => "kotlin",
            Self::Toml => "toml",
            Self::Markdown => "markdown",
        }
    }

    pub fn from_path(path: &Path) -> Option<Self> {
        let name = path.file_name()?.to_str()?;
        if name.starts_with("Jenkinsfile") {
            return Some(Self::Groovy);
        }
        let ext = path.extension()?.to_str()?.to_ascii_lowercase();
        match ext.as_str() {
            "java" | "jav" => Some(Self::Java),
            "json" | "jsonl" => Some(Self::Json),
            "xml" | "xsd" | "xsl" | "fxml" | "svg" | "iml" | "checkstyle" | "tld" | "wsdl"
            | "jmx" => Some(Self::Xml),
            "yml" | "yaml" => Some(Self::Yaml),
            "properties" | "prefs" => Some(Self::Properties),
            "gradle" | "groovy" => Some(Self::Groovy),
            "kt" | "kts" => Some(Self::Kotlin),
            "toml" => Some(Self::Toml),
            "md" | "markdown" => Some(Self::Markdown),
            _ => None,
        }
    }
}

#[derive(Debug, Error)]
pub enum SyntaxError {
    #[error("invalid JSON: {0}")]
    InvalidJson(#[from] serde_json::Error),
}

/// Builds default `helix_core::syntax::Loader` scoped to KavaIDE's 9 Java-ecosystem languages.
pub fn default_java_loader() -> Loader {
    helix_core::config::default_lang_loader()
}

/// Formats JSON document with configurable space indentation.
pub fn format_json(source: &str, indent: usize) -> Result<String, SyntaxError> {
    let value: serde_json::Value = serde_json::from_str(source)?;
    let spaces = " ".repeat(indent.clamp(1, 8));
    let formatter = serde_json::ser::PrettyFormatter::with_indent(spaces.as_bytes());
    let mut buf = Vec::new();
    let mut ser = serde_json::Serializer::with_formatter(&mut buf, formatter);
    value.serialize(&mut ser)?;
    let mut formatted = String::from_utf8_lossy(&buf).into_owned();
    formatted.push('\n');
    Ok(formatted)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn loads_only_java_ecosystem_languages() {
        let loader = default_java_loader();
        for lang in [
            SupportedLanguage::Java,
            SupportedLanguage::Json,
            SupportedLanguage::Xml,
            SupportedLanguage::Yaml,
            SupportedLanguage::Properties,
            SupportedLanguage::Groovy,
            SupportedLanguage::Kotlin,
            SupportedLanguage::Toml,
            SupportedLanguage::Markdown,
        ] {
            assert!(
                loader.language_for_name(lang.id()).is_some(),
                "missing language config for {}",
                lang.id()
            );
        }
        assert!(loader.language_for_name("rust").is_none());
    }

    #[test]
    fn java_ast_outline_and_symbol_lookup() {
        let src = r#"
package demo;

public class Calculator {
    private int acc;

    public Calculator(int seed) {
        this.acc = seed;
    }

    public int add(int v) {
        return acc + v;
    }
}
"#;
        let outline = extract_java_outline(src);
        assert_eq!(outline.len(), 1);
        let cls = &outline[0];
        assert_eq!(cls.name, "Calculator");
        assert_eq!(cls.kind, SymbolKind::Class);
        assert_eq!(cls.children.len(), 3);
        assert_eq!(cls.children[0].kind, SymbolKind::Field);
        assert_eq!(cls.children[0].name, "acc");
        assert_eq!(cls.children[1].kind, SymbolKind::Constructor);
        assert_eq!(cls.children[2].kind, SymbolKind::Method);
        assert_eq!(cls.children[2].name, "add");

        let found = find_java_symbol(src, "Calculator.add").unwrap();
        assert_eq!(found.kind, SymbolKind::Method);
        assert!(src[found.start_byte..found.end_byte].contains("return acc + v;"));
        assert!(find_java_symbol(src, "Calculator.missing").is_none());
    }

    #[test]
    fn viewport_highlight_java_and_json() {
        let java_src = "public class App {\n  int x = 42;\n  String s = \"hi\";\n}\n";
        let spans = highlight_viewport(Some(SupportedLanguage::Java), java_src, 1, 2);
        assert_eq!(spans.len(), 2);
        assert!(spans[0].iter().any(|s| s.token == "constant"));
        assert!(spans[1].iter().any(|s| s.token == "string"));

        let json_src = "{\n  \"kava\": true\n}\n";
        let json_spans = highlight_viewport(Some(SupportedLanguage::Json), json_src, 1, 1);
        assert_eq!(json_spans.len(), 1);
        assert!(!json_spans[0].is_empty());
    }

    #[test]
    fn json_formatter_valid_and_invalid() {
        let ok = format_json(r#"{"b":1,"a":[true,2]}"#, 2).unwrap();
        assert_eq!(ok, "{\n  \"a\": [\n    true,\n    2\n  ],\n  \"b\": 1\n}\n");
        assert!(format_json("{bad json", 2).is_err());
    }
}
