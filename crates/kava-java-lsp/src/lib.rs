pub mod build;
pub mod jar;
pub mod jdk;
pub mod jdtls;
pub mod types;
pub mod uri;

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

pub use jdtls::JdtLsBackend;
pub use types::{
    BuildDiagnostic, BuildPathConfig, BuildTaskResult, BuildTaskSpec, CodeActionItem,
    CompilerConfig, CompletionItem, Diagnostic, DiagnosticSeverity, GradleConfig,
    GradleConfigDeps, GradleDependencyNode, GradleProjectModel, GradleRunPreset, GradleTaskNode,
    HoverInfo, InlayHintItem, JarEntryInfo, LibraryEntry, LibraryScope, Location, LspState,
    LspStatusSnapshot, MavenConfig, Position, ProjectConfig, Range, ResolvedClasspath,
    TestFailure, TextEdit, TypeHierarchyDirection, TypeHierarchyItem, TypeHierarchyResult,
    WorkspaceEdit, WorkspaceSymbol,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum MemoryProfile {
    /// Small projects (<100 files): -Xmx512m
    Light,
    /// Typical projects (100-1,000 files): -Xmx896m
    Balanced,
    /// Large multi-module repos (>1,000 files): -Xmx1400m
    Large,
}

impl MemoryProfile {
    pub fn max_heap_mb(self) -> u32 {
        match self {
            Self::Light => 512,
            Self::Balanced => 896,
            Self::Large => 1400,
        }
    }

    /// Recommended JDK 25 Generational ZGC flags that return idle memory back to Windows.
    pub fn jvm_args(self) -> Vec<String> {
        vec![
            format!("-Xmx{}m", self.max_heap_mb()),
            "-XX:+UseZGC".to_string(),
            "-XX:ZUncommitDelay=30".to_string(),
        ]
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum BuildSystem {
    Plain,
    Maven,
    Gradle,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JdkInstallation {
    pub name: String,
    pub path: PathBuf,
    pub major_version: u16,
}

/// Pluggable Java LSP abstraction. MVP uses Eclipse JDT.LS; lightweight backends remain pluggable.
pub trait JavaLspBackend: Send + Sync {
    fn backend_id(&self) -> &'static str;
    fn status(&self) -> LspStatusSnapshot;
    fn is_running(&self) -> bool;
    fn start(&mut self, workspace_root: &Path) -> anyhow::Result<()>;
    fn hibernate(&mut self) -> anyhow::Result<()>;
    fn restart(&mut self, workspace_root: &Path) -> anyhow::Result<()>;

    fn did_open(&self, _path: &Path, _language_id: &str, _version: u64, _text: &str) -> anyhow::Result<()> {
        Ok(())
    }
    fn did_change(&self, _path: &Path, _version: u64, _text: &str) -> anyhow::Result<()> {
        Ok(())
    }
    fn did_save(&self, _path: &Path) -> anyhow::Result<()> {
        Ok(())
    }
    fn did_close(&self, _path: &Path) -> anyhow::Result<()> {
        Ok(())
    }
    fn sync_referenced_libraries(&self, _workspace_root: &Path) -> anyhow::Result<bool> {
        Ok(false)
    }
    fn sync_project_config(
        &self,
        _workspace_root: &Path,
        _cfg: &ProjectConfig,
    ) -> anyhow::Result<bool> {
        Ok(false)
    }
    fn clean_workspace_and_restart(&mut self, workspace_root: &Path) -> anyhow::Result<()> {
        self.restart(workspace_root)
    }
    fn set_diagnostics_listener(&self, _listener: std::sync::Arc<dyn Fn(PathBuf) + Send + Sync>) {}

    fn diagnostics(&self, path: &Path) -> Vec<Diagnostic>;
    fn completion(&self, _path: &Path, _pos: Position) -> anyhow::Result<Vec<CompletionItem>> {
        Ok(Vec::new())
    }
    fn resolve_completion_item(&self, item: CompletionItem) -> anyhow::Result<CompletionItem> {
        Ok(item)
    }
    fn hover(&self, _path: &Path, _pos: Position) -> anyhow::Result<Option<HoverInfo>> {
        Ok(None)
    }
    fn goto_definition(&self, path: &Path, pos: Position) -> anyhow::Result<Option<Location>>;
    fn goto_implementation(&self, _path: &Path, _pos: Position) -> anyhow::Result<Vec<Location>> {
        Ok(Vec::new())
    }
    fn find_references(
        &self,
        _path: &Path,
        _pos: Position,
        _include_declaration: bool,
    ) -> anyhow::Result<Vec<Location>> {
        Ok(Vec::new())
    }
    fn type_hierarchy(
        &self,
        _path: &Path,
        _pos: Position,
        _direction: TypeHierarchyDirection,
    ) -> anyhow::Result<TypeHierarchyResult> {
        Ok(TypeHierarchyResult {
            root: None,
            supertypes: Vec::new(),
            subtypes: Vec::new(),
        })
    }
    fn workspace_symbols(&self, _query: &str) -> anyhow::Result<Vec<WorkspaceSymbol>> {
        Ok(Vec::new())
    }
    fn code_actions(&self, _path: &Path, _range: Range) -> anyhow::Result<Vec<CodeActionItem>> {
        Ok(Vec::new())
    }
    fn rename(
        &self,
        _path: &Path,
        _pos: Position,
        _new_name: &str,
    ) -> anyhow::Result<Option<WorkspaceEdit>> {
        Ok(None)
    }
    fn format_document(&self, _path: &Path) -> anyhow::Result<Vec<TextEdit>> {
        Ok(Vec::new())
    }
    fn organize_imports(&self, _path: &Path) -> anyhow::Result<Option<WorkspaceEdit>> {
        Ok(None)
    }
    fn inlay_hints(&self, _path: &Path, _range: Range) -> anyhow::Result<Vec<InlayHintItem>> {
        Ok(Vec::new())
    }
    fn class_file_contents(&self, _jdt_uri: &str) -> anyhow::Result<Option<String>> {
        Ok(None)
    }
    fn execute_command(
        &self,
        _command: &str,
        _arguments: Vec<serde_json::Value>,
    ) -> anyhow::Result<serde_json::Value> {
        Ok(serde_json::Value::Null)
    }
}

/// Lightweight stub backend for isolated unit tests and read-only mode.
#[derive(Debug, Default)]
pub struct StubJavaLspBackend;

impl JavaLspBackend for StubJavaLspBackend {
    fn backend_id(&self) -> &'static str {
        "stub-uninitialized"
    }

    fn status(&self) -> LspStatusSnapshot {
        LspStatusSnapshot {
            backend_id: self.backend_id().to_string(),
            state: LspState::Stopped,
            pid: None,
            workspace_root: None,
            jdk_used: None,
            last_error: None,
        }
    }

    fn is_running(&self) -> bool {
        false
    }

    fn start(&mut self, _workspace_root: &Path) -> anyhow::Result<()> {
        Ok(())
    }

    fn hibernate(&mut self) -> anyhow::Result<()> {
        Ok(())
    }

    fn restart(&mut self, _workspace_root: &Path) -> anyhow::Result<()> {
        Ok(())
    }

    fn diagnostics(&self, _path: &Path) -> Vec<Diagnostic> {
        Vec::new()
    }

    fn goto_definition(&self, _path: &Path, _pos: Position) -> anyhow::Result<Option<Location>> {
        Ok(None)
    }
}
