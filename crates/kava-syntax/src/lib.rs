use helix_core::syntax::Loader;
use serde::{Deserialize, Serialize};

/// Supported Java-ecosystem languages loaded from KavaIDE's pruned `languages.toml`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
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
}

/// Builds the default `helix_core::syntax::Loader` scoped to KavaIDE's 9 Java-ecosystem languages.
pub fn default_java_loader() -> Loader {
    helix_core::config::default_lang_loader()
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
}
