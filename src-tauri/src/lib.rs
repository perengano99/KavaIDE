mod themes;

use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use kava_dap::{
    delete_run_config as remove_run_config, load_run_configs, upsert_run_config, BreakpointSpec,
    DebugManager, DebugSessionState, DebugThread, EvaluateResult, HcrResult, ProcessRunner,
    RunConfiguration, RunKind, Scope, StackFrame, Variable, VerifiedBreakpoint,
};
use kava_editor::{
    AgentEditMode, AuthorLineMark, DocumentId, DocumentStore, EditAuthor, EditHistoryItem,
    PendingAgentEdit,
};
use kava_git::{
    git_commit as exec_git_commit, git_diff as exec_git_diff, git_push as exec_git_push,
    git_stage as exec_git_stage, git_status as exec_git_status, git_unstage as exec_git_unstage,
    GitDiffResult, GitStatus,
};
use kava_java_lsp::build::{
    detect_build_system as detect_ws_build_system, detect_build_system_with_config, list_quick_tasks,
    run_gradle_task, run_maven_task, run_plain_javac, stop_gradle_daemon,
};
use kava_java_lsp::jar::{
    list_jar_entries as read_jar_entries, read_or_decompile_jar_class_with_sources,
    resolve_project_classpath,
};
use kava_java_lsp::jdk::{
    discover_java_debug_jar, discover_jdks, discover_lombok_jar, java_debug_install_hint,
    load_project_config, save_project_config,
};
use kava_java_lsp::uri::path_to_file_uri;
use kava_java_lsp::{
    BuildSystem, BuildTaskResult, BuildTaskSpec, CodeActionItem, CompletionItem, Diagnostic,
    HoverInfo, JarEntryInfo, JavaLspBackend, JdkInstallation, JdtLsBackend, Location,
    LspStatusSnapshot, MemoryProfile, Position, ProjectConfig, Range, TextEdit,
    TypeHierarchyDirection, TypeHierarchyResult, WorkspaceEdit, WorkspaceSymbol,
};
use kava_mcp::server::{start_http_server, McpServerHandle};
use kava_mcp::{CreateProjectRequest, DocChangedCallback, McpDispatcher, McpServerConfig, WorkspaceHost};
use kava_memguard::{MemoryGuard, MemoryPolicy, MemorySnapshot, WatchdogAction};
use kava_syntax::{
    extract_java_outline, format_json, highlight_viewport, AstSymbol, HighlightSpan,
    SupportedLanguage,
};
use kava_terminal::{
    parse_stacktrace_links, resolve_stacktrace_path, TerminalLimits, TerminalManager,
    TerminalTabInfo, WindowsShell,
};
use parking_lot::{Mutex, RwLock};
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State};

#[derive(Debug, Clone, Serialize)]
pub struct DirEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct OpenFileResult {
    pub doc_id: DocumentId,
    pub path: String,
    pub version: u64,
    pub total_lines: usize,
    pub language: Option<SupportedLanguage>,
    pub dirty: bool,
    pub read_only: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct ViewportLine {
    pub text: String,
    pub spans: Vec<HighlightSpan>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ViewportResponse {
    pub doc_id: DocumentId,
    pub version: u64,
    pub total_lines: usize,
    pub start_line: usize,
    pub lines: Vec<ViewportLine>,
    pub language: Option<SupportedLanguage>,
    pub dirty: bool,
    pub read_only: bool,
    pub can_undo: bool,
    pub can_redo: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct UndoRedoResult {
    pub author: EditAuthor,
    pub version: u64,
    pub caret_char: usize,
    pub caret_line: usize,
    pub caret_col: usize,
    pub can_undo: bool,
    pub can_redo: bool,
    pub dirty: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct McpStatusDto {
    pub enabled: bool,
    pub edit_mode: AgentEditMode,
    pub addr: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct ApproveResult {
    pub doc_id: DocumentId,
    pub version: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct ResolvedStacktrace {
    pub path: String,
    pub line: u32,
}

#[derive(Debug, Clone, Serialize)]
struct DocChangedEvent {
    doc_id: DocumentId,
    version: u64,
}

#[derive(Debug, Clone, Serialize)]
struct TerminalOutputEvent {
    tab_id: u64,
    chunk: String,
}

#[derive(Debug, Clone, Serialize)]
struct BuildTaskOutputEvent {
    stream: String,
    text: String,
}

#[derive(Debug, Clone, Serialize)]
struct BuildTaskExitEvent {
    exit_code: Option<i32>,
    task: String,
}

pub struct AppState {
    pub workspace_root: Arc<RwLock<PathBuf>>,
    pub workspace_open: Arc<RwLock<bool>>,
    pub store: Arc<RwLock<DocumentStore>>,
    pub active_doc_id: RwLock<Option<DocumentId>>,
    pub lsp: Arc<RwLock<dyn JavaLspBackend>>,
    pub memguard: Arc<Mutex<MemoryGuard>>,
    pub mcp_config: Arc<RwLock<McpServerConfig>>,
    pub mcp_dispatcher: Mutex<Option<McpDispatcher>>,
    pub mcp_handle: Mutex<Option<McpServerHandle>>,
    pub mcp_addr: RwLock<Option<SocketAddr>>,
    pub terminal: Mutex<TerminalManager>,
    pub runner: Arc<Mutex<ProcessRunner>>,
    pub debug: Arc<Mutex<DebugManager>>,
    pub build_task_pid: Arc<Mutex<Option<u32>>>,
}

impl Default for AppState {
    fn default() -> Self {
        let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
        Self {
            workspace_root: Arc::new(RwLock::new(cwd)),
            workspace_open: Arc::new(RwLock::new(false)),
            store: Arc::new(RwLock::new(DocumentStore::new())),
            active_doc_id: RwLock::new(None),
            lsp: Arc::new(RwLock::new(JdtLsBackend::new())),
            memguard: Arc::new(Mutex::new(MemoryGuard::default())),
            mcp_config: Arc::new(RwLock::new(McpServerConfig::default())),
            mcp_dispatcher: Mutex::new(None),
            mcp_handle: Mutex::new(None),
            mcp_addr: RwLock::new(None),
            terminal: Mutex::new(TerminalManager::new(TerminalLimits::default())),
            runner: Arc::new(Mutex::new(ProcessRunner::new())),
            debug: Arc::new(Mutex::new(DebugManager::new())),
            build_task_pid: Arc::new(Mutex::new(None)),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct BuildOverview {
    pub build_system: BuildSystem,
    pub tasks: Vec<BuildTaskSpec>,
}

#[derive(Debug, Clone, Serialize)]
struct MemguardAlertEvent {
    message: String,
}

#[derive(Debug, Clone, Serialize)]
struct FocusConsoleEvent {
    tab: String,
    label: String,
}

fn merge_json_patch(base: &mut serde_json::Value, patch: serde_json::Value) {
    match (base, patch) {
        (serde_json::Value::Object(base_map), serde_json::Value::Object(patch_map)) => {
            for (k, v) in patch_map {
                match base_map.get_mut(&k) {
                    Some(existing) if existing.is_object() && v.is_object() => {
                        merge_json_patch(existing, v);
                    }
                    _ => {
                        base_map.insert(k, v);
                    }
                }
            }
        }
        (base_slot, patch_val) => *base_slot = patch_val,
    }
}

fn lsp_language_id(lang: Option<SupportedLanguage>) -> &'static str {
    match lang {
        Some(SupportedLanguage::Java) => "java",
        Some(SupportedLanguage::Json) => "json",
        Some(SupportedLanguage::Xml) => "xml",
        Some(SupportedLanguage::Yaml) => "yaml",
        Some(SupportedLanguage::Toml) => "toml",
        Some(SupportedLanguage::Properties) => "properties",
        Some(SupportedLanguage::Groovy) => "groovy",
        Some(SupportedLanguage::Kotlin) => "kotlin",
        Some(SupportedLanguage::Markdown) => "markdown",
        None => "plaintext",
    }
}

fn sync_lsp_did_change(state: &AppState, doc_id: DocumentId) {
    let snapshot = {
        let store = state.store.read();
        store.get(doc_id).and_then(|doc| {
            doc.path()
                .map(|p| (p.clone(), doc.version(), doc.rope().to_string()))
        })
    };
    if let Some((path, version, text)) = snapshot {
        let lsp = state.lsp.read();
        if lsp.is_running() {
            let _ = lsp.did_change(&path, version, &text);
            state.memguard.lock().touch_lsp();
        }
    }
}

fn sync_open_docs_to_lsp(state: &AppState) {
    let snapshots: Vec<(PathBuf, &'static str, u64, String)> = {
        let store = state.store.read();
        store
            .list_documents()
            .into_iter()
            .filter_map(|summary| {
                let doc = store.get(summary.id)?;
                let path = doc.path()?.clone();
                let lang = SupportedLanguage::from_path(&path);
                if lang != Some(SupportedLanguage::Java) {
                    return None;
                }
                Some((path, lsp_language_id(lang), doc.version(), doc.rope().to_string()))
            })
            .collect()
    };
    let lsp = state.lsp.read();
    for (path, lang_id, ver, text) in snapshots {
        let _ = lsp.did_open(&path, lang_id, ver, &text);
    }
}

fn read_filtered_dir(dir: &Path) -> Result<Vec<DirEntry>, String> {
    let entries = std::fs::read_dir(dir).map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if matches!(
            name.as_str(),
            "target" | "build" | ".gradle" | ".git" | "node_modules"
        ) {
            continue;
        }
        let path = entry.path();
        let is_dir = path.is_dir();
        out.push(DirEntry {
            name,
            path: path.to_string_lossy().into_owned(),
            is_dir,
        });
    }
    out.sort_by(|a, b| b.is_dir.cmp(&a.is_dir).then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase())));
    Ok(out)
}

fn mcp_status_snapshot(state: &AppState) -> McpStatusDto {
    let cfg = *state.mcp_config.read();
    let addr = state
        .mcp_addr
        .read()
        .map(|a| a.to_string())
        .unwrap_or_else(|| "127.0.0.1:41900".to_string());
    McpStatusDto {
        enabled: cfg.enabled,
        edit_mode: cfg.edit_mode,
        addr,
    }
}

#[derive(Debug, Clone, Serialize, serde::Deserialize)]
pub struct RecentProject {
    pub name: String,
    pub path: String,
    pub last_opened_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thumbnail_data_url: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct OpenWorkspaceResult {
    pub root: String,
    pub name: String,
    pub entries: Vec<DirEntry>,
    pub thumbnail_data_url: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ThumbnailUpdateResult {
    pub path: Option<String>,
    pub data_url: Option<String>,
}

const THUMBNAIL_MAX_BYTES: u64 = 2 * 1024 * 1024;
const THUMBNAIL_EXTS: &[&str] = &["png", "svg", "webp", "jpg", "jpeg", "ico"];

fn encode_base64(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity((input.len() + 2) / 3 * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3F) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3F) as usize] as char);
        out.push(if chunk.len() > 1 {
            TABLE[((triple >> 6) & 0x3F) as usize] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            TABLE[(triple & 0x3F) as usize] as char
        } else {
            '='
        });
    }
    out
}

fn thumbnail_mime(path: &Path) -> Option<&'static str> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    match ext.as_str() {
        "png" => Some("image/png"),
        "svg" => Some("image/svg+xml"),
        "webp" => Some("image/webp"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "ico" => Some("image/x-icon"),
        _ => None,
    }
}

fn is_valid_thumbnail_file(path: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    meta.is_file() && meta.len() > 0 && meta.len() <= THUMBNAIL_MAX_BYTES && thumbnail_mime(path).is_some()
}

fn detect_project_thumbnail(root: &Path) -> Option<String> {
    let project_stem = root
        .file_name()
        .map(|n| n.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default();
    let priority_stems: &[&str] = &["icon", "logo", "pack", "thumbnail", "avatar", "favicon"];

    if let Ok(entries) = std::fs::read_dir(root) {
        let mut root_files: Vec<(usize, PathBuf)> = Vec::new();
        for entry in entries.flatten() {
            let p = entry.path();
            if !is_valid_thumbnail_file(&p) {
                continue;
            }
            let stem = p
                .file_stem()
                .map(|s| s.to_string_lossy().to_ascii_lowercase())
                .unwrap_or_default();
            if let Some(pos) = priority_stems.iter().position(|s| *s == stem) {
                root_files.push((pos, p));
            } else if !project_stem.is_empty() && stem == project_stem {
                root_files.push((priority_stems.len(), p));
            }
        }
        root_files.sort_by_key(|(rank, _)| *rank);
        if let Some((_, best)) = root_files.into_iter().next() {
            if let Some(name) = best.file_name() {
                return Some(name.to_string_lossy().into_owned());
            }
        }
    }

    let fallback_rel = [
        "src/main/resources/pack.png",
        "src/main/resources/icon.png",
        "src/main/resources/logo.png",
        "assets/icon.png",
        "assets/icon.svg",
        "docs/logo.png",
        "docs/logo.svg",
    ];
    for rel in fallback_rel {
        let candidate = root.join(rel);
        if is_valid_thumbnail_file(&candidate) {
            return Some(rel.to_string());
        }
    }
    None
}

fn resolve_thumbnail_data_url(root: &Path, configured: Option<&str>) -> Option<String> {
    let raw = configured?.trim();
    if raw.is_empty() {
        return None;
    }
    let p = Path::new(raw);
    let resolved = if p.is_absolute() {
        p.to_path_buf()
    } else {
        root.join(p)
    };
    if !is_valid_thumbnail_file(&resolved) {
        return None;
    }
    let mime = thumbnail_mime(&resolved)?;
    let bytes = std::fs::read(&resolved).ok()?;
    Some(format!("data:{mime};base64,{}", encode_base64(&bytes)))
}

fn ensure_and_resolve_thumbnail(root: &Path) -> Option<String> {
    let kava_cfg_path = root.join(".kava").join("project.json");
    let mut cfg = load_project_config(root);
    if !kava_cfg_path.exists() {
        if let Some(detected) = detect_project_thumbnail(root) {
            cfg.thumbnail = Some(detected);
            let _ = save_project_config(root, &cfg);
        }
    }
    resolve_thumbnail_data_url(root, cfg.thumbnail.as_deref())
}

fn hydrate_recent_projects(mut items: Vec<RecentProject>) -> Vec<RecentProject> {
    for item in &mut items {
        let root = PathBuf::from(&item.path);
        if !root.is_dir() {
            continue;
        }
        let cfg_path = root.join(".kava").join("project.json");
        let thumb_rel = if cfg_path.exists() {
            load_project_config(&root).thumbnail
        } else {
            detect_project_thumbnail(&root)
        };
        item.thumbnail_data_url = resolve_thumbnail_data_url(&root, thumb_rel.as_deref());
    }
    items
}

fn clean_windows_path(path: &Path) -> String {
    let raw = path.to_string_lossy().into_owned();
    raw.strip_prefix(r"\\?\").unwrap_or(&raw).to_string()
}

fn recent_projects_file() -> Option<PathBuf> {
    let base = std::env::var_os("APPDATA")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)?;
    Some(base.join("KavaIDE").join("recent_projects.json"))
}

fn load_recent_projects() -> Vec<RecentProject> {
    let Some(file) = recent_projects_file() else {
        return Vec::new();
    };
    let Ok(raw) = std::fs::read_to_string(file) else {
        return Vec::new();
    };
    serde_json::from_str::<Vec<RecentProject>>(&raw).unwrap_or_default()
}

fn save_recent_projects(items: &[RecentProject]) -> Result<(), String> {
    let Some(file) = recent_projects_file() else {
        return Ok(());
    };
    if let Some(parent) = file.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let json = serde_json::to_string_pretty(items).map_err(|e| e.to_string())?;
    std::fs::write(file, json).map_err(|e| e.to_string())
}

fn record_recent_project(root: &Path) {
    let cleaned = clean_windows_path(root);
    let key = cleaned.to_lowercase();
    let name = root
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .filter(|n| !n.is_empty())
        .unwrap_or_else(|| cleaned.clone());
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);

    let mut list = load_recent_projects();
    list.retain(|p| p.path.to_lowercase() != key);
    list.insert(
        0,
        RecentProject {
            name,
            path: cleaned,
            last_opened_ms: now_ms,
            thumbnail_data_url: None,
        },
    );
    let _ = save_recent_projects(&list);
}

fn copy_dir_recursive(src: &Path, dst: &Path) -> Result<(), String> {
    std::fs::create_dir_all(dst).map_err(|e| e.to_string())?;
    for entry in std::fs::read_dir(src).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let file_name = entry.file_name();
        if file_name == ".kava" {
            continue;
        }
        let src_path = entry.path();
        let dst_path = dst.join(&file_name);
        if src_path.is_dir() {
            copy_dir_recursive(&src_path, &dst_path)?;
        } else {
            std::fs::copy(&src_path, &dst_path).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

fn rename_project_dir(old: &Path, new_name: &str) -> Result<PathBuf, String> {
    let trimmed = new_name.trim();
    if trimmed.is_empty() || trimmed.contains('/') || trimmed.contains('\\') {
        return Err("Nombre de proyecto inválido.".to_string());
    }
    let parent = old.parent().ok_or("No se pudo resolver la carpeta padre.")?;
    let next = parent.join(trimmed);
    if old.exists() {
        if next.exists() && old.to_string_lossy().to_lowercase() != next.to_string_lossy().to_lowercase() {
            return Err("Ya existe una carpeta con ese nombre.".to_string());
        }
        std::fs::rename(old, &next).map_err(|e| e.to_string())?;
    }
    Ok(next)
}

fn clone_project_dir(src: &Path, new_name: &str) -> Result<PathBuf, String> {
    let trimmed = new_name.trim();
    if trimmed.is_empty() || trimmed.contains('/') || trimmed.contains('\\') {
        return Err("Nombre de proyecto inválido.".to_string());
    }
    if !src.is_dir() {
        return Err("La carpeta origen no existe en disco.".to_string());
    }
    let parent = src.parent().ok_or("No se pudo resolver la carpeta padre.")?;
    let dst = parent.join(trimmed);
    if dst.exists() {
        return Err("Ya existe una carpeta con ese nombre.".to_string());
    }
    copy_dir_recursive(src, &dst)?;
    Ok(dst)
}

fn delete_project_dir(target: &Path) -> Result<(), String> {
    if target.exists() {
        std::fs::remove_dir_all(target).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
fn rename_project(old_path: String, new_name: String) -> Result<Vec<RecentProject>, String> {
    let trimmed = new_name.trim();
    let old = PathBuf::from(&old_path);
    let next = rename_project_dir(&old, trimmed)?;
    let next_clean = clean_windows_path(&next);
    let old_key = old_path.to_lowercase();
    let mut list = load_recent_projects();
    for item in &mut list {
        if item.path.to_lowercase() == old_key {
            item.name = trimmed.to_string();
            item.path = next_clean.clone();
        }
    }
    save_recent_projects(&list)?;
    Ok(list)
}

#[tauri::command]
fn clone_project(source_path: String, new_name: String) -> Result<Vec<RecentProject>, String> {
    let dst = clone_project_dir(Path::new(&source_path), &new_name)?;
    record_recent_project(&dst);
    Ok(load_recent_projects())
}

#[tauri::command]
fn delete_project_from_disk(path: String) -> Result<Vec<RecentProject>, String> {
    delete_project_dir(Path::new(&path))?;
    let key = path.to_lowercase();
    let mut list = load_recent_projects();
    list.retain(|p| p.path.to_lowercase() != key);
    save_recent_projects(&list)?;
    Ok(list)
}

#[tauri::command]
fn reveal_in_explorer(path: String) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("explorer.exe")
            .arg(&path)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
fn list_recent_projects() -> Vec<RecentProject> {
    hydrate_recent_projects(load_recent_projects())
}

#[tauri::command]
fn remove_recent_project(path: String) -> Result<Vec<RecentProject>, String> {
    let key = path.to_lowercase();
    let mut list = load_recent_projects();
    list.retain(|p| p.path.to_lowercase() != key);
    save_recent_projects(&list)?;
    Ok(hydrate_recent_projects(list))
}

#[tauri::command]
async fn pick_folder_dialog() -> Result<Option<String>, String> {
    tokio::task::spawn_blocking(|| {
        rfd::FileDialog::new()
            .set_title("Select Project Folder")
            .pick_folder()
            .map(|p| clean_windows_path(&p))
    })
    .await
    .map_err(|e| e.to_string())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Deserialize)]
pub enum ProjectTemplateKind {
    Plain,
    Maven,
    Gradle,
    Empty,
}

#[derive(Debug, Clone, serde::Deserialize)]
pub struct CreateProjectOptions {
    pub parent_dir: String,
    pub name: String,
    pub kind: ProjectTemplateKind,
    #[serde(default)]
    pub create_git: bool,
    #[serde(default = "default_true")]
    pub add_sample_code: bool,
    pub jdk_path: Option<String>,
    pub java_version: Option<u32>,
    pub group_id: Option<String>,
    pub artifact_id: Option<String>,
    pub version: Option<String>,
    pub package_name: Option<String>,
    pub gradle_dsl: Option<String>,
    pub memory_profile: Option<MemoryProfile>,
}

fn default_true() -> bool {
    true
}

pub fn scaffold_project(options: &CreateProjectOptions) -> Result<PathBuf, String> {
    let trimmed_name = options.name.trim();
    if trimmed_name.is_empty()
        || trimmed_name.contains(['/', '\\', ':', '*', '?', '"', '<', '>', '|'])
    {
        return Err("invalid project name".to_string());
    }
    let parent = PathBuf::from(options.parent_dir.trim());
    if !parent.is_dir() {
        return Err(format!("parent directory does not exist: {}", parent.display()));
    }
    let project_dir = parent.join(trimmed_name);
    if project_dir.exists() {
        return Err(format!("target directory already exists: {}", project_dir.display()));
    }
    std::fs::create_dir_all(&project_dir).map_err(|e| e.to_string())?;

    let group = options
        .group_id
        .as_deref()
        .map(str::trim)
        .filter(|g| !g.is_empty())
        .unwrap_or("com.example");
    let custom_pkg = options
        .package_name
        .as_deref()
        .map(str::trim)
        .filter(|p| !p.is_empty());
    let effective_pkg = custom_pkg.unwrap_or(group);
    let pkg_rel = effective_pkg.replace('.', "/");
    let default_artifact = trimmed_name
        .to_lowercase()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' { c } else { '-' })
        .collect::<String>();
    let artifact = options
        .artifact_id
        .as_deref()
        .map(str::trim)
        .filter(|a| !a.is_empty())
        .unwrap_or(&default_artifact);
    let version = options
        .version
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .unwrap_or("1.0-SNAPSHOT");
    let java_ver = options.java_version.unwrap_or(21);
    let kotlin_dsl = options
        .gradle_dsl
        .as_deref()
        .is_some_and(|d| d.eq_ignore_ascii_case("kotlin"));

    match options.kind {
        ProjectTemplateKind::Empty => {
            std::fs::write(project_dir.join(".gitignore"), ".kava/\n")
                .map_err(|e| e.to_string())?;
        }
        ProjectTemplateKind::Plain => {
            let src_dir = match custom_pkg {
                Some(_) => project_dir.join("src").join(&pkg_rel),
                None => project_dir.join("src"),
            };
            std::fs::create_dir_all(&src_dir).map_err(|e| e.to_string())?;
            if options.add_sample_code {
                let pkg_header = match custom_pkg {
                    Some(pkg) => format!("package {pkg};\n\n"),
                    None => String::new(),
                };
                let main_java = format!(
                    "{pkg_header}public class Main {{\n    public static void main(String[] args) {{\n        System.out.println(\"Hello from {trimmed_name}!\");\n    }}\n}}\n"
                );
                std::fs::write(src_dir.join("Main.java"), main_java)
                    .map_err(|e| e.to_string())?;
            }
            std::fs::write(project_dir.join(".gitignore"), "out/\n*.class\n.kava/\n")
                .map_err(|e| e.to_string())?;
        }
        ProjectTemplateKind::Maven => {
            let src_dir = project_dir.join("src/main/java").join(&pkg_rel);
            std::fs::create_dir_all(&src_dir).map_err(|e| e.to_string())?;
            let pom = format!(
                "<project xmlns=\"http://maven.apache.org/POM/4.0.0\"\n         xmlns:xsi=\"http://www.w3.org/2001/XMLSchema-instance\"\n         xsi:schemaLocation=\"http://maven.apache.org/POM/4.0.0 http://maven.apache.org/xsd/maven-4.0.0.xsd\">\n    <modelVersion>4.0.0</modelVersion>\n    <groupId>{group}</groupId>\n    <artifactId>{artifact}</artifactId>\n    <version>{version}</version>\n    <properties>\n        <maven.compiler.source>{java_ver}</maven.compiler.source>\n        <maven.compiler.target>{java_ver}</maven.compiler.target>\n        <project.build.sourceEncoding>UTF-8</project.build.sourceEncoding>\n    </properties>\n</project>\n"
            );
            std::fs::write(project_dir.join("pom.xml"), pom).map_err(|e| e.to_string())?;
            if options.add_sample_code {
                let main_java = format!(
                    "package {effective_pkg};\n\npublic class Main {{\n    public static void main(String[] args) {{\n        System.out.println(\"Hello from {trimmed_name}!\");\n    }}\n}}\n"
                );
                std::fs::write(src_dir.join("Main.java"), main_java)
                    .map_err(|e| e.to_string())?;
            }
            std::fs::write(project_dir.join(".gitignore"), "target/\n.kava/\n")
                .map_err(|e| e.to_string())?;
        }
        ProjectTemplateKind::Gradle => {
            let src_dir = project_dir.join("src/main/java").join(&pkg_rel);
            std::fs::create_dir_all(&src_dir).map_err(|e| e.to_string())?;
            if kotlin_dsl {
                let settings = format!("rootProject.name = \"{artifact}\"\n");
                let build_kts = format!(
                    "plugins {{\n    application\n}}\n\ngroup = \"{group}\"\nversion = \"{version}\"\n\nrepositories {{\n    mavenCentral()\n}}\n\njava {{\n    toolchain {{\n        languageVersion.set(JavaLanguageVersion.of({java_ver}))\n    }}\n}}\n\napplication {{\n    mainClass.set(\"{effective_pkg}.Main\")\n}}\n"
                );
                std::fs::write(project_dir.join("settings.gradle.kts"), settings)
                    .map_err(|e| e.to_string())?;
                std::fs::write(project_dir.join("build.gradle.kts"), build_kts)
                    .map_err(|e| e.to_string())?;
            } else {
                let settings = format!("rootProject.name = '{artifact}'\n");
                let build_gradle = format!(
                    "plugins {{\n    id 'application'\n}}\n\ngroup = '{group}'\nversion = '{version}'\n\nrepositories {{\n    mavenCentral()\n}}\n\njava {{\n    toolchain {{\n        languageVersion = JavaLanguageVersion.of({java_ver})\n    }}\n}}\n\napplication {{\n    mainClass = '{effective_pkg}.Main'\n}}\n"
                );
                std::fs::write(project_dir.join("settings.gradle"), settings)
                    .map_err(|e| e.to_string())?;
                std::fs::write(project_dir.join("build.gradle"), build_gradle)
                    .map_err(|e| e.to_string())?;
            }
            if options.add_sample_code {
                let main_java = format!(
                    "package {effective_pkg};\n\npublic class Main {{\n    public static void main(String[] args) {{\n        System.out.println(\"Hello from {trimmed_name}!\");\n    }}\n}}\n"
                );
                std::fs::write(src_dir.join("Main.java"), main_java)
                    .map_err(|e| e.to_string())?;
            }
            std::fs::write(project_dir.join(".gitignore"), ".gradle/\nbuild/\n.kava/\n")
                .map_err(|e| e.to_string())?;
        }
    }

    let chosen_jdk = options
        .jdk_path
        .as_deref()
        .map(str::trim)
        .filter(|p| !p.is_empty())
        .map(PathBuf::from);
    if chosen_jdk.is_some() || options.memory_profile.is_some() {
        let cfg = ProjectConfig {
            jdk_path: chosen_jdk.clone(),
            memory_profile: options.memory_profile.unwrap_or(MemoryProfile::Balanced),
            ..Default::default()
        };
        let _ = save_project_config(&project_dir, &cfg);
    }

    if options.create_git {
        let mut git_cmd = std::process::Command::new("git");
        git_cmd.arg("init").current_dir(&project_dir);
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            git_cmd.creation_flags(0x08000000);
        }
        let _ = git_cmd.output();
    }

    if options.add_sample_code && options.kind != ProjectTemplateKind::Empty {
        let default_main = match options.kind {
            ProjectTemplateKind::Plain => match custom_pkg {
                Some(pkg) => format!("{pkg}.Main"),
                None => "Main".to_string(),
            },
            ProjectTemplateKind::Maven | ProjectTemplateKind::Gradle => {
                format!("{effective_pkg}.Main")
            }
            ProjectTemplateKind::Empty => unreachable!(),
        };
        let _ = upsert_run_config(
            &project_dir,
            RunConfiguration {
                id: "default-main".to_string(),
                name: "Main".to_string(),
                kind: RunKind::MainClass {
                    main_class: default_main,
                    project_name: None,
                    classpath: Vec::new(),
                },
                vm_options: Vec::new(),
                program_args: Vec::new(),
                env: Default::default(),
                working_dir: None,
                jdk_path: chosen_jdk,
            },
        );
    }

    Ok(project_dir)
}

#[tauri::command]
fn create_project(
    state: State<'_, AppState>,
    options: CreateProjectOptions,
) -> Result<OpenWorkspaceResult, String> {
    let project_dir = scaffold_project(&options)?;
    open_workspace(state, project_dir.to_string_lossy().into_owned())
}

struct TauriWorkspaceHost {
    app: AppHandle,
    workspace_root: Arc<RwLock<PathBuf>>,
    workspace_open: Arc<RwLock<bool>>,
}

impl TauriWorkspaceHost {
    fn activate_workspace(&self, target: &Path) -> Result<PathBuf, String> {
        let resolved = std::fs::canonicalize(target).unwrap_or_else(|_| target.to_path_buf());
        if !resolved.is_dir() {
            return Err(format!("not a directory: {}", resolved.display()));
        }
        *self.workspace_root.write() = resolved.clone();
        *self.workspace_open.write() = true;
        record_recent_project(&resolved);
        let thumbnail_data_url = ensure_and_resolve_thumbnail(&resolved);
        let entries = read_filtered_dir(&resolved)?;
        let root = clean_windows_path(&resolved);
        let name = resolved
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .filter(|n| !n.is_empty())
            .unwrap_or_else(|| root.clone());
        let _ = self.app.emit(
            "workspace:opened",
            OpenWorkspaceResult {
                root,
                name,
                entries,
                thumbnail_data_url,
            },
        );
        Ok(resolved)
    }
}

impl WorkspaceHost for TauriWorkspaceHost {
    fn is_workspace_open(&self) -> bool {
        *self.workspace_open.read()
    }

    fn create_project(&self, req: CreateProjectRequest) -> Result<PathBuf, String> {
        let kind = match req.kind.to_ascii_lowercase().as_str() {
            "plain" => ProjectTemplateKind::Plain,
            "gradle" => ProjectTemplateKind::Gradle,
            "empty" => ProjectTemplateKind::Empty,
            _ => ProjectTemplateKind::Maven,
        };
        let opts = CreateProjectOptions {
            parent_dir: req.parent_dir,
            name: req.name,
            kind,
            create_git: req.create_git,
            add_sample_code: req.add_sample_code,
            jdk_path: None,
            java_version: req.java_version,
            group_id: req.group_id,
            artifact_id: None,
            version: None,
            package_name: req.package_name,
            gradle_dsl: None,
            memory_profile: None,
        };
        let dir = scaffold_project(&opts)?;
        self.activate_workspace(&dir)
    }

    fn open_project(&self, path: &Path) -> Result<PathBuf, String> {
        self.activate_workspace(path)
    }

    fn delete_project(&self, path: &Path) -> Result<(), String> {
        delete_project_dir(path)?;
        let key = clean_windows_path(path).to_lowercase();
        let mut list = load_recent_projects();
        list.retain(|p| p.path.to_lowercase() != key);
        let _ = save_recent_projects(&list);
        let _ = self.app.emit("projects:recent-updated", list);
        Ok(())
    }

    fn notify_files_changed(&self) {
        let _ = self.app.emit("workspace:files-changed", ());
    }

    fn get_project_config(&self) -> Result<serde_json::Value, String> {
        let root = self.workspace_root.read().clone();
        let cfg = load_project_config(&root);
        serde_json::to_value(cfg).map_err(|e| e.to_string())
    }

    fn update_project_config(&self, patch: serde_json::Value) -> Result<serde_json::Value, String> {
        let root = self.workspace_root.read().clone();
        let prev = load_project_config(&root);
        let mut merged = serde_json::to_value(&prev).map_err(|e| e.to_string())?;
        merge_json_patch(&mut merged, patch);
        let next: ProjectConfig = serde_json::from_value(merged).map_err(|e| e.to_string())?;
        let restart_required = prev.requires_lsp_restart(&next);
        save_project_config(&root, &next).map_err(|e| e.to_string())?;
        let state = self.app.state::<AppState>();
        let synced = if !restart_required {
            state
                .lsp
                .read()
                .sync_project_config(&root, &next)
                .unwrap_or(false)
        } else {
            false
        };
        let _ = self.app.emit("project:config-updated", &next);
        serde_json::to_value(ProjectConfigSaveResult {
            config: next,
            restart_required,
            synced,
        })
        .map_err(|e| e.to_string())
    }

    fn list_run_configs(&self) -> Result<serde_json::Value, String> {
        let root = self.workspace_root.read().clone();
        let list = load_run_configs(&root);
        serde_json::to_value(list).map_err(|e| e.to_string())
    }

    fn upsert_run_config(&self, config: serde_json::Value) -> Result<serde_json::Value, String> {
        let root = self.workspace_root.read().clone();
        let cfg: RunConfiguration = serde_json::from_value(config).map_err(|e| e.to_string())?;
        let list = upsert_run_config(&root, cfg).map_err(|e| e.to_string())?;
        let _ = self.app.emit("run:configs-updated", &list);
        serde_json::to_value(list).map_err(|e| e.to_string())
    }

    fn run_configuration(&self, config_id_or_name: &str) -> Result<serde_json::Value, String> {
        let state = self.app.state::<AppState>();
        let (id, name, pid) = run_configuration_inner(&self.app, &state, config_id_or_name)?;
        let _ = self.app.emit(
            "ui:focus-console",
            FocusConsoleEvent {
                tab: "run".to_string(),
                label: name.clone(),
            },
        );
        Ok(serde_json::json!({
            "config_id": id,
            "name": name,
            "pid": pid,
            "console": "run"
        }))
    }

    fn run_console_task(&self, task: &str) -> Result<serde_json::Value, String> {
        let state = self.app.state::<AppState>();
        let (system, pid) = start_build_task_inner(&self.app, &state, task)?;
        let tab = match system {
            BuildSystem::Gradle => "gradle",
            BuildSystem::Maven => "maven",
            BuildSystem::Plain => "terminal",
        };
        let _ = self.app.emit(
            "ui:focus-console",
            FocusConsoleEvent {
                tab: tab.to_string(),
                label: task.to_string(),
            },
        );
        Ok(serde_json::json!({
            "task": task,
            "build_system": system,
            "pid": pid,
            "console": tab
        }))
    }
}

#[tauri::command]
fn open_workspace(state: State<'_, AppState>, path: String) -> Result<OpenWorkspaceResult, String> {
    let target = PathBuf::from(&path);
    let resolved = std::fs::canonicalize(&target).unwrap_or(target);
    if !resolved.is_dir() {
        return Err(format!("not a directory: {}", resolved.display()));
    }
    *state.workspace_root.write() = resolved.clone();
    *state.workspace_open.write() = true;
    record_recent_project(&resolved);
    let thumbnail_data_url = ensure_and_resolve_thumbnail(&resolved);

    let entries = read_filtered_dir(&resolved)?;
    let root = clean_windows_path(&resolved);
    let name = resolved
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .filter(|n| !n.is_empty())
        .unwrap_or_else(|| root.clone());
    Ok(OpenWorkspaceResult {
        root,
        name,
        entries,
        thumbnail_data_url,
    })
}

#[tauri::command]
fn detect_project_thumbnail_cmd(state: State<'_, AppState>) -> ThumbnailUpdateResult {
    let root = state.workspace_root.read().clone();
    let path = detect_project_thumbnail(&root);
    let data_url = resolve_thumbnail_data_url(&root, path.as_deref());
    ThumbnailUpdateResult { path, data_url }
}

#[tauri::command]
fn resolve_project_thumbnail(state: State<'_, AppState>, path: Option<String>) -> Option<String> {
    let root = state.workspace_root.read().clone();
    resolve_thumbnail_data_url(&root, path.as_deref())
}

#[tauri::command]
fn set_project_thumbnail_from_file(
    state: State<'_, AppState>,
    source_path: String,
) -> Result<ThumbnailUpdateResult, String> {
    let root = state.workspace_root.read().clone();
    let src = PathBuf::from(&source_path);
    if !is_valid_thumbnail_file(&src) {
        return Err("Imagen inválida o mayor a 2 MB (formatos: png, svg, webp, jpg, ico).".to_string());
    }
    let canon_root = std::fs::canonicalize(&root).unwrap_or_else(|_| root.clone());
    let canon_src = std::fs::canonicalize(&src).unwrap_or_else(|_| src.clone());

    let rel_str = if let Ok(rel) = canon_src.strip_prefix(&canon_root) {
        rel.to_string_lossy().replace('\\', "/")
    } else {
        let ext = src
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.to_ascii_lowercase())
            .filter(|e| THUMBNAIL_EXTS.contains(&e.as_str()))
            .unwrap_or_else(|| "png".to_string());
        let kava_dir = root.join(".kava");
        std::fs::create_dir_all(&kava_dir).map_err(|e| e.to_string())?;
        let dst = kava_dir.join(format!("thumbnail.{ext}"));
        std::fs::copy(&src, &dst).map_err(|e| e.to_string())?;
        format!(".kava/thumbnail.{ext}")
    };

    let data_url = resolve_thumbnail_data_url(&root, Some(&rel_str));
    Ok(ThumbnailUpdateResult {
        path: Some(rel_str),
        data_url,
    })
}

#[tauri::command]
async fn close_workspace(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    *state.workspace_open.write() = false;
    *state.active_doc_id.write() = None;
    let doc_ids: Vec<DocumentId> = state
        .store
        .read()
        .list_documents()
        .into_iter()
        .map(|d| d.id)
        .collect();
    {
        let mut store = state.store.write();
        for id in doc_ids {
            store.close_document(id);
        }
    }

    let debug = Arc::clone(&state.debug);
    let runner = Arc::clone(&state.runner);
    let lsp = Arc::clone(&state.lsp);
    tauri::async_runtime::spawn_blocking(move || {
        let _ = debug.lock().stop();
        let _ = runner.lock().stop();
        if lsp.read().is_running() {
            let _ = lsp.write().hibernate();
            let _ = app.emit("lsp:status-changed", lsp.read().status());
        }
    })
    .await
    .map_err(|e| e.to_string())?;
    Ok(())
}

fn generators_dir() -> std::path::PathBuf {
    themes::themes_dir()
        .parent()
        .map(|p| p.join("generators"))
        .unwrap_or_else(|| std::path::PathBuf::from("runtime").join("generators"))
}

fn read_external_generator_xmls_in(dir: &Path) -> Result<Vec<String>, String> {
    if !dir.is_dir() {
        return Ok(Vec::new());
    }
    let mut xmls = Vec::new();
    let entries = std::fs::read_dir(dir).map_err(|e| e.to_string())?;
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|s| s.to_str()).map(|s| s.eq_ignore_ascii_case("xml")).unwrap_or(false) {
            if let Ok(content) = std::fs::read_to_string(&path) {
                xmls.push(content);
            }
        }
    }
    Ok(xmls)
}

#[tauri::command]
fn list_external_generators() -> Result<Vec<String>, String> {
    read_external_generator_xmls_in(&generators_dir())
}

#[tauri::command]
fn list_themes() -> Result<Vec<themes::ThemeFile>, String> {
    themes::load_all_themes()
}

#[tauri::command]
fn save_theme(theme: themes::ThemeFile) -> Result<Vec<themes::ThemeFile>, String> {
    themes::write_theme_file(theme)?;
    themes::load_all_themes()
}

#[tauri::command]
fn delete_theme(id: String) -> Result<Vec<themes::ThemeFile>, String> {
    themes::remove_theme_file(&id)?;
    themes::load_all_themes()
}

#[tauri::command]
async fn import_theme_dialog() -> Result<Option<themes::ThemeFile>, String> {
    let picked = tokio::task::spawn_blocking(|| {
        rfd::FileDialog::new()
            .set_title("Import KavaIDE Theme")
            .add_filter("KavaIDE Theme", &["json", "kavatheme.json"])
            .pick_file()
    })
    .await
    .map_err(|e| e.to_string())?;

    let Some(path) = picked else {
        return Ok(None);
    };
    let parsed = themes::read_theme_from_path(&path)?;
    let saved = themes::write_theme_file(parsed)?;
    Ok(Some(saved))
}

#[tauri::command]
async fn export_theme_dialog(id: String) -> Result<Option<String>, String> {
    let all = themes::load_all_themes()?;
    let target = all
        .into_iter()
        .find(|t| t.id == id)
        .ok_or_else(|| format!("Theme `{id}` not found"))?;
    let default_name = format!("{}.kavatheme.json", target.id);
    let dest = tokio::task::spawn_blocking(move || {
        rfd::FileDialog::new()
            .set_title("Export KavaIDE Theme")
            .set_file_name(&default_name)
            .add_filter("KavaIDE Theme", &["kavatheme.json", "json"])
            .save_file()
    })
    .await
    .map_err(|e| e.to_string())?;

    let Some(path) = dest else {
        return Ok(None);
    };
    let json = serde_json::to_string_pretty(&target).map_err(|e| e.to_string())?;
    std::fs::write(&path, json).map_err(|e| e.to_string())?;
    Ok(Some(clean_windows_path(&path)))
}

#[tauri::command]
fn exit_app(app: AppHandle) {
    app.exit(0);
}

#[tauri::command]
fn list_directory(path: String) -> Result<Vec<DirEntry>, String> {
    read_filtered_dir(Path::new(&path))
}

#[derive(Debug, Clone, Serialize)]
pub struct MediaFilePayload {
    pub mime: String,
    pub bytes: Vec<u8>,
    pub size_bytes: u64,
}

fn detect_media_mime(path: &Path) -> &'static str {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase());
    match ext.as_deref() {
        Some("png") => "image/png",
        Some("jpg") | Some("jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("svg") => "image/svg+xml",
        Some("bmp") => "image/bmp",
        Some("ico") => "image/x-icon",
        Some("avif") => "image/avif",
        Some("mp4") => "video/mp4",
        Some("webm") => "video/webm",
        Some("mov") => "video/quicktime",
        Some("ogv") => "video/ogg",
        Some("mp3") => "audio/mpeg",
        Some("wav") => "audio/wav",
        Some("ogg") => "audio/ogg",
        Some("flac") => "audio/flac",
        Some("m4a") => "audio/mp4",
        _ => "application/octet-stream",
    }
}

#[tauri::command]
fn read_media_file(path: String) -> Result<MediaFilePayload, String> {
    const MAX_MEDIA_BYTES: u64 = 64 * 1024 * 1024;
    let p = PathBuf::from(&path);
    let meta = std::fs::metadata(&p).map_err(|e| format!("No se pudo leer archivo: {e}"))?;
    if !meta.is_file() {
        return Err("La ruta no corresponde a un archivo.".into());
    }
    let size_bytes = meta.len();
    if size_bytes > MAX_MEDIA_BYTES {
        return Err("El archivo multimedia excede el límite de 64 MB.".into());
    }
    let bytes = std::fs::read(&p).map_err(|e| format!("Error leyendo media: {e}"))?;
    let mime = detect_media_mime(&p).to_string();
    Ok(MediaFilePayload {
        mime,
        bytes,
        size_bytes,
    })
}

#[tauri::command]
fn open_file(state: State<'_, AppState>, path: String) -> Result<OpenFileResult, String> {
    if path.starts_with("jdt://") {
        let content = {
            let lsp = state.lsp.read();
            lsp.class_file_contents(&path)
                .map_err(|e| e.to_string())?
                .ok_or_else(|| format!("No se pudo obtener contenido para {path}"))?
        };
        let label = path
            .split('?')
            .next()
            .and_then(|s| s.rsplit('/').next())
            .unwrap_or("Class.class");
        let full_content = format!("// Solo lectura (decompilado) — {label}\n\n{content}");
        let virtual_path = PathBuf::from(format!("{path}.java"));
        let (doc_id, doc_path, version, total_lines, language, dirty, read_only) = {
            let mut store = state.store.write();
            let doc_id = store.open_virtual_document(virtual_path, &full_content, true);
            let doc = store.get(doc_id).ok_or_else(|| "missing document".to_string())?;
            let doc_path = doc
                .path()
                .map(|x| x.to_string_lossy().into_owned())
                .unwrap_or_default();
            let language = doc.path().and_then(|x| SupportedLanguage::from_path(x));
            (
                doc_id,
                doc_path,
                doc.version(),
                doc.rope().len_lines(),
                language,
                doc.is_dirty(),
                doc.is_read_only(),
            )
        };
        *state.active_doc_id.write() = Some(doc_id);
        return Ok(OpenFileResult {
            doc_id,
            path: doc_path,
            version,
            total_lines,
            language,
            dirty,
            read_only,
        });
    }

    let p = PathBuf::from(path);
    let (doc_id, doc_path, version, total_lines, language, dirty, read_only, full_text) = {
        let mut store = state.store.write();
        let doc_id = store.open_file(p).map_err(|e| e.to_string())?;
        let doc = store.get(doc_id).ok_or_else(|| "missing document".to_string())?;
        let doc_path = doc
            .path()
            .map(|x| x.to_string_lossy().into_owned())
            .unwrap_or_default();
        let language = doc.path().and_then(|x| SupportedLanguage::from_path(x));
        (
            doc_id,
            doc_path,
            doc.version(),
            doc.rope().len_lines(),
            language,
            doc.is_dirty(),
            doc.is_read_only(),
            doc.rope().to_string(),
        )
    };
    *state.active_doc_id.write() = Some(doc_id);
    if language == Some(SupportedLanguage::Java) {
        let lsp = state.lsp.read();
        if lsp.is_running() {
            let _ = lsp.did_open(Path::new(&doc_path), lsp_language_id(language), version, &full_text);
            state.memguard.lock().touch_lsp();
        }
    }
    Ok(OpenFileResult {
        doc_id,
        path: doc_path,
        version,
        total_lines,
        language,
        dirty,
        read_only,
    })
}

#[tauri::command]
async fn open_jar_class(
    state: State<'_, AppState>,
    jar_path: String,
    internal_path: String,
) -> Result<OpenFileResult, String> {
    let (jdk_path, attached_sources) = {
        let root = state.workspace_root.read().clone();
        let cfg = load_project_config(&root);
        let cp = resolve_project_classpath(&root, &cfg, true);
        let jar_pb = PathBuf::from(&jar_path);
        let attached = cp
            .sources_map
            .get(&jar_pb)
            .cloned()
            .or_else(|| {
                let norm_target = clean_windows_path(&jar_pb);
                cp.sources_map
                    .iter()
                    .find(|(k, _)| clean_windows_path(k).eq_ignore_ascii_case(&norm_target))
                    .map(|(_, v)| v.clone())
            });
        (cfg.jdk_path, attached)
    };
    let jar_clone = jar_path.clone();
    let internal_clone = internal_path.clone();

    let body = tokio::task::spawn_blocking(move || {
        read_or_decompile_jar_class_with_sources(
            Path::new(&jar_clone),
            &internal_clone,
            jdk_path.as_deref(),
            attached_sources.as_deref(),
        )
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())?;

    let jar_name = Path::new(&jar_path)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(&jar_path);
    let normalized_internal = internal_path.replace('\\', "/");
    let full_content = format!("// Solo lectura (decompilado) — {jar_name}!{normalized_internal}\n\n{body}");
    let virtual_path = PathBuf::from(format!("{jar_path}!{normalized_internal}.java"));

    let (doc_id, doc_path, version, total_lines, language, dirty, read_only) = {
        let mut store = state.store.write();
        let doc_id = store.open_virtual_document(virtual_path, &full_content, true);
        let doc = store.get(doc_id).ok_or_else(|| "missing document".to_string())?;
        let doc_path = doc
            .path()
            .map(|x| x.to_string_lossy().into_owned())
            .unwrap_or_default();
        let language = doc.path().and_then(|x| SupportedLanguage::from_path(x));
        (
            doc_id,
            doc_path,
            doc.version(),
            doc.rope().len_lines(),
            language,
            doc.is_dirty(),
            doc.is_read_only(),
        )
    };
    *state.active_doc_id.write() = Some(doc_id);

    Ok(OpenFileResult {
        doc_id,
        path: doc_path,
        version,
        total_lines,
        language,
        dirty,
        read_only,
    })
}

#[tauri::command]
fn close_file(state: State<'_, AppState>, doc_id: DocumentId) -> bool {
    let closed_path = {
        let store = state.store.read();
        store.get(doc_id).and_then(|d| d.path().cloned())
    };
    let closed = state.store.write().close_document(doc_id);
    if closed {
        if *state.active_doc_id.read() == Some(doc_id) {
            *state.active_doc_id.write() = None;
        }
        if let Some(p) = closed_path {
            let lsp = state.lsp.read();
            if lsp.is_running() {
                let _ = lsp.did_close(&p);
            }
        }
    }
    closed
}

#[tauri::command]
fn save_file(state: State<'_, AppState>, doc_id: DocumentId) -> Result<(), String> {
    let saved_path = {
        let mut store = state.store.write();
        store.save_document(doc_id).map_err(|e| e.to_string())?;
        store.get(doc_id).and_then(|d| d.path().cloned())
    };
    if let Some(p) = saved_path {
        let lsp = state.lsp.read();
        if lsp.is_running() {
            let _ = lsp.did_save(&p);
            state.memguard.lock().touch_lsp();
        }
    }
    Ok(())
}

#[tauri::command]
fn get_viewport(
    state: State<'_, AppState>,
    doc_id: DocumentId,
    start_line: usize,
    line_count: usize,
) -> Result<ViewportResponse, String> {
    let store = state.store.read();
    let doc = store
        .get(doc_id)
        .ok_or_else(|| format!("document {doc_id} not found"))?;
    let slice = doc.viewport_lines(start_line, line_count);
    let language = doc.path().and_then(|p| SupportedLanguage::from_path(p));
    let full_text = doc.rope().to_string();
    let spans_per_line = highlight_viewport(language, &full_text, slice.start_line, slice.lines.len());

    let lines = slice
        .lines
        .into_iter()
        .enumerate()
        .map(|(idx, text)| ViewportLine {
            text,
            spans: spans_per_line.get(idx).cloned().unwrap_or_default(),
        })
        .collect();

    Ok(ViewportResponse {
        doc_id: slice.doc_id,
        version: slice.version,
        total_lines: slice.total_lines,
        start_line: slice.start_line,
        lines,
        language,
        dirty: doc.is_dirty(),
        read_only: doc.is_read_only(),
        can_undo: doc.can_undo(),
        can_redo: doc.can_redo(),
    })
}

#[tauri::command]
fn apply_user_edit(
    app: AppHandle,
    state: State<'_, AppState>,
    doc_id: DocumentId,
    start_line: usize,
    start_col: usize,
    end_line: usize,
    end_col: usize,
    replacement: String,
    expected_version: Option<u64>,
    force_barrier: Option<bool>,
) -> Result<u64, String> {
    let version = {
        let mut store = state.store.write();
        let doc = store
            .get_mut(doc_id)
            .ok_or_else(|| format!("document {doc_id} not found"))?;
        let start_char = doc.line_col_to_char(start_line, start_col);
        let end_char = doc.line_col_to_char(end_line, end_col);
        doc.apply_edit_with_options(
            EditAuthor::User,
            expected_version,
            start_char,
            end_char,
            &replacement,
            None,
            force_barrier.unwrap_or(false),
        )
        .map_err(|e| e.to_string())?
    };

    let _ = app.emit("editor:document-changed", DocChangedEvent { doc_id, version });
    sync_lsp_did_change(&state, doc_id);
    Ok(version)
}

#[tauri::command]
fn undo_document(
    app: AppHandle,
    state: State<'_, AppState>,
    doc_id: DocumentId,
) -> Result<UndoRedoResult, String> {
    let result = {
        let mut store = state.store.write();
        let doc = store
            .get_mut(doc_id)
            .ok_or_else(|| format!("document {doc_id} not found"))?;
        let outcome = doc.undo().map_err(|e| e.to_string())?;
        let rope = doc.rope();
        let caret_line = rope.char_to_line(outcome.caret_char);
        let line_start = rope.line_to_char(caret_line);
        let caret_col = outcome.caret_char.saturating_sub(line_start);
        UndoRedoResult {
            author: outcome.author,
            version: outcome.version,
            caret_char: outcome.caret_char,
            caret_line,
            caret_col,
            can_undo: outcome.can_undo,
            can_redo: outcome.can_redo,
            dirty: outcome.dirty,
        }
    };
    let _ = app.emit(
        "editor:document-changed",
        DocChangedEvent {
            doc_id,
            version: result.version,
        },
    );
    sync_lsp_did_change(&state, doc_id);
    Ok(result)
}

#[tauri::command]
fn redo_document(
    app: AppHandle,
    state: State<'_, AppState>,
    doc_id: DocumentId,
) -> Result<UndoRedoResult, String> {
    let result = {
        let mut store = state.store.write();
        let doc = store
            .get_mut(doc_id)
            .ok_or_else(|| format!("document {doc_id} not found"))?;
        let outcome = doc.redo().map_err(|e| e.to_string())?;
        let rope = doc.rope();
        let caret_line = rope.char_to_line(outcome.caret_char);
        let line_start = rope.line_to_char(caret_line);
        let caret_col = outcome.caret_char.saturating_sub(line_start);
        UndoRedoResult {
            author: outcome.author,
            version: outcome.version,
            caret_char: outcome.caret_char,
            caret_line,
            caret_col,
            can_undo: outcome.can_undo,
            can_redo: outcome.can_redo,
            dirty: outcome.dirty,
        }
    };
    let _ = app.emit(
        "editor:document-changed",
        DocChangedEvent {
            doc_id,
            version: result.version,
        },
    );
    sync_lsp_did_change(&state, doc_id);
    Ok(result)
}

#[tauri::command]
fn get_edit_history(
    state: State<'_, AppState>,
    doc_id: DocumentId,
) -> Result<Vec<EditHistoryItem>, String> {
    let store = state.store.read();
    let doc = store
        .get(doc_id)
        .ok_or_else(|| format!("document {doc_id} not found"))?;
    Ok(doc.history_items())
}

#[tauri::command]
fn format_json_document(
    app: AppHandle,
    state: State<'_, AppState>,
    doc_id: DocumentId,
) -> Result<u64, String> {
    let version = {
        let mut store = state.store.write();
        let doc = store
            .get_mut(doc_id)
            .ok_or_else(|| format!("document {doc_id} not found"))?;
        let current = doc.rope().to_string();
        let formatted = format_json(&current, 2).map_err(|e| e.to_string())?;
        let len_chars = doc.rope().len_chars();
        doc.apply_edit_described(
            EditAuthor::User,
            Some(doc.version()),
            0,
            len_chars,
            &formatted,
            Some("format_json".to_string()),
        )
        .map_err(|e| e.to_string())?
    };
    let _ = app.emit("editor:document-changed", DocChangedEvent { doc_id, version });
    Ok(version)
}

#[tauri::command]
fn get_java_outline(
    state: State<'_, AppState>,
    doc_id: DocumentId,
) -> Result<Vec<AstSymbol>, String> {
    let store = state.store.read();
    let doc = store
        .get(doc_id)
        .ok_or_else(|| format!("document {doc_id} not found"))?;
    Ok(extract_java_outline(&doc.rope().to_string()))
}

#[tauri::command]
fn get_author_marks(state: State<'_, AppState>, doc_id: DocumentId) -> Vec<AuthorLineMark> {
    state.store.read().author_marks(doc_id, Some(EditAuthor::Agent))
}

#[tauri::command]
fn dismiss_author_marks(
    state: State<'_, AppState>,
    doc_id: DocumentId,
    author: Option<EditAuthor>,
) -> bool {
    state.store.write().dismiss_author_marks(doc_id, author)
}

#[tauri::command]
fn get_mcp_status(state: State<'_, AppState>) -> McpStatusDto {
    mcp_status_snapshot(&state)
}

#[tauri::command]
fn set_mcp_enabled(
    app: AppHandle,
    state: State<'_, AppState>,
    enabled: bool,
) -> McpStatusDto {
    state.mcp_config.write().enabled = enabled;
    let status = mcp_status_snapshot(&state);
    let _ = app.emit("mcp:status-changed", status.clone());
    status
}

#[tauri::command]
fn set_agent_edit_mode(
    app: AppHandle,
    state: State<'_, AppState>,
    mode: AgentEditMode,
) -> McpStatusDto {
    state.mcp_config.write().edit_mode = mode;
    state.store.write().set_mode(mode);
    let status = mcp_status_snapshot(&state);
    let _ = app.emit("mcp:status-changed", status.clone());
    status
}

#[tauri::command]
fn list_pending_edits(
    state: State<'_, AppState>,
    doc_id: Option<DocumentId>,
) -> Vec<PendingAgentEdit> {
    state.store.read().pending_edits(doc_id)
}

#[tauri::command]
fn approve_pending_edit(
    app: AppHandle,
    state: State<'_, AppState>,
    pending_id: u64,
) -> Result<ApproveResult, String> {
    let (doc_id, version) = state
        .store
        .write()
        .approve_pending_edit(pending_id)
        .map_err(|e| e.to_string())?;
    let _ = app.emit("editor:document-changed", DocChangedEvent { doc_id, version });
    sync_lsp_did_change(&state, doc_id);
    Ok(ApproveResult { doc_id, version })
}

#[tauri::command]
fn reject_pending_edit(state: State<'_, AppState>, pending_id: u64) -> Result<DocumentId, String> {
    state
        .store
        .write()
        .reject_pending_edit(pending_id)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn terminal_spawn(
    app: AppHandle,
    state: State<'_, AppState>,
    shell: WindowsShell,
    cols: u16,
    rows: u16,
) -> Result<TerminalTabInfo, String> {
    let cwd = state.workspace_root.read().clone();
    let app_handle = app.clone();
    let cb: Arc<dyn Fn(u64, String) + Send + Sync> = Arc::new(move |tab_id, chunk| {
        let _ = app_handle.emit("terminal:output", TerminalOutputEvent { tab_id, chunk });
    });
    state
        .terminal
        .lock()
        .spawn_tab(shell, &cwd, cols, rows, cb)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn terminal_write(
    state: State<'_, AppState>,
    tab_id: u64,
    data: String,
) -> Result<(), String> {
    state
        .terminal
        .lock()
        .write_input(tab_id, &data)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn terminal_resize(
    state: State<'_, AppState>,
    tab_id: u64,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    state
        .terminal
        .lock()
        .resize(tab_id, cols, rows)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn terminal_close(state: State<'_, AppState>, tab_id: u64) -> bool {
    state.terminal.lock().close_tab(tab_id)
}

#[tauri::command]
fn resolve_stacktrace(
    state: State<'_, AppState>,
    raw_text: String,
) -> Option<ResolvedStacktrace> {
    let links = parse_stacktrace_links(&raw_text);
    let link = links.into_iter().next()?;
    let root = state.workspace_root.read().clone();
    let path = resolve_stacktrace_path(&root, &link)?;
    Some(ResolvedStacktrace {
        path: path.to_string_lossy().into_owned(),
        line: link.line,
    })
}

#[tauri::command]
fn lsp_status(state: State<'_, AppState>) -> LspStatusSnapshot {
    state.lsp.read().status()
}

fn ensure_lsp_started_inner(
    app: &AppHandle,
    workspace_root: &Arc<RwLock<PathBuf>>,
    store: &Arc<RwLock<DocumentStore>>,
    lsp: &Arc<RwLock<dyn JavaLspBackend>>,
    memguard: &Arc<Mutex<MemoryGuard>>,
) -> Result<LspStatusSnapshot, String> {
    if lsp.read().is_running() {
        return Ok(lsp.read().status());
    }
    let root = workspace_root.read().clone();
    let res = lsp.write().start(&root);
    let snap = lsp.read().status();
    let _ = app.emit("lsp:status-changed", snap.clone());
    res.map_err(|e| e.to_string())?;
    sync_open_docs_to_lsp_parts(store, lsp);
    memguard.lock().touch_lsp();
    Ok(lsp.read().status())
}

fn sync_open_docs_to_lsp_parts(
    store_arc: &Arc<RwLock<DocumentStore>>,
    lsp_arc: &Arc<RwLock<dyn JavaLspBackend>>,
) {
    let snapshots: Vec<(PathBuf, &'static str, u64, String)> = {
        let store = store_arc.read();
        store
            .list_documents()
            .into_iter()
            .filter_map(|summary| {
                let doc = store.get(summary.id)?;
                let path = doc.path()?.clone();
                let lang = SupportedLanguage::from_path(&path);
                if lang != Some(SupportedLanguage::Java) {
                    return None;
                }
                Some((path, lsp_language_id(lang), doc.version(), doc.rope().to_string()))
            })
            .collect()
    };
    let lsp = lsp_arc.read();
    for (path, lang_id, ver, text) in snapshots {
        let _ = lsp.did_open(&path, lang_id, ver, &text);
    }
}

#[tauri::command]
async fn lsp_start(app: AppHandle, state: State<'_, AppState>) -> Result<LspStatusSnapshot, String> {
    let workspace_root = Arc::clone(&state.workspace_root);
    let store = Arc::clone(&state.store);
    let lsp = Arc::clone(&state.lsp);
    let memguard = Arc::clone(&state.memguard);
    tokio::task::spawn_blocking(move || {
        ensure_lsp_started_inner(&app, &workspace_root, &store, &lsp, &memguard)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
fn lsp_hibernate(app: AppHandle, state: State<'_, AppState>) -> Result<LspStatusSnapshot, String> {
    state.lsp.write().hibernate().map_err(|e| e.to_string())?;
    let snap = state.lsp.read().status();
    let _ = app.emit("lsp:status-changed", snap.clone());
    Ok(snap)
}

#[tauri::command]
async fn lsp_restart(app: AppHandle, state: State<'_, AppState>) -> Result<LspStatusSnapshot, String> {
    let workspace_root = Arc::clone(&state.workspace_root);
    let store = Arc::clone(&state.store);
    let lsp = Arc::clone(&state.lsp);
    let memguard = Arc::clone(&state.memguard);
    tokio::task::spawn_blocking(move || {
        let root = workspace_root.read().clone();
        let res = lsp.write().restart(&root);
        let snap = lsp.read().status();
        let _ = app.emit("lsp:status-changed", snap.clone());
        res.map_err(|e| e.to_string())?;
        sync_open_docs_to_lsp_parts(&store, &lsp);
        memguard.lock().touch_lsp();
        Ok(lsp.read().status())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
fn list_jdks() -> Vec<JdkInstallation> {
    discover_jdks()
}

#[derive(Debug, Clone, Serialize)]
pub struct ProjectConfigSaveResult {
    pub config: ProjectConfig,
    pub restart_required: bool,
    pub synced: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct ClasspathSummary {
    pub build_system: BuildSystem,
    pub compile_jars: Vec<String>,
    pub runtime_jars: Vec<String>,
    pub missing_paths: Vec<String>,
    pub output_path: String,
}

#[tauri::command]
fn get_project_config(state: State<'_, AppState>) -> ProjectConfig {
    let root = state.workspace_root.read().clone();
    load_project_config(&root)
}

#[tauri::command]
fn set_project_config(
    state: State<'_, AppState>,
    config: ProjectConfig,
) -> Result<ProjectConfigSaveResult, String> {
    let root = state.workspace_root.read().clone();
    let prev = load_project_config(&root);
    let restart_required = prev.requires_lsp_restart(&config);
    save_project_config(&root, &config).map_err(|e| e.to_string())?;
    let synced = if !restart_required {
        state
            .lsp
            .read()
            .sync_project_config(&root, &config)
            .unwrap_or(false)
    } else {
        false
    };
    Ok(ProjectConfigSaveResult {
        config,
        restart_required,
        synced,
    })
}

#[tauri::command]
fn lsp_sync_project_config(state: State<'_, AppState>) -> Result<bool, String> {
    let root = state.workspace_root.read().clone();
    let cfg = load_project_config(&root);
    state
        .lsp
        .read()
        .sync_project_config(&root, &cfg)
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn lsp_clean_workspace(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<LspStatusSnapshot, String> {
    let workspace_root = Arc::clone(&state.workspace_root);
    let store = Arc::clone(&state.store);
    let lsp = Arc::clone(&state.lsp);
    let memguard = Arc::clone(&state.memguard);
    tokio::task::spawn_blocking(move || {
        let root = workspace_root.read().clone();
        let res = lsp.write().clean_workspace_and_restart(&root);
        let snap = lsp.read().status();
        let _ = app.emit("lsp:status-changed", snap.clone());
        res.map_err(|e| e.to_string())?;
        sync_open_docs_to_lsp_parts(&store, &lsp);
        memguard.lock().touch_lsp();
        Ok(lsp.read().status())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
fn get_classpath_summary(state: State<'_, AppState>) -> ClasspathSummary {
    let root = state.workspace_root.read().clone();
    let cfg = load_project_config(&root);
    let build_system = detect_build_system_with_config(&root, &cfg);
    let resolved = resolve_project_classpath(&root, &cfg, true);
    let output_path = cfg
        .build_path
        .output_path
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .map(|s| s.trim().to_string())
        .unwrap_or_else(|| ".kava/classes".to_string());
    ClasspathSummary {
        build_system,
        compile_jars: resolved
            .compile_jars
            .iter()
            .map(|p| clean_windows_path(p))
            .collect(),
        runtime_jars: resolved
            .runtime_jars
            .iter()
            .map(|p| clean_windows_path(p))
            .collect(),
        missing_paths: resolved.missing_paths,
        output_path,
    }
}

#[tauri::command]
fn detect_lombok_jar(state: State<'_, AppState>) -> Option<String> {
    let root = state.workspace_root.read().clone();
    discover_lombok_jar(Some(&root)).map(|p| clean_windows_path(&p))
}

#[tauri::command]
async fn stop_gradle_daemon_cmd(state: State<'_, AppState>) -> Result<bool, String> {
    let root = state.workspace_root.read().clone();
    tokio::task::spawn_blocking(move || stop_gradle_daemon(&root).map_err(|e| e.to_string()))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn pick_files_dialog(
    title: String,
    filter_name: String,
    extensions: Vec<String>,
    multiple: bool,
) -> Result<Vec<String>, String> {
    tokio::task::spawn_blocking(move || {
        let mut dialog = rfd::FileDialog::new().set_title(&title);
        if !extensions.is_empty() {
            let ext_refs: Vec<&str> = extensions.iter().map(String::as_str).collect();
            dialog = dialog.add_filter(&filter_name, &ext_refs);
        }
        if multiple {
            Ok(dialog
                .pick_files()
                .unwrap_or_default()
                .into_iter()
                .map(|p| clean_windows_path(&p))
                .collect())
        } else {
            Ok(dialog
                .pick_file()
                .map(|p| vec![clean_windows_path(&p)])
                .unwrap_or_default())
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn pick_directory_dialog(title: String) -> Result<Option<String>, String> {
    tokio::task::spawn_blocking(move || {
        Ok(rfd::FileDialog::new()
            .set_title(&title)
            .pick_folder()
            .map(|p| clean_windows_path(&p)))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
fn lsp_completion(
    state: State<'_, AppState>,
    path: String,
    line: u32,
    character: u32,
) -> Result<Vec<CompletionItem>, String> {
    state.memguard.lock().touch_lsp();
    state
        .lsp
        .read()
        .completion(Path::new(&path), Position { line, character })
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn lsp_resolve_completion(
    state: State<'_, AppState>,
    item: CompletionItem,
) -> Result<CompletionItem, String> {
    state.memguard.lock().touch_lsp();
    state
        .lsp
        .read()
        .resolve_completion_item(item)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn lsp_hover(
    state: State<'_, AppState>,
    path: String,
    line: u32,
    character: u32,
) -> Result<Option<HoverInfo>, String> {
    state.memguard.lock().touch_lsp();
    state
        .lsp
        .read()
        .hover(Path::new(&path), Position { line, character })
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn lsp_goto_definition(
    state: State<'_, AppState>,
    path: String,
    line: u32,
    character: u32,
) -> Result<Option<Location>, String> {
    state.memguard.lock().touch_lsp();
    state
        .lsp
        .read()
        .goto_definition(Path::new(&path), Position { line, character })
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn lsp_goto_implementation(
    state: State<'_, AppState>,
    path: String,
    line: u32,
    character: u32,
) -> Result<Vec<Location>, String> {
    state.memguard.lock().touch_lsp();
    state
        .lsp
        .read()
        .goto_implementation(Path::new(&path), Position { line, character })
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn lsp_find_references(
    state: State<'_, AppState>,
    path: String,
    line: u32,
    character: u32,
    include_declaration: bool,
) -> Result<Vec<Location>, String> {
    state.memguard.lock().touch_lsp();
    state
        .lsp
        .read()
        .find_references(Path::new(&path), Position { line, character }, include_declaration)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn lsp_type_hierarchy(
    state: State<'_, AppState>,
    path: String,
    line: u32,
    character: u32,
    direction: TypeHierarchyDirection,
) -> Result<TypeHierarchyResult, String> {
    state.memguard.lock().touch_lsp();
    state
        .lsp
        .read()
        .type_hierarchy(Path::new(&path), Position { line, character }, direction)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn lsp_workspace_symbols(
    state: State<'_, AppState>,
    query: String,
) -> Result<Vec<WorkspaceSymbol>, String> {
    state.memguard.lock().touch_lsp();
    state
        .lsp
        .read()
        .workspace_symbols(&query)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn lsp_code_actions(
    state: State<'_, AppState>,
    path: String,
    range: Range,
) -> Result<Vec<CodeActionItem>, String> {
    state.memguard.lock().touch_lsp();
    state
        .lsp
        .read()
        .code_actions(Path::new(&path), range)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn lsp_rename(
    state: State<'_, AppState>,
    path: String,
    line: u32,
    character: u32,
    new_name: String,
) -> Result<Option<WorkspaceEdit>, String> {
    state.memguard.lock().touch_lsp();
    state
        .lsp
        .read()
        .rename(Path::new(&path), Position { line, character }, &new_name)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn lsp_format_document(
    state: State<'_, AppState>,
    path: String,
) -> Result<Vec<TextEdit>, String> {
    state.memguard.lock().touch_lsp();
    state
        .lsp
        .read()
        .format_document(Path::new(&path))
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn lsp_organize_imports(
    state: State<'_, AppState>,
    path: String,
) -> Result<Option<WorkspaceEdit>, String> {
    let lsp = Arc::clone(&state.lsp);
    let memguard = Arc::clone(&state.memguard);
    tokio::task::spawn_blocking(move || {
        memguard.lock().touch_lsp();
        lsp.read()
            .organize_imports(Path::new(&path))
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn lsp_inlay_hints(
    state: State<'_, AppState>,
    path: String,
    start_line: u32,
    end_line: u32,
) -> Result<Vec<kava_java_lsp::InlayHintItem>, String> {
    let lsp = Arc::clone(&state.lsp);
    let memguard = Arc::clone(&state.memguard);
    tokio::task::spawn_blocking(move || {
        memguard.lock().touch_lsp();
        lsp.read()
            .inlay_hints(
                Path::new(&path),
                kava_java_lsp::Range {
                    start: kava_java_lsp::Position { line: start_line, character: 0 },
                    end: kava_java_lsp::Position { line: end_line, character: 0 },
                },
            )
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
fn lsp_diagnostics(state: State<'_, AppState>, path: String) -> Vec<Diagnostic> {
    state.lsp.read().diagnostics(Path::new(&path))
}

#[tauri::command]
fn lsp_class_file_contents(
    state: State<'_, AppState>,
    jdt_uri: String,
) -> Result<Option<String>, String> {
    state.memguard.lock().touch_lsp();
    state
        .lsp
        .read()
        .class_file_contents(&jdt_uri)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn list_project_jars(state: State<'_, AppState>) -> Vec<String> {
    let root = state.workspace_root.read().clone();
    let cfg = load_project_config(&root);
    let _ = state.lsp.read().sync_referenced_libraries(&root);
    let resolved = resolve_project_classpath(&root, &cfg, true);
    let mut out: Vec<String> = Vec::new();
    for p in resolved
        .compile_jars
        .into_iter()
        .chain(resolved.runtime_jars)
    {
        let s = clean_windows_path(&p);
        if !out.iter().any(|x| x == &s) {
            out.push(s);
        }
    }
    out
}

#[tauri::command]
fn list_jar_entries(jar_path: String) -> Result<Vec<JarEntryInfo>, String> {
    read_jar_entries(Path::new(&jar_path)).map_err(|e| e.to_string())
}

#[tauri::command]
fn detect_build_system(state: State<'_, AppState>) -> BuildOverview {
    let root = state.workspace_root.read().clone();
    let build_system = detect_ws_build_system(&root);
    let tasks = match build_system {
        BuildSystem::Gradle => kava_java_lsp::build::discover_gradle_tasks(&root),
        _ => list_quick_tasks(build_system),
    };
    BuildOverview {
        build_system,
        tasks,
    }
}

#[tauri::command]
async fn inspect_gradle_project(
    state: State<'_, AppState>,
    force_refresh: Option<bool>,
) -> Result<kava_java_lsp::GradleProjectModel, String> {
    let root = state.workspace_root.read().clone();
    let force = force_refresh.unwrap_or(false);
    tokio::task::spawn_blocking(move || kava_java_lsp::build::inspect_gradle_project(&root, force))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn run_build_task(state: State<'_, AppState>, task: String) -> Result<BuildTaskResult, String> {
    let root = state.workspace_root.read().clone();
    let system = detect_ws_build_system(&root);
    if system == BuildSystem::Gradle {
        state.memguard.lock().touch_gradle();
    }
    tokio::task::spawn_blocking(move || match system {
        BuildSystem::Maven => run_maven_task(&root, &task, &[]),
        BuildSystem::Gradle => run_gradle_task(&root, &task, &[]),
        BuildSystem::Plain => run_plain_javac(&root),
    })
    .await
    .map_err(|e| e.to_string())
}

fn kill_pid_tree(pid: u32) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let _ = std::process::Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .creation_flags(0x08000000)
            .status();
    }
    #[cfg(not(windows))]
    {
        let _ = std::process::Command::new("kill")
            .args(["-9", &pid.to_string()])
            .status();
    }
}

fn spawn_build_stream_reader<R: std::io::Read + Send + 'static>(
    app: AppHandle,
    reader: R,
    stream_name: &'static str,
) {
    use std::io::BufRead;
    std::thread::Builder::new()
        .name(format!("kava-build-{stream_name}"))
        .spawn(move || {
            let mut br = std::io::BufReader::new(reader);
            let mut buf = String::new();
            while let Ok(n) = br.read_line(&mut buf) {
                if n == 0 {
                    break;
                }
                let text = std::mem::take(&mut buf);
                let _ = app.emit(
                    "build-task:output",
                    BuildTaskOutputEvent {
                        stream: stream_name.to_string(),
                        text,
                    },
                );
            }
        })
        .ok();
}

fn start_build_task_inner(
    app: &AppHandle,
    state: &AppState,
    task: &str,
) -> Result<(BuildSystem, u32), String> {
    if let Some(prev_pid) = state.build_task_pid.lock().take() {
        kill_pid_tree(prev_pid);
    }

    let root = state.workspace_root.read().clone();
    let (system, program, args, envs) =
        kava_java_lsp::build::resolve_build_task_command(&root, task)
            .ok_or_else(|| "Current project does not use Gradle or Maven".to_string())?;
    if system == BuildSystem::Gradle {
        state.memguard.lock().touch_gradle();
    }

    let clean_root = PathBuf::from(clean_windows_path(&root));
    let mut cmd = std::process::Command::new(&program);
    cmd.args(&args)
        .current_dir(&clean_root)
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .stdin(std::process::Stdio::null());
    for (k, v) in envs {
        cmd.env(k, v);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to start build task `{task}`: {e}"))?;
    let pid = child.id();
    *state.build_task_pid.lock() = Some(pid);

    let _ = app.emit(
        "build-task:output",
        BuildTaskOutputEvent {
            stream: "stdout".to_string(),
            text: format!("> {} {}\n", program, args.join(" ")),
        },
    );

    if let Some(stdout) = child.stdout.take() {
        spawn_build_stream_reader(app.clone(), stdout, "stdout");
    }
    if let Some(stderr) = child.stderr.take() {
        spawn_build_stream_reader(app.clone(), stderr, "stderr");
    }

    let pid_slot = Arc::clone(&state.build_task_pid);
    let task_name = task.to_string();
    let wait_app = app.clone();
    std::thread::Builder::new()
        .name(format!("kava-build-wait-{pid}"))
        .spawn(move || {
            let exit_code = child.wait().ok().and_then(|s| s.code());
            let mut guard = pid_slot.lock();
            if *guard == Some(pid) {
                *guard = None;
            }
            drop(guard);
            let _ = wait_app.emit(
                "build-task:exited",
                BuildTaskExitEvent {
                    exit_code,
                    task: task_name,
                },
            );
        })
        .map_err(|e| e.to_string())?;

    Ok((system, pid))
}

#[tauri::command]
fn start_build_task(
    app: AppHandle,
    state: State<'_, AppState>,
    task: String,
) -> Result<u32, String> {
    start_build_task_inner(&app, &state, &task).map(|(_, pid)| pid)
}

#[tauri::command]
fn stop_build_task(state: State<'_, AppState>) -> bool {
    if let Some(pid) = state.build_task_pid.lock().take() {
        kill_pid_tree(pid);
        true
    } else {
        false
    }
}

#[tauri::command]
fn get_memory_snapshot(state: State<'_, AppState>) -> MemorySnapshot {
    let (running, pid) = {
        let snap = state.lsp.read().status();
        (state.lsp.read().is_running(), snap.pid)
    };
    let open_docs = state.store.read().list_documents().len();
    let (snapshot, _) = state.memguard.lock().evaluate_tick(running, pid, open_docs);
    snapshot
}

#[tauri::command]
fn set_memory_policy(state: State<'_, AppState>, policy: MemoryPolicy) -> MemoryPolicy {
    state.memguard.lock().set_policy(policy);
    policy
}

#[tauri::command]
fn trigger_eviction(state: State<'_, AppState>) -> usize {
    let active_id = *state.active_doc_id.read();
    let max_idle_ms = state.memguard.lock().policy().inactive_tab_evict_secs * 1000;
    let evicted = state
        .store
        .write()
        .evict_inactive_clean_docs(active_id, max_idle_ms);
    let count = evicted.len();
    if count > 0 {
        let lsp = state.lsp.read();
        if lsp.is_running() {
            for (_, path_opt) in &evicted {
                if let Some(p) = path_opt {
                    let _ = lsp.did_close(p);
                }
            }
        }
        state.memguard.lock().record_eviction(count);
    }
    count
}

#[derive(Debug, Clone, Serialize)]
pub struct DetectedMainClass {
    pub main_class: String,
    pub project_name: Option<String>,
    pub file_path: Option<String>,
}

#[tauri::command]
fn list_run_configs(state: State<'_, AppState>) -> Vec<RunConfiguration> {
    let root = state.workspace_root.read().clone();
    load_run_configs(&root)
}

#[tauri::command]
fn save_run_config(
    state: State<'_, AppState>,
    config: RunConfiguration,
) -> Result<Vec<RunConfiguration>, String> {
    let root = state.workspace_root.read().clone();
    upsert_run_config(&root, config).map_err(|e| e.to_string())
}

#[tauri::command]
fn delete_run_config(
    state: State<'_, AppState>,
    id: String,
) -> Result<Vec<RunConfiguration>, String> {
    let root = state.workspace_root.read().clone();
    remove_run_config(&root, &id).map_err(|e| e.to_string())
}

#[tauri::command]
fn detect_main_classes(state: State<'_, AppState>) -> Result<Vec<DetectedMainClass>, String> {
    let lsp = state.lsp.read();
    if !lsp.is_running() {
        return Ok(Vec::new());
    }
    let root = state.workspace_root.read().clone();
    let root_uri = path_to_file_uri(&root);
    let val = lsp
        .execute_command("vscode.java.resolveMainClass", vec![serde_json::json!(root_uri)])
        .map_err(|e| e.to_string())?;
    let Some(arr) = val.as_array() else {
        return Ok(Vec::new());
    };
    Ok(arr
        .iter()
        .filter_map(|item| {
            let main_class = item.get("mainClass")?.as_str()?.to_string();
            let project_name = item
                .get("projectName")
                .and_then(serde_json::Value::as_str)
                .map(ToOwned::to_owned);
            let file_path = item
                .get("filePath")
                .and_then(serde_json::Value::as_str)
                .map(ToOwned::to_owned);
            Some(DetectedMainClass {
                main_class,
                project_name,
                file_path,
            })
        })
        .collect())
}

fn run_configuration_inner(
    app: &AppHandle,
    state: &AppState,
    config_id_or_name: &str,
) -> Result<(String, String, u32), String> {
    let root = state.workspace_root.read().clone();
    let clean_root = PathBuf::from(clean_windows_path(&root));
    let configs = load_run_configs(&root);
    let mut cfg = configs
        .into_iter()
        .find(|c| c.id == config_id_or_name || c.name.eq_ignore_ascii_case(config_id_or_name))
        .ok_or_else(|| format!("Run configuration `{config_id_or_name}` not found"))?;

    let proj = load_project_config(&root);
    if let RunKind::MainClass {
        ref main_class,
        ref project_name,
        ref mut classpath,
    } = cfg.kind
    {
        if classpath.is_empty() && state.lsp.read().is_running() {
            if let Ok(resolved) = resolve_lsp_classpath(&*state.lsp.read(), main_class, project_name.as_deref()) {
                *classpath = resolved;
            }
        }
        let resolved_cp = resolve_project_classpath(&root, &proj, false);
        for jar in resolved_cp.runtime_jars {
            let jar_s = clean_windows_path(&jar);
            if !classpath.iter().any(|c| c == &jar_s) {
                classpath.push(jar_s);
            }
        }
    }

    let default_jdk = proj
        .jdk_path
        .or_else(|| discover_jdks().into_iter().next().map(|j| j.path));
    let out_app = app.clone();
    let exit_app = app.clone();
    let pid = state
        .runner
        .lock()
        .start(
            &clean_root,
            &cfg,
            default_jdk.as_deref(),
            move |ev| {
                let _ = out_app.emit("run:output", ev);
            },
            move |ev| {
                let _ = exit_app.emit("run:exited", ev);
            },
        )
        .map_err(|e| e.to_string())?;
    Ok((cfg.id, cfg.name, pid))
}

#[tauri::command]
fn run_configuration(
    app: AppHandle,
    state: State<'_, AppState>,
    config_id: String,
) -> Result<u32, String> {
    run_configuration_inner(&app, &state, &config_id).map(|(_, _, pid)| pid)
}

#[tauri::command]
fn stop_run_process(state: State<'_, AppState>) -> Result<bool, String> {
    state.runner.lock().stop().map_err(|e| e.to_string())
}

fn resolve_lsp_classpath(
    lsp: &dyn JavaLspBackend,
    main_class: &str,
    project_name: Option<&str>,
) -> Result<Vec<String>, String> {
    let val = lsp
        .execute_command(
            "vscode.java.resolveClasspath",
            vec![
                serde_json::json!(main_class),
                serde_json::json!(project_name.unwrap_or("")),
            ],
        )
        .map_err(|e| e.to_string())?;
    let mut entries = Vec::new();
    if let Some(arr) = val.as_array() {
        for idx in [0usize, 1usize] {
            if let Some(sub) = arr.get(idx).and_then(serde_json::Value::as_array) {
                for item in sub {
                    if let Some(s) = item.as_str() {
                        if !entries.iter().any(|e| e == s) {
                            entries.push(s.to_string());
                        }
                    }
                }
            }
        }
    }
    Ok(entries)
}

#[tauri::command]
async fn dap_start_debug(
    app: AppHandle,
    state: State<'_, AppState>,
    config_id: String,
) -> Result<DebugSessionState, String> {
    let workspace_root = Arc::clone(&state.workspace_root);
    let store = Arc::clone(&state.store);
    let lsp_arc = Arc::clone(&state.lsp);
    let memguard = Arc::clone(&state.memguard);
    let debug_arc = Arc::clone(&state.debug);
    let runner_arc = Arc::clone(&state.runner);

    tokio::task::spawn_blocking(move || {
        let root = workspace_root.read().clone();
        let clean_root = PathBuf::from(clean_windows_path(&root));
        let configs = load_run_configs(&root);
        let cfg = configs
            .into_iter()
            .find(|c| c.id == config_id)
            .ok_or_else(|| format!("Run configuration `{config_id}` not found"))?;

        let proj = load_project_config(&root);
        ensure_lsp_started_inner(&app, &workspace_root, &store, &lsp_arc, &memguard)?;

        let lsp = lsp_arc.read();
        let port_val = lsp
            .execute_command("vscode.java.startDebugSession", Vec::new())
            .map_err(|e| {
                let has_bundle =
                    discover_java_debug_jar(proj.java_debug_jar.as_deref(), proj.jdtls_home.as_deref())
                        .is_some();
                if !has_bundle {
                    format!("{e}. {}", java_debug_install_hint())
                } else {
                    format!("Failed to start java-debug session: {e}")
                }
            })?;
        let port = port_val
            .as_u64()
            .and_then(|p| u16::try_from(p).ok())
            .ok_or_else(|| format!("Invalid DAP port returned by JDT.LS: {port_val}"))?;

        let ev_app = app.clone();
        let on_event = move |ev: kava_dap::DebugEvent| {
            let _ = ev_app.emit("dap:event", ev);
        };

        match cfg.kind.clone() {
            RunKind::RemoteAttach { host, port: remote_port } => {
                debug_arc
                    .lock()
                    .connect_and_attach(port, &host, remote_port, on_event)
                    .map_err(|e| e.to_string())?;
            }
            RunKind::GradleTask { tasks } => {
                if tasks.is_empty() {
                    return Err("GradleTask requires at least one task".into());
                }
                let mut debug_cfg = cfg.clone();
                if !tasks.iter().any(|t| t == "--debug-jvm")
                    && !debug_cfg.program_args.iter().any(|a| a == "--debug-jvm")
                {
                    debug_cfg.program_args.push("--debug-jvm".to_string());
                }
                let default_jdk = proj
                    .jdk_path
                    .clone()
                    .or_else(|| discover_jdks().into_iter().next().map(|j| j.path));
                let _ = app.emit(
                    "dap:event",
                    kava_dap::DebugEvent::Output {
                        category: "console".to_string(),
                        output: format!(
                            "> Starting Gradle debug: {} --debug-jvm (waiting for JDWP 127.0.0.1:5005)...\n",
                            tasks.join(" ")
                        ),
                    },
                );
                let out_app = app.clone();
                let exit_app = app.clone();
                runner_arc
                    .lock()
                    .start(
                        &clean_root,
                        &debug_cfg,
                        default_jdk.as_deref(),
                        move |ev| {
                            let _ = out_app.emit(
                                "dap:event",
                                kava_dap::DebugEvent::Output {
                                    category: if ev.is_stderr { "stderr" } else { "stdout" }.to_string(),
                                    output: ev.chunk,
                                },
                            );
                        },
                        move |ev| {
                            let _ = exit_app.emit(
                                "dap:event",
                                kava_dap::DebugEvent::Output {
                                    category: "console".to_string(),
                                    output: format!(
                                        "\n[Gradle debug process exited with code {}]\n",
                                        ev.exit_code
                                    ),
                                },
                            );
                        },
                    )
                    .map_err(|e| e.to_string())?;

                let addr: std::net::SocketAddr = "127.0.0.1:5005"
                    .parse()
                    .map_err(|e| format!("Invalid JDWP address: {e}"))?;
                let deadline = std::time::Instant::now() + std::time::Duration::from_secs(120);
                loop {
                    if let Ok(stream) =
                        std::net::TcpStream::connect_timeout(&addr, std::time::Duration::from_millis(200))
                    {
                        drop(stream);
                        break;
                    }
                    if !runner_arc.lock().is_running() {
                        return Err(
                            "Gradle task exited before opening JDWP port 5005 (check Debug console output)."
                                .into(),
                        );
                    }
                    if std::time::Instant::now() >= deadline {
                        let _ = runner_arc.lock().stop();
                        return Err("Timed out waiting for Gradle JDWP port 5005.".into());
                    }
                    std::thread::sleep(std::time::Duration::from_millis(250));
                }

                debug_arc
                    .lock()
                    .connect_and_attach(port, "127.0.0.1", 5005, on_event)
                    .map_err(|e| e.to_string())?;
            }
            RunKind::MainClass {
                main_class,
                project_name,
                classpath,
            } => {
                if main_class.trim().is_empty() {
                    return Err("MainClass cannot be empty. Set Main Class in Configs (e.g. Main).".into());
                }
                let mut resolved_cp = if !classpath.is_empty() {
                    classpath
                } else {
                    resolve_lsp_classpath(&*lsp, &main_class, project_name.as_deref())
                        .unwrap_or_else(|_| vec![clean_windows_path(&root.join(".kava").join("classes"))])
                };
                let resolved_proj_cp = resolve_project_classpath(&root, &proj, false);
                for jar in resolved_proj_cp.runtime_jars {
                    let jar_s = clean_windows_path(&jar);
                    if !resolved_cp.iter().any(|c| c == &jar_s) {
                        resolved_cp.push(jar_s);
                    }
                }
                let cwd = cfg.working_dir.unwrap_or_else(|| root.clone());
                let launch_args = serde_json::json!({
                    "mainClass": main_class,
                    "projectName": project_name.unwrap_or_default(),
                    "classPaths": resolved_cp,
                    "args": cfg.program_args.join(" "),
                    "vmArgs": cfg.vm_options.join(" "),
                    "cwd": clean_windows_path(&cwd),
                    "env": cfg.env,
                    "console": "internalConsole"
                });
                debug_arc
                    .lock()
                    .connect_and_launch(port, launch_args, on_event)
                    .map_err(|e| e.to_string())?;
            }
            other => {
                return Err(format!(
                    "Debug mode currently supports MainClass, RemoteAttach, and GradleTask (got {other:?})"
                ));
            }
        }

        Ok(debug_arc.lock().status())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn dap_stop_debug(state: State<'_, AppState>) -> Result<DebugSessionState, String> {
    let debug = Arc::clone(&state.debug);
    let runner = Arc::clone(&state.runner);
    tauri::async_runtime::spawn_blocking(move || {
        debug.lock().stop().map_err(|e| e.to_string())?;
        if runner.lock().is_running() {
            let _ = runner.lock().stop();
        }
        Ok(debug.lock().status())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
fn dap_status(state: State<'_, AppState>) -> DebugSessionState {
    state.debug.lock().status()
}

#[tauri::command]
fn dap_set_breakpoints(
    state: State<'_, AppState>,
    path: String,
    breakpoints: Vec<BreakpointSpec>,
) -> Result<Vec<VerifiedBreakpoint>, String> {
    state
        .debug
        .lock()
        .set_breakpoints(PathBuf::from(path), breakpoints)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn dap_list_breakpoints(state: State<'_, AppState>) -> Vec<BreakpointSpec> {
    state.debug.lock().list_breakpoints()
}

#[tauri::command]
fn dap_continue(state: State<'_, AppState>, thread_id: u64) -> Result<(), String> {
    state
        .debug
        .lock()
        .continue_exec(thread_id)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn dap_pause(state: State<'_, AppState>, thread_id: u64) -> Result<(), String> {
    state.debug.lock().pause(thread_id).map_err(|e| e.to_string())
}

#[tauri::command]
fn dap_step_over(state: State<'_, AppState>, thread_id: u64) -> Result<(), String> {
    state
        .debug
        .lock()
        .step_over(thread_id)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn dap_step_into(state: State<'_, AppState>, thread_id: u64) -> Result<(), String> {
    state
        .debug
        .lock()
        .step_in(thread_id)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn dap_step_out(state: State<'_, AppState>, thread_id: u64) -> Result<(), String> {
    state
        .debug
        .lock()
        .step_out(thread_id)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn dap_threads(state: State<'_, AppState>) -> Result<Vec<DebugThread>, String> {
    state.debug.lock().threads().map_err(|e| e.to_string())
}

#[tauri::command]
fn dap_stack_trace(state: State<'_, AppState>, thread_id: u64) -> Result<Vec<StackFrame>, String> {
    state
        .debug
        .lock()
        .stack_trace(thread_id)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn dap_scopes(state: State<'_, AppState>, frame_id: u64) -> Result<Vec<Scope>, String> {
    state.debug.lock().scopes(frame_id).map_err(|e| e.to_string())
}

#[tauri::command]
fn dap_variables(
    state: State<'_, AppState>,
    variables_reference: u64,
) -> Result<Vec<Variable>, String> {
    state
        .debug
        .lock()
        .variables(variables_reference)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn dap_evaluate(
    state: State<'_, AppState>,
    expression: String,
    frame_id: Option<u64>,
) -> Result<EvaluateResult, String> {
    state
        .debug
        .lock()
        .evaluate(&expression, frame_id)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn dap_hot_code_replace(state: State<'_, AppState>) -> Result<HcrResult, String> {
    let lsp = state.lsp.read();
    if lsp.is_running() {
        let _ = lsp.execute_command("vscode.java.buildWorkspace", vec![serde_json::json!(false)]);
    }
    state
        .debug
        .lock()
        .hot_code_replace()
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn git_status(state: State<'_, AppState>) -> GitStatus {
    let root = state.workspace_root.read().clone();
    exec_git_status(&root)
}

#[tauri::command]
fn git_diff(
    state: State<'_, AppState>,
    path: String,
    staged: bool,
) -> Result<GitDiffResult, String> {
    let root = state.workspace_root.read().clone();
    exec_git_diff(&root, &path, staged).map_err(|e| e.to_string())
}

#[tauri::command]
fn git_stage(state: State<'_, AppState>, paths: Vec<String>) -> Result<(), String> {
    let root = state.workspace_root.read().clone();
    exec_git_stage(&root, &paths).map_err(|e| e.to_string())
}

#[tauri::command]
fn git_unstage(state: State<'_, AppState>, paths: Vec<String>) -> Result<(), String> {
    let root = state.workspace_root.read().clone();
    exec_git_unstage(&root, &paths).map_err(|e| e.to_string())
}

#[tauri::command]
fn git_commit(state: State<'_, AppState>, message: String) -> Result<String, String> {
    let root = state.workspace_root.read().clone();
    exec_git_commit(&root, &message).map_err(|e| e.to_string())
}

#[tauri::command]
fn git_push(
    state: State<'_, AppState>,
    remote: Option<String>,
    branch: Option<String>,
) -> Result<String, String> {
    let root = state.workspace_root.read().clone();
    exec_git_push(&root, remote.as_deref(), branch.as_deref()).map_err(|e| e.to_string())
}

pub fn run() {
    tauri::Builder::default()
        .manage(AppState::default())
        .setup(|app| {
            let app_handle = app.handle().clone();
            let state = app.state::<AppState>();
            let workspace_root = Arc::clone(&state.workspace_root);
            let workspace_open = Arc::clone(&state.workspace_open);
            let store = Arc::clone(&state.store);
            let lsp = Arc::clone(&state.lsp);
            let memguard = Arc::clone(&state.memguard);
            let cfg = Arc::clone(&state.mcp_config);

            let emit_handle = app_handle.clone();
            let store_for_cb = Arc::clone(&store);
            let lsp_for_cb = Arc::clone(&lsp);
            let guard_for_cb = Arc::clone(&memguard);
            let on_doc_changed: DocChangedCallback = Arc::new(move |doc_id, version| {
                let _ = emit_handle.emit(
                    "editor:document-changed",
                    DocChangedEvent { doc_id, version },
                );
                let doc_snap = {
                    let s = store_for_cb.read();
                    s.get(doc_id)
                        .and_then(|d| d.path().map(|p| (p.clone(), d.rope().to_string())))
                };
                if let Some((path, text)) = doc_snap {
                    let lsp_read = lsp_for_cb.read();
                    if lsp_read.is_running() {
                        let _ = lsp_read.did_change(&path, version, &text);
                        guard_for_cb.lock().touch_lsp();
                    }
                }
            });

            let diag_emit = app_handle.clone();
            lsp.read().set_diagnostics_listener(Arc::new(move |path| {
                let _ = diag_emit.emit(
                    "lsp:diagnostics-updated",
                    path.to_string_lossy().into_owned(),
                );
            }));

            let host = Arc::new(TauriWorkspaceHost {
                app: app_handle.clone(),
                workspace_root: Arc::clone(&workspace_root),
                workspace_open,
            });
            let dispatcher =
                McpDispatcher::with_host(workspace_root, store, lsp, cfg, on_doc_changed, host);
            *state.mcp_dispatcher.lock() = Some(dispatcher.clone());

            let rt_handle = app_handle.clone();
            std::thread::Builder::new()
                .name("kava-mcp-server".to_string())
                .spawn(move || {
                    let rt = tokio::runtime::Runtime::new().expect("tokio runtime");
                    rt.block_on(async move {
                        if let Ok(handle) = start_http_server(dispatcher).await {
                            let st = rt_handle.state::<AppState>();
                            *st.mcp_addr.write() = Some(handle.addr);
                            let status = mcp_status_snapshot(&st);
                            *st.mcp_handle.lock() = Some(handle);
                            let _ = rt_handle.emit("mcp:status-changed", status);
                            std::future::pending::<()>().await;
                        }
                    });
                })?;

            let wd_handle = app_handle.clone();
            std::thread::Builder::new()
                .name("kava-memguard-watchdog".to_string())
                .spawn(move || loop {
                    std::thread::sleep(std::time::Duration::from_secs(10));
                    let st = wd_handle.state::<AppState>();
                    let (running, pid) = {
                        let lsp_read = st.lsp.read();
                        (lsp_read.is_running(), lsp_read.status().pid)
                    };
                    let open_docs = st.store.read().list_documents().len();
                    let (snapshot, actions) = st.memguard.lock().evaluate_tick(running, pid, open_docs);

                    for action in actions {
                        match action {
                            WatchdogAction::HibernateLsp => {
                                if st.lsp.write().hibernate().is_ok() {
                                    let _ = wd_handle.emit("lsp:status-changed", st.lsp.read().status());
                                    let _ = wd_handle.emit(
                                        "memguard:alert",
                                        MemguardAlertEvent {
                                            message: "Java LSP hibernated after inactivity.".into(),
                                        },
                                    );
                                }
                            }
                            WatchdogAction::RestartLsp { rss_mb, limit_mb } => {
                                let root = st.workspace_root.read().clone();
                                let res = st.lsp.write().restart(&root);
                                let _ = wd_handle.emit("lsp:status-changed", st.lsp.read().status());
                                if res.is_ok() {
                                    sync_open_docs_to_lsp(&st);
                                }
                                let _ = wd_handle.emit(
                                    "memguard:alert",
                                    MemguardAlertEvent {
                                        message: format!(
                                            "Java LSP restarted (RSS {rss_mb} MiB > limit {limit_mb} MiB)."
                                        ),
                                    },
                                );
                            }
                            WatchdogAction::StopGradleDaemon => {
                                let root = st.workspace_root.read().clone();
                                let _ = stop_gradle_daemon(&root);
                            }
                            WatchdogAction::EvictInactiveDocs { max_idle_ms } => {
                                let active_id = *st.active_doc_id.read();
                                let evicted = st
                                    .store
                                    .write()
                                    .evict_inactive_clean_docs(active_id, max_idle_ms);
                                if !evicted.is_empty() {
                                    let lsp_read = st.lsp.read();
                                    if lsp_read.is_running() {
                                        for (_, path_opt) in &evicted {
                                            if let Some(p) = path_opt {
                                                let _ = lsp_read.did_close(p);
                                            }
                                        }
                                    }
                                    st.memguard.lock().record_eviction(evicted.len());
                                }
                            }
                        }
                    }

                    let _ = wd_handle.emit("memguard:status", snapshot);
                })?;

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            create_project,
            open_workspace,
            close_workspace,
            list_recent_projects,
            remove_recent_project,
            rename_project,
            clone_project,
            delete_project_from_disk,
            reveal_in_explorer,
            pick_folder_dialog,
            list_external_generators,
            list_themes,
            save_theme,
            delete_theme,
            import_theme_dialog,
            export_theme_dialog,
            exit_app,
            list_directory,
            read_media_file,
            open_file,
            open_jar_class,
            close_file,
            save_file,
            get_viewport,
            apply_user_edit,
            undo_document,
            redo_document,
            get_edit_history,
            get_author_marks,
            dismiss_author_marks,
            format_json_document,
            get_java_outline,
            get_mcp_status,
            set_mcp_enabled,
            set_agent_edit_mode,
            list_pending_edits,
            approve_pending_edit,
            reject_pending_edit,
            terminal_spawn,
            terminal_write,
            terminal_resize,
            terminal_close,
            resolve_stacktrace,
            lsp_status,
            lsp_start,
            lsp_hibernate,
            lsp_restart,
            list_jdks,
            get_project_config,
            set_project_config,
            detect_project_thumbnail_cmd,
            resolve_project_thumbnail,
            set_project_thumbnail_from_file,
            lsp_completion,
            lsp_resolve_completion,
            lsp_hover,
            lsp_goto_definition,
            lsp_goto_implementation,
            lsp_find_references,
            lsp_type_hierarchy,
            lsp_workspace_symbols,
            lsp_code_actions,
            lsp_rename,
            lsp_format_document,
            lsp_organize_imports,
            lsp_inlay_hints,
            lsp_diagnostics,
            lsp_class_file_contents,
            list_project_jars,
            list_jar_entries,
            get_classpath_summary,
            lsp_sync_project_config,
            lsp_clean_workspace,
            detect_lombok_jar,
            stop_gradle_daemon_cmd,
            pick_files_dialog,
            pick_directory_dialog,
            detect_build_system,
            inspect_gradle_project,
            run_build_task,
            start_build_task,
            stop_build_task,
            get_memory_snapshot,
            set_memory_policy,
            trigger_eviction,
            list_run_configs,
            save_run_config,
            delete_run_config,
            detect_main_classes,
            run_configuration,
            stop_run_process,
            dap_start_debug,
            dap_stop_debug,
            dap_status,
            dap_set_breakpoints,
            dap_list_breakpoints,
            dap_continue,
            dap_pause,
            dap_step_over,
            dap_step_into,
            dap_step_out,
            dap_threads,
            dap_stack_trace,
            dap_scopes,
            dap_variables,
            dap_evaluate,
            dap_hot_code_replace,
            git_status,
            git_diff,
            git_stage,
            git_unstage,
            git_commit,
            git_push
        ])
        .run(tauri::generate_context!())
        .expect("error while running KavaIDE");
}

#[cfg(test)]
mod project_scaffold_tests {
    use super::*;
    use tempfile::TempDir;

    fn base_opts(parent: &Path, name: &str, kind: ProjectTemplateKind) -> CreateProjectOptions {
        CreateProjectOptions {
            parent_dir: parent.to_string_lossy().into_owned(),
            name: name.to_string(),
            kind,
            create_git: false,
            add_sample_code: true,
            jdk_path: None,
            java_version: Some(21),
            group_id: None,
            artifact_id: None,
            version: None,
            package_name: None,
            gradle_dsl: None,
            memory_profile: None,
        }
    }

    #[test]
    fn empty_project_creates_only_gitignore() {
        let tmp = TempDir::new().unwrap();
        let dir = scaffold_project(&base_opts(tmp.path(), "blank-proj", ProjectTemplateKind::Empty))
            .unwrap();
        assert!(dir.join(".gitignore").is_file());
        assert!(!dir.join("src").exists());
        assert!(load_run_configs(&dir).is_empty());
    }

    #[test]
    fn plain_project_sample_code_git_and_config() {
        let tmp = TempDir::new().unwrap();
        let mut opts = base_opts(tmp.path(), "PlainApp", ProjectTemplateKind::Plain);
        opts.create_git = true;
        opts.memory_profile = Some(MemoryProfile::Light);
        opts.jdk_path = Some("C:\\jdk-21".into());

        let dir = scaffold_project(&opts).unwrap();
        let main_java = std::fs::read_to_string(dir.join("src/Main.java")).unwrap();
        assert!(main_java.contains("Hello from PlainApp!"));
        assert!(dir.join(".git").is_dir());

        let cfg = load_project_config(&dir);
        assert_eq!(cfg.memory_profile, MemoryProfile::Light);
        assert_eq!(cfg.jdk_path, Some(PathBuf::from("C:\\jdk-21")));

        let runs = load_run_configs(&dir);
        assert_eq!(runs.len(), 1);
        assert!(matches!(
            &runs[0].kind,
            RunKind::MainClass { main_class, .. } if main_class == "Main"
        ));
    }

    #[test]
    fn plain_project_without_sample_code_skips_main_and_run_config() {
        let tmp = TempDir::new().unwrap();
        let mut opts = base_opts(tmp.path(), "NoSample", ProjectTemplateKind::Plain);
        opts.add_sample_code = false;

        let dir = scaffold_project(&opts).unwrap();
        assert!(dir.join("src").is_dir());
        assert!(!dir.join("src/Main.java").exists());
        assert!(load_run_configs(&dir).is_empty());
    }

    #[test]
    fn maven_project_generates_pom_and_packaged_main() {
        let tmp = TempDir::new().unwrap();
        let mut opts = base_opts(tmp.path(), "DemoSvc", ProjectTemplateKind::Maven);
        opts.group_id = Some("org.acme".into());
        opts.artifact_id = Some("demo-svc".into());
        opts.version = Some("2.0.0".into());
        opts.java_version = Some(17);

        let dir = scaffold_project(&opts).unwrap();
        let pom = std::fs::read_to_string(dir.join("pom.xml")).unwrap();
        assert!(pom.contains("<groupId>org.acme</groupId>"));
        assert!(pom.contains("<artifactId>demo-svc</artifactId>"));
        assert!(pom.contains("<version>2.0.0</version>"));
        assert!(pom.contains("<maven.compiler.source>17</maven.compiler.source>"));

        let main_java =
            std::fs::read_to_string(dir.join("src/main/java/org/acme/Main.java")).unwrap();
        assert!(main_java.starts_with("package org.acme;"));

        let runs = load_run_configs(&dir);
        assert!(matches!(
            &runs[0].kind,
            RunKind::MainClass { main_class, .. } if main_class == "org.acme.Main"
        ));
    }

    #[test]
    fn gradle_groovy_and_kotlin_dsl_generate_expected_files() {
        let tmp = TempDir::new().unwrap();

        let mut groovy = base_opts(tmp.path(), "GradleGroovy", ProjectTemplateKind::Gradle);
        groovy.gradle_dsl = Some("groovy".into());
        groovy.java_version = Some(21);
        let g_dir = scaffold_project(&groovy).unwrap();
        assert!(g_dir.join("settings.gradle").is_file());
        let g_build = std::fs::read_to_string(g_dir.join("build.gradle")).unwrap();
        assert!(g_build.contains("JavaLanguageVersion.of(21)"));

        let mut kotlin = base_opts(tmp.path(), "GradleKotlin", ProjectTemplateKind::Gradle);
        kotlin.gradle_dsl = Some("kotlin".into());
        kotlin.java_version = Some(25);
        kotlin.group_id = Some("dev.kava".into());
        let k_dir = scaffold_project(&kotlin).unwrap();
        assert!(k_dir.join("settings.gradle.kts").is_file());
        let k_build = std::fs::read_to_string(k_dir.join("build.gradle.kts")).unwrap();
        assert!(k_build.contains("JavaLanguageVersion.of(25)"));
        assert!(k_build.contains("mainClass.set(\"dev.kava.Main\")"));
    }

    #[test]
    fn invalid_inputs_return_errors() {
        let tmp = TempDir::new().unwrap();
        assert!(scaffold_project(&base_opts(tmp.path(), "bad/name", ProjectTemplateKind::Plain)).is_err());
        assert!(scaffold_project(&base_opts(&tmp.path().join("missing"), "App", ProjectTemplateKind::Plain)).is_err());

        std::fs::create_dir_all(tmp.path().join("Already")).unwrap();
        assert!(scaffold_project(&base_opts(tmp.path(), "Already", ProjectTemplateKind::Plain)).is_err());
    }

    #[test]
    fn custom_namespace_places_main_under_package_path() {
        let tmp = TempDir::new().unwrap();
        let mut opts = base_opts(tmp.path(), "MyApp", ProjectTemplateKind::Maven);
        opts.group_id = Some("new.project".into());
        opts.package_name = Some("new.project.myapp".into());

        let dir = scaffold_project(&opts).unwrap();
        let main_java =
            std::fs::read_to_string(dir.join("src/main/java/new/project/myapp/Main.java"))
                .unwrap();
        assert!(main_java.starts_with("package new.project.myapp;"));

        let runs = load_run_configs(&dir);
        assert!(matches!(
            &runs[0].kind,
            RunKind::MainClass { main_class, .. } if main_class == "new.project.myapp.Main"
        ));
    }

    #[test]
    fn rename_project_dir_moves_folder_and_rejects_conflict() {
        let tmp = TempDir::new().unwrap();
        let src = scaffold_project(&base_opts(tmp.path(), "OrigProj", ProjectTemplateKind::Plain))
            .unwrap();
        let renamed = rename_project_dir(&src, "RenamedProj").unwrap();
        assert!(!src.exists());
        assert!(renamed.join("src/Main.java").is_file());

        assert!(rename_project_dir(&renamed, "bad/name").is_err());

        std::fs::create_dir_all(tmp.path().join("Collision")).unwrap();
        assert!(rename_project_dir(&renamed, "Collision").is_err());
    }

    #[test]
    fn clone_project_dir_copies_files_and_skips_kava_cache() {
        let tmp = TempDir::new().unwrap();
        let src = scaffold_project(&base_opts(tmp.path(), "CloneSrc", ProjectTemplateKind::Plain))
            .unwrap();
        std::fs::create_dir_all(src.join(".kava/jdtls-workspace")).unwrap();
        std::fs::write(src.join(".kava/jdtls-workspace/cache.dat"), b"cached").unwrap();

        let cloned = clone_project_dir(&src, "CloneDst").unwrap();
        assert!(cloned.join("src/Main.java").is_file());
        assert!(!cloned.join(".kava").exists());
        assert!(clone_project_dir(&src, "CloneDst").is_err());
    }

    #[test]
    fn delete_project_dir_removes_tree_from_disk() {
        let tmp = TempDir::new().unwrap();
        let dir = scaffold_project(&base_opts(tmp.path(), "ToDelete", ProjectTemplateKind::Plain))
            .unwrap();
        assert!(dir.exists());
        delete_project_dir(&dir).unwrap();
        assert!(!dir.exists());
        delete_project_dir(&dir).unwrap();
    }

    #[test]
    fn read_external_generator_xmls_filters_only_xml() {
        let tmp = TempDir::new().unwrap();
        std::fs::write(
            tmp.path().join("spring.xml"),
            "<generator id=\"spring\" name=\"Spring\" baseKind=\"Maven\" />",
        )
        .unwrap();
        std::fs::write(tmp.path().join("readme.txt"), "ignore").unwrap();

        let xmls = read_external_generator_xmls_in(tmp.path()).unwrap();
        assert_eq!(xmls.len(), 1);
        assert!(xmls[0].contains("id=\"spring\""));
        assert!(read_external_generator_xmls_in(&tmp.path().join("missing")).unwrap().is_empty());
    }
}
