use std::path::PathBuf;

use serde::{Deserialize, Serialize};

use crate::{BuildSystem, MemoryProfile};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum LspState {
    Stopped,
    Starting,
    Running,
    Hibernated,
    Error,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LspStatusSnapshot {
    pub backend_id: String,
    pub state: LspState,
    pub pid: Option<u32>,
    pub workspace_root: Option<PathBuf>,
    pub jdk_used: Option<String>,
    pub last_error: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum LibraryScope {
    #[default]
    Compile,
    Runtime,
    Test,
    Provided,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LibraryEntry {
    pub path: String,
    #[serde(default)]
    pub scope: LibraryScope,
    #[serde(default)]
    pub sources_path: Option<String>,
    #[serde(default)]
    pub javadoc_path: Option<String>,
    #[serde(default = "default_true")]
    pub enabled: bool,
}

fn default_true() -> bool {
    true
}

fn default_encoding() -> String {
    "UTF-8".to_string()
}

fn default_null_analysis() -> String {
    "interactive".to_string()
}

fn default_lib_excludes() -> Vec<String> {
    vec![
        "**/*-sources.jar".to_string(),
        "**/*-src.jar".to_string(),
        "**/*-javadoc.jar".to_string(),
    ]
}

fn default_import_exclusions() -> Vec<String> {
    vec![
        "**/target/**".to_string(),
        "**/build/**".to_string(),
        "**/.gradle/**".to_string(),
        "**/node_modules/**".to_string(),
    ]
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BuildPathConfig {
    #[serde(default)]
    pub source_paths: Vec<String>,
    #[serde(default)]
    pub test_source_paths: Vec<String>,
    #[serde(default)]
    pub resource_paths: Vec<String>,
    #[serde(default)]
    pub output_path: Option<String>,
    #[serde(default = "default_true")]
    pub auto_scan_lib_dirs: bool,
    #[serde(default)]
    pub libraries: Vec<LibraryEntry>,
    #[serde(default = "default_lib_excludes")]
    pub exclude_patterns: Vec<String>,
}

impl Default for BuildPathConfig {
    fn default() -> Self {
        Self {
            source_paths: Vec::new(),
            test_source_paths: Vec::new(),
            resource_paths: Vec::new(),
            output_path: None,
            auto_scan_lib_dirs: true,
            libraries: Vec::new(),
            exclude_patterns: default_lib_excludes(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CompilerConfig {
    #[serde(default)]
    pub release: Option<u16>,
    #[serde(default = "default_true")]
    pub parameters: bool,
    #[serde(default = "default_true")]
    pub debug_info: bool,
    #[serde(default)]
    pub enable_preview: bool,
    #[serde(default)]
    pub deprecation_warnings: bool,
    #[serde(default)]
    pub unchecked_warnings: bool,
    #[serde(default)]
    pub extra_javac_args: Vec<String>,
    #[serde(default = "default_true")]
    pub annotation_processing_enabled: bool,
    #[serde(default)]
    pub processor_jars: Vec<String>,
    #[serde(default = "default_null_analysis")]
    pub null_analysis_mode: String,
}

impl Default for CompilerConfig {
    fn default() -> Self {
        Self {
            release: None,
            parameters: true,
            debug_info: true,
            enable_preview: false,
            deprecation_warnings: false,
            unchecked_warnings: false,
            extra_javac_args: Vec::new(),
            annotation_processing_enabled: true,
            processor_jars: Vec::new(),
            null_analysis_mode: default_null_analysis(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MavenConfig {
    #[serde(default = "default_true")]
    pub use_wrapper: bool,
    #[serde(default)]
    pub executable_path: Option<PathBuf>,
    #[serde(default)]
    pub user_settings_path: Option<PathBuf>,
    #[serde(default)]
    pub global_settings_path: Option<PathBuf>,
    #[serde(default)]
    pub local_repository: Option<PathBuf>,
    #[serde(default)]
    pub offline: bool,
    #[serde(default)]
    pub skip_tests: bool,
    #[serde(default)]
    pub download_sources: bool,
    #[serde(default)]
    pub download_javadoc: bool,
    #[serde(default)]
    pub active_profiles: Vec<String>,
    #[serde(default)]
    pub vm_options: String,
    #[serde(default)]
    pub extra_args: Vec<String>,
}

impl Default for MavenConfig {
    fn default() -> Self {
        Self {
            use_wrapper: true,
            executable_path: None,
            user_settings_path: None,
            global_settings_path: None,
            local_repository: None,
            offline: false,
            skip_tests: false,
            download_sources: false,
            download_javadoc: false,
            active_profiles: Vec::new(),
            vm_options: String::new(),
            extra_args: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GradleConfig {
    #[serde(default = "default_true")]
    pub use_wrapper: bool,
    #[serde(default)]
    pub gradle_home: Option<PathBuf>,
    #[serde(default)]
    pub gradle_user_home: Option<PathBuf>,
    #[serde(default)]
    pub jvm_arguments: String,
    #[serde(default)]
    pub offline: bool,
    #[serde(default = "default_true")]
    pub auto_import: bool,
    #[serde(default)]
    pub download_sources: bool,
    #[serde(default)]
    pub stop_daemon_on_close: bool,
    #[serde(default)]
    pub extra_args: Vec<String>,
}

impl Default for GradleConfig {
    fn default() -> Self {
        Self {
            use_wrapper: true,
            gradle_home: None,
            gradle_user_home: None,
            jvm_arguments: String::new(),
            offline: false,
            auto_import: true,
            download_sources: false,
            stop_daemon_on_close: false,
            extra_args: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ResolvedClasspath {
    pub compile_jars: Vec<PathBuf>,
    pub runtime_jars: Vec<PathBuf>,
    pub sources_map: std::collections::HashMap<PathBuf, PathBuf>,
    pub missing_paths: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProjectConfig {
    #[serde(default)]
    pub jdk_path: Option<PathBuf>,
    #[serde(default = "default_memory_profile")]
    pub memory_profile: MemoryProfile,
    #[serde(default)]
    pub jdtls_home: Option<PathBuf>,
    #[serde(default)]
    pub lombok_jar: Option<PathBuf>,
    #[serde(default)]
    pub java_debug_jar: Option<PathBuf>,
    #[serde(default)]
    pub language_level: Option<u16>,
    #[serde(default = "default_encoding")]
    pub source_encoding: String,
    #[serde(default)]
    pub build_system_override: Option<BuildSystem>,
    #[serde(default)]
    pub build_path: BuildPathConfig,
    #[serde(default)]
    pub compiler: CompilerConfig,
    #[serde(default)]
    pub maven: MavenConfig,
    #[serde(default)]
    pub gradle: GradleConfig,
    #[serde(default)]
    pub gradle_presets: Vec<GradleRunPreset>,
    #[serde(default = "default_import_exclusions")]
    pub import_exclusions: Vec<String>,
    #[serde(default)]
    pub thumbnail: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GradleRunPreset {
    pub id: String,
    pub name: String,
    pub task: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub debug: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GradleTaskNode {
    pub name: String,
    pub path: String,
    pub group: String,
    pub description: String,
    pub project: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GradleDependencyNode {
    pub name: String,
    #[serde(default)]
    pub group: String,
    #[serde(default)]
    pub version: String,
    pub path: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GradleConfigDeps {
    pub name: String,
    #[serde(default)]
    pub dependencies: Vec<GradleDependencyNode>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GradleProjectModel {
    pub root_name: String,
    pub subprojects: Vec<String>,
    pub tasks: Vec<GradleTaskNode>,
    #[serde(default)]
    pub dependencies: Vec<GradleConfigDeps>,
    pub fingerprint: String,
    pub cached_at: u64,
    pub source: String,
    #[serde(default)]
    pub warning: Option<String>,
}

fn default_memory_profile() -> MemoryProfile {
    MemoryProfile::Balanced
}

impl Default for ProjectConfig {
    fn default() -> Self {
        Self {
            jdk_path: None,
            memory_profile: MemoryProfile::Balanced,
            jdtls_home: None,
            lombok_jar: None,
            java_debug_jar: None,
            language_level: None,
            source_encoding: default_encoding(),
            build_system_override: None,
            build_path: BuildPathConfig::default(),
            compiler: CompilerConfig::default(),
            maven: MavenConfig::default(),
            gradle: GradleConfig::default(),
            gradle_presets: Vec::new(),
            import_exclusions: default_import_exclusions(),
            thumbnail: None,
        }
    }
}

impl ProjectConfig {
    /// Returns true if changing from `self` to `next` requires restarting the JDT.LS JVM process.
    pub fn requires_lsp_restart(&self, next: &Self) -> bool {
        self.jdk_path != next.jdk_path
            || self.memory_profile != next.memory_profile
            || self.jdtls_home != next.jdtls_home
            || self.lombok_jar != next.lombok_jar
            || self.java_debug_jar != next.java_debug_jar
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Position {
    pub line: u32,
    pub character: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Range {
    pub start: Position,
    pub end: Position,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DiagnosticSeverity {
    Error,
    Warning,
    Information,
    Hint,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Diagnostic {
    pub range: Range,
    pub severity: DiagnosticSeverity,
    pub message: String,
    pub source: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Location {
    pub path: PathBuf,
    pub range: Range,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CompletionItem {
    pub label: String,
    pub detail: Option<String>,
    pub kind: Option<u32>,
    pub insert_text: Option<String>,
    #[serde(default)]
    pub filter_text: Option<String>,
    #[serde(default)]
    pub sort_text: Option<String>,
    pub documentation: Option<String>,
    #[serde(default)]
    pub text_edit: Option<TextEdit>,
    #[serde(default)]
    pub additional_text_edits: Vec<TextEdit>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct InlayHintItem {
    pub position: Position,
    pub label: String,
    pub kind: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HoverInfo {
    pub contents: String,
    pub range: Option<Range>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TypeHierarchyDirection {
    Supertypes,
    Subtypes,
    Both,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TypeHierarchyItem {
    pub name: String,
    pub detail: Option<String>,
    pub kind: u32,
    pub uri: String,
    pub range: Range,
    pub selection_range: Range,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TypeHierarchyResult {
    pub root: Option<TypeHierarchyItem>,
    pub supertypes: Vec<TypeHierarchyItem>,
    pub subtypes: Vec<TypeHierarchyItem>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkspaceSymbol {
    pub name: String,
    pub kind: u32,
    pub container_name: Option<String>,
    pub location: Location,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TextEdit {
    pub range: Range,
    pub new_text: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkspaceEdit {
    pub changes: Vec<(PathBuf, Vec<TextEdit>)>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CodeActionItem {
    pub title: String,
    pub kind: Option<String>,
    pub edit: Option<WorkspaceEdit>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct JarEntryInfo {
    pub internal_path: String,
    pub package_name: String,
    pub class_name: String,
    pub is_inner: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BuildTaskSpec {
    pub id: String,
    pub label: String,
    pub build_system: BuildSystem,
    pub task: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BuildDiagnostic {
    pub path: Option<PathBuf>,
    pub line: Option<u32>,
    pub column: Option<u32>,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TestFailure {
    pub class_name: String,
    pub test_name: String,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BuildTaskResult {
    pub build_system: BuildSystem,
    pub task: String,
    pub success: bool,
    pub exit_code: i32,
    pub errors: Vec<BuildDiagnostic>,
    pub test_failures: Vec<TestFailure>,
    pub summary: String,
}
