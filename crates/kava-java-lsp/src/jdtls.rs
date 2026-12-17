use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, Arc};
use std::time::Duration;

use anyhow::{anyhow, Context};
use parking_lot::{Mutex, RwLock};
use serde_json::{json, Value};

use crate::jdk::{
    discover_java_debug_jar, discover_jdtls, discover_jdks, find_equinox_launcher,
    java_executable_name, jdtls_install_hint, load_project_config,
};
use crate::uri::{file_uri_to_path, path_to_file_uri};
use crate::{
    BuildSystem, CodeActionItem, CompletionItem, Diagnostic, DiagnosticSeverity, HoverInfo,
    InlayHintItem, JavaLspBackend, JdkInstallation, Location, LspState, LspStatusSnapshot,
    Position, ProjectConfig, Range, TextEdit, TypeHierarchyDirection, TypeHierarchyItem,
    TypeHierarchyResult, WorkspaceEdit, WorkspaceSymbol,
};

const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);
const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(2);

struct LspRuntime {
    child: Child,
    pid: u32,
    writer_tx: mpsc::Sender<Value>,
    pending: Arc<Mutex<HashMap<u64, mpsc::Sender<Value>>>>,
    jdk_used: String,
}

/// Eclipse JDT.LS backend over JSON-RPC stdio; starts lazily on demand to preserve RAM.
pub struct JdtLsBackend {
    state: RwLock<LspState>,
    last_error: RwLock<Option<String>>,
    workspace_root: RwLock<Option<PathBuf>>,
    runtime: Mutex<Option<LspRuntime>>,
    diagnostics: Arc<RwLock<HashMap<PathBuf, Vec<Diagnostic>>>>,
    raw_diagnostics: Arc<RwLock<HashMap<PathBuf, Vec<Value>>>>,
    diagnostics_listener: Arc<Mutex<Option<Arc<dyn Fn(PathBuf) + Send + Sync>>>>,
    last_referenced_libs: Mutex<Option<Vec<String>>>,
    latest_settings: Arc<RwLock<Value>>,
    next_id: AtomicU64,
}

impl Default for JdtLsBackend {
    fn default() -> Self {
        Self::new()
    }
}

impl JdtLsBackend {
    pub fn new() -> Self {
        Self {
            state: RwLock::new(LspState::Stopped),
            last_error: RwLock::new(None),
            workspace_root: RwLock::new(None),
            runtime: Mutex::new(None),
            diagnostics: Arc::new(RwLock::new(HashMap::new())),
            raw_diagnostics: Arc::new(RwLock::new(HashMap::new())),
            diagnostics_listener: Arc::new(Mutex::new(None)),
            last_referenced_libs: Mutex::new(None),
            latest_settings: Arc::new(RwLock::new(Value::Null)),
            next_id: AtomicU64::new(1),
        }
    }

    fn send_request(&self, method: &str, params: Value) -> anyhow::Result<Value> {
        self.send_request_with_timeout(method, params, REQUEST_TIMEOUT)
    }

    fn send_request_with_timeout(
        &self,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> anyhow::Result<Value> {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (resp_tx, resp_rx) = mpsc::channel();

        let pending = {
            let guard = self.runtime.lock();
            let rt = guard
                .as_ref()
                .ok_or_else(|| anyhow!("JDT.LS is not running"))?;
            rt.pending.lock().insert(id, resp_tx);
            let msg = json!({
                "jsonrpc": "2.0",
                "id": id,
                "method": method,
                "params": params,
            });
            if rt.writer_tx.send(msg).is_err() {
                rt.pending.lock().remove(&id);
                return Err(anyhow!("JDT.LS stdin channel closed"));
            }
            Arc::clone(&rt.pending)
        };

        let response = match resp_rx.recv_timeout(timeout) {
            Ok(val) => val,
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                pending.lock().remove(&id);
                return Err(anyhow!("LSP connection closed during `{method}`"));
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {
                pending.lock().remove(&id);
                return Err(anyhow!("LSP request `{method}` timed out"));
            }
        };

        if let Some(err) = response.get("error") {
            let msg = err
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("unknown LSP error");
            return Err(anyhow!("LSP `{method}` error: {msg}"));
        }

        Ok(response.get("result").cloned().unwrap_or(Value::Null))
    }

    fn send_notification(&self, method: &str, params: Value) -> anyhow::Result<()> {
        let guard = self.runtime.lock();
        let Some(rt) = guard.as_ref() else {
            return Ok(());
        };
        let msg = json!({
            "jsonrpc": "2.0",
            "method": method,
            "params": params,
        });
        rt.writer_tx
            .send(msg)
            .map_err(|_| anyhow!("JDT.LS stdin channel closed"))
    }
}

impl JavaLspBackend for JdtLsBackend {
    fn backend_id(&self) -> &'static str {
        "eclipse-jdtls"
    }

    fn status(&self) -> LspStatusSnapshot {
        let state = *self.state.read();
        let last_error = self.last_error.read().clone();
        let workspace_root = self.workspace_root.read().clone();
        let (pid, jdk_used) = {
            let guard = self.runtime.lock();
            match guard.as_ref() {
                Some(rt) => (Some(rt.pid), Some(rt.jdk_used.clone())),
                None => (None, None),
            }
        };
        LspStatusSnapshot {
            backend_id: self.backend_id().to_string(),
            state,
            pid,
            workspace_root,
            jdk_used,
            last_error,
        }
    }

    fn is_running(&self) -> bool {
        *self.state.read() == LspState::Running
    }

    fn start(&mut self, workspace_root: &Path) -> anyhow::Result<()> {
        let canonical_root = strip_unc_prefix(
            &std::fs::canonicalize(workspace_root).unwrap_or_else(|_| workspace_root.to_path_buf()),
        );
        *self.workspace_root.write() = Some(canonical_root.clone());

        if *self.state.read() == LspState::Running {
            return Ok(());
        }

        *self.state.write() = LspState::Starting;
        *self.last_error.write() = None;

        let cfg = load_project_config(&canonical_root);
        let jdks = discover_jdks();
        let selected_jdk = if let Some(ref custom) = cfg.jdk_path {
            custom.clone()
        } else {
            jdks.iter()
                .find(|j| j.major_version >= 21)
                .or_else(|| jdks.first())
                .map(|j| j.path.clone())
                .ok_or_else(|| {
                    let msg = "No JDK installation found in JAVA_HOME or standard paths.".to_string();
                    *self.state.write() = LspState::Error;
                    *self.last_error.write() = Some(msg.clone());
                    anyhow!(msg)
                })?
        };

        let java_bin = selected_jdk.join("bin").join(java_executable_name());
        if !java_bin.is_file() {
            let msg = format!("Java executable missing at {}", java_bin.display());
            *self.state.write() = LspState::Error;
            *self.last_error.write() = Some(msg.clone());
            return Err(anyhow!(msg));
        }

        let jdtls_home = discover_jdtls(cfg.jdtls_home.as_deref()).ok_or_else(|| {
            let msg = jdtls_install_hint();
            *self.state.write() = LspState::Error;
            *self.last_error.write() = Some(msg.clone());
            anyhow!(msg)
        })?;

        let launcher_jar = find_equinox_launcher(&jdtls_home).ok_or_else(|| {
            let msg = format!("Equinox launcher jar missing under {}", jdtls_home.display());
            *self.state.write() = LspState::Error;
            *self.last_error.write() = Some(msg.clone());
            anyhow!(msg)
        })?;

        let config_dir = jdtls_home.join(if cfg!(windows) {
            "config_win"
        } else {
            "config_linux"
        });
        let data_dir = resolve_jdtls_data_dir(&jdtls_home, &canonical_root);
        let _ = std::fs::create_dir_all(&data_dir);

        let java_settings = build_jdtls_settings(&canonical_root, &cfg, &jdks);
        *self.latest_settings.write() = java_settings.clone();

        let mut cmd = Command::new(&java_bin);
        for arg in cfg.memory_profile.jvm_args() {
            cmd.arg(arg);
        }
        cmd.arg("-Declipse.application=org.eclipse.jdt.ls.core.id1")
            .arg("-Dosgi.bundles.defaultStartLevel=4")
            .arg("-Declipse.product=org.eclipse.jdt.ls.core.product")
            .arg("-Dlog.level=WARN")
            .arg("--add-modules=ALL-SYSTEM")
            .arg("--add-opens")
            .arg("java.base/java.util=ALL-UNNAMED")
            .arg("--add-opens")
            .arg("java.base/java.lang=ALL-UNNAMED");

        if let Some(ref lombok) = cfg.lombok_jar {
            if lombok.is_file() {
                cmd.arg(format!("-javaagent:{}", lombok.display()));
            }
        }

        cmd.arg("-jar")
            .arg(&launcher_jar)
            .arg("-configuration")
            .arg(&config_dir)
            .arg("-data")
            .arg(&data_dir)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());

        let mut child = cmd.spawn().map_err(|e| {
            let msg = format!("Failed to spawn JDT.LS: {e}");
            *self.state.write() = LspState::Error;
            *self.last_error.write() = Some(msg.clone());
            anyhow!(msg)
        })?;

        let pid = child.id();
        let mut stdin = child
            .stdin
            .take()
            .context("JDT.LS stdin handle unavailable")?;
        let stdout = child
            .stdout
            .take()
            .context("JDT.LS stdout handle unavailable")?;

        let (writer_tx, writer_rx) = mpsc::channel::<Value>();
        std::thread::Builder::new()
            .name("jdtls-writer".to_string())
            .spawn(move || {
                while let Ok(msg) = writer_rx.recv() {
                    let frame = encode_lsp_frame(&msg);
                    if stdin.write_all(&frame).is_err() || stdin.flush().is_err() {
                        break;
                    }
                }
            })?;

        let pending = Arc::new(Mutex::new(HashMap::<u64, mpsc::Sender<Value>>::new()));
        let pending_reader = Arc::clone(&pending);
        let diags_reader = Arc::clone(&self.diagnostics);
        let raw_diags_reader = Arc::clone(&self.raw_diagnostics);
        let diags_listener = Arc::clone(&self.diagnostics_listener);
        let settings_reader = Arc::clone(&self.latest_settings);
        let writer_tx_reader = writer_tx.clone();

        std::thread::Builder::new()
            .name("jdtls-reader".to_string())
            .spawn(move || {
                let mut reader = BufReader::new(stdout);
                while let Ok(Some(msg)) = read_lsp_frame(&mut reader) {
                    let has_id = msg.get("id").is_some() && !msg.get("id").unwrap().is_null();
                    let method = msg.get("method").and_then(Value::as_str);

                    if has_id && method.is_some() {
                        let req_id = msg.get("id").cloned().unwrap_or(Value::Null);
                        let result = match method.unwrap_or_default() {
                            "workspace/configuration" => {
                                let cur_settings = settings_reader.read().clone();
                                resolve_workspace_configuration(&cur_settings, msg.get("params"))
                            }
                            "workspace/applyEdit" => json!({ "applied": false }),
                            _ => Value::Null,
                        };
                        let _ = writer_tx_reader.send(json!({
                            "jsonrpc": "2.0",
                            "id": req_id,
                            "result": result,
                        }));
                    } else if let Some(id) = msg.get("id").and_then(Value::as_u64) {
                        if let Some(tx) = pending_reader.lock().remove(&id) {
                            let _ = tx.send(msg);
                        }
                    } else if method == Some("textDocument/publishDiagnostics") {
                        if let Some(params) = msg.get("params") {
                            if let Some(path) =
                                update_diagnostics_cache(&diags_reader, &raw_diags_reader, params)
                            {
                                if let Some(cb) = diags_listener.lock().clone() {
                                    cb(path);
                                }
                            }
                        }
                    }
                }
                pending_reader.lock().clear();
            })?;

        let jdk_label = selected_jdk
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| selected_jdk.display().to_string());

        *self.runtime.lock() = Some(LspRuntime {
            child,
            pid,
            writer_tx,
            pending,
            jdk_used: jdk_label,
        });

        let bundles: Vec<String> = discover_java_debug_jar(
            cfg.java_debug_jar.as_deref(),
            Some(&jdtls_home),
        )
        .map(|p| vec![p.to_string_lossy().into_owned()])
        .unwrap_or_default();

        let root_uri = path_to_file_uri(&canonical_root);
        let init_params = json!({
            "processId": std::process::id(),
            "rootUri": root_uri,
            "workspaceFolders": [{
                "uri": root_uri,
                "name": canonical_root.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| "workspace".into())
            }],
            "capabilities": {
                "textDocument": {
                    "synchronization": { "didSave": true },
                    "completion": {
                        "completionItem": {
                            "snippetSupport": false,
                            "documentationFormat": ["markdown", "plaintext"],
                            "resolveSupport": {
                                "properties": ["documentation", "detail", "additionalTextEdits"]
                            }
                        }
                    },
                    "hover": { "contentFormat": ["markdown", "plaintext"] },
                    "codeAction": { "codeActionLiteralSupport": { "codeActionKind": { "valueSet": ["quickfix", "refactor", "source", "source.organizeImports"] } } },
                    "inlayHint": {},
                    "publishDiagnostics": {}
                },
                "workspace": {
                    "configuration": true,
                    "didChangeConfiguration": { "dynamicRegistration": false },
                    "symbol": {},
                    "applyEdit": true
                }
            },
            "initializationOptions": {
                "bundles": bundles,
                "settings": java_settings,
                "extendedClientCapabilities": {
                    "classFileContentsSupport": true
                }
            }
        });

        if let Err(err) = self.send_request("initialize", init_params) {
            let _ = self.hibernate();
            *self.state.write() = LspState::Error;
            *self.last_error.write() = Some(err.to_string());
            return Err(err);
        }

        let _ = self.send_notification("initialized", json!({}));
        *self.last_referenced_libs.lock() = Some(build_referenced_libraries_with_config(&canonical_root, &cfg));
        *self.state.write() = LspState::Running;
        Ok(())
    }

    fn hibernate(&mut self) -> anyhow::Result<()> {
        let _ = self.send_request_with_timeout("shutdown", Value::Null, SHUTDOWN_TIMEOUT);
        let _ = self.send_notification("exit", Value::Null);

        if let Some(mut rt) = self.runtime.lock().take() {
            let _ = rt.child.kill();
            let _ = rt.child.wait();
        }
        self.diagnostics.write().clear();
        self.raw_diagnostics.write().clear();
        *self.last_referenced_libs.lock() = None;
        *self.state.write() = LspState::Hibernated;
        Ok(())
    }

    fn restart(&mut self, workspace_root: &Path) -> anyhow::Result<()> {
        let _ = self.hibernate();
        self.start(workspace_root)
    }

    fn did_open(&self, path: &Path, language_id: &str, version: u64, text: &str) -> anyhow::Result<()> {
        self.send_notification(
            "textDocument/didOpen",
            json!({
                "textDocument": {
                    "uri": path_to_file_uri(path),
                    "languageId": language_id,
                    "version": version,
                    "text": text
                }
            }),
        )
    }

    fn did_change(&self, path: &Path, version: u64, text: &str) -> anyhow::Result<()> {
        self.send_notification(
            "textDocument/didChange",
            json!({
                "textDocument": {
                    "uri": path_to_file_uri(path),
                    "version": version
                },
                "contentChanges": [{ "text": text }]
            }),
        )
    }

    fn did_save(&self, path: &Path) -> anyhow::Result<()> {
        self.send_notification(
            "textDocument/didSave",
            json!({
                "textDocument": { "uri": path_to_file_uri(path) }
            }),
        )
    }

    fn did_close(&self, path: &Path) -> anyhow::Result<()> {
        self.diagnostics.write().remove(path);
        self.raw_diagnostics.write().remove(path);
        self.send_notification(
            "textDocument/didClose",
            json!({
                "textDocument": { "uri": path_to_file_uri(path) }
            }),
        )
    }

    fn sync_referenced_libraries(&self, workspace_root: &Path) -> anyhow::Result<bool> {
        if !self.is_running() {
            return Ok(false);
        }
        let cfg = load_project_config(workspace_root);
        let libs = build_referenced_libraries_with_config(workspace_root, &cfg);
        {
            let mut guard = self.last_referenced_libs.lock();
            if guard.as_ref() == Some(&libs) {
                return Ok(false);
            }
            *guard = Some(libs);
        }
        self.sync_project_config(workspace_root, &cfg)
    }

    fn sync_project_config(
        &self,
        workspace_root: &Path,
        cfg: &ProjectConfig,
    ) -> anyhow::Result<bool> {
        if !self.is_running() {
            return Ok(false);
        }
        let jdks = discover_jdks();
        let settings = build_jdtls_settings(workspace_root, cfg, &jdks);
        *self.latest_settings.write() = settings.clone();
        *self.last_referenced_libs.lock() =
            Some(build_referenced_libraries_with_config(workspace_root, cfg));
        self.send_notification(
            "workspace/didChangeConfiguration",
            json!({ "settings": settings }),
        )?;

        let build_sys = crate::build::detect_build_system_with_config(workspace_root, cfg);
        let manifest = match build_sys {
            BuildSystem::Maven => Some(workspace_root.join("pom.xml")),
            BuildSystem::Gradle => {
                let kts = workspace_root.join("build.gradle.kts");
                if kts.is_file() {
                    Some(kts)
                } else {
                    Some(workspace_root.join("build.gradle"))
                }
            }
            BuildSystem::Plain => None,
        };
        if let Some(m) = manifest.filter(|p| p.is_file()) {
            let _ = self.send_notification(
                "java/projectConfigurationUpdate",
                json!({ "uri": path_to_file_uri(&m) }),
            );
        }
        Ok(true)
    }

    fn clean_workspace_and_restart(&mut self, workspace_root: &Path) -> anyhow::Result<()> {
        let canonical_root = strip_unc_prefix(
            &std::fs::canonicalize(workspace_root).unwrap_or_else(|_| workspace_root.to_path_buf()),
        );
        let cfg = load_project_config(&canonical_root);
        let _ = self.hibernate();
        if let Some(jdtls_home) = discover_jdtls(cfg.jdtls_home.as_deref()) {
            let data_dir = resolve_jdtls_data_dir(&jdtls_home, &canonical_root);
            if data_dir.exists() {
                let _ = std::fs::remove_dir_all(&data_dir);
            }
        }
        let legacy_dir = canonical_root.join(".kava").join("jdtls-workspace");
        if legacy_dir.exists() {
            let _ = std::fs::remove_dir_all(&legacy_dir);
        }
        self.start(&canonical_root)
    }

    fn set_diagnostics_listener(&self, listener: Arc<dyn Fn(PathBuf) + Send + Sync>) {
        *self.diagnostics_listener.lock() = Some(listener);
    }

    fn diagnostics(&self, path: &Path) -> Vec<Diagnostic> {
        let norm = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
        let map = self.diagnostics.read();
        map.get(&norm)
            .or_else(|| map.get(path))
            .cloned()
            .unwrap_or_default()
    }

    fn completion(&self, path: &Path, pos: Position) -> anyhow::Result<Vec<CompletionItem>> {
        if !self.is_running() {
            return Ok(Vec::new());
        }
        let res = self.send_request(
            "textDocument/completion",
            text_doc_pos_params(path, pos),
        )?;
        Ok(parse_completion_items(&res))
    }

    fn resolve_completion_item(&self, item: CompletionItem) -> anyhow::Result<CompletionItem> {
        if !self.is_running() || item.data.is_none() {
            return Ok(item);
        }
        let mut req = serde_json::Map::new();
        req.insert("label".into(), json!(item.label));
        if let Some(kind) = item.kind {
            req.insert("kind".into(), json!(kind));
        }
        if let Some(detail) = &item.detail {
            req.insert("detail".into(), json!(detail));
        }
        if let Some(insert_text) = &item.insert_text {
            req.insert("insertText".into(), json!(insert_text));
        }
        if let Some(filter_text) = &item.filter_text {
            req.insert("filterText".into(), json!(filter_text));
        }
        if let Some(sort_text) = &item.sort_text {
            req.insert("sortText".into(), json!(sort_text));
        }
        if let Some(data) = &item.data {
            req.insert("data".into(), data.clone());
        }
        let res = self.send_request("completionItem/resolve", Value::Object(req))?;
        Ok(parse_single_completion_item(&res).unwrap_or(item))
    }

    fn hover(&self, path: &Path, pos: Position) -> anyhow::Result<Option<HoverInfo>> {
        if !self.is_running() {
            return Ok(None);
        }
        let res = self.send_request("textDocument/hover", text_doc_pos_params(path, pos))?;
        Ok(parse_hover(&res))
    }

    fn goto_definition(&self, path: &Path, pos: Position) -> anyhow::Result<Option<Location>> {
        if !self.is_running() {
            return Ok(None);
        }
        let res = self.send_request("textDocument/definition", text_doc_pos_params(path, pos))?;
        Ok(parse_locations(&res).into_iter().next())
    }

    fn goto_implementation(&self, path: &Path, pos: Position) -> anyhow::Result<Vec<Location>> {
        if !self.is_running() {
            return Ok(Vec::new());
        }
        let res = self.send_request("textDocument/implementation", text_doc_pos_params(path, pos))?;
        Ok(parse_locations(&res))
    }

    fn find_references(
        &self,
        path: &Path,
        pos: Position,
        include_declaration: bool,
    ) -> anyhow::Result<Vec<Location>> {
        if !self.is_running() {
            return Ok(Vec::new());
        }
        let res = self.send_request(
            "textDocument/references",
            json!({
                "textDocument": { "uri": path_to_file_uri(path) },
                "position": { "line": pos.line, "character": pos.character },
                "context": { "includeDeclaration": include_declaration }
            }),
        )?;
        Ok(parse_locations(&res))
    }

    fn type_hierarchy(
        &self,
        path: &Path,
        pos: Position,
        direction: TypeHierarchyDirection,
    ) -> anyhow::Result<TypeHierarchyResult> {
        if !self.is_running() {
            return Ok(TypeHierarchyResult {
                root: None,
                supertypes: Vec::new(),
                subtypes: Vec::new(),
            });
        }
        let prep = self.send_request(
            "textDocument/prepareTypeHierarchy",
            text_doc_pos_params(path, pos),
        )?;
        let items = parse_type_hierarchy_items(&prep);
        let Some(root_val) = prep.as_array().and_then(|a| a.first()).cloned() else {
            return Ok(TypeHierarchyResult {
                root: None,
                supertypes: Vec::new(),
                subtypes: Vec::new(),
            });
        };
        let root = items.into_iter().next();

        let supertypes = if matches!(
            direction,
            TypeHierarchyDirection::Supertypes | TypeHierarchyDirection::Both
        ) {
            let res = self.send_request("typeHierarchy/supertypes", json!({ "item": root_val }))?;
            parse_type_hierarchy_items(&res)
        } else {
            Vec::new()
        };

        let subtypes = if matches!(
            direction,
            TypeHierarchyDirection::Subtypes | TypeHierarchyDirection::Both
        ) {
            let res = self.send_request("typeHierarchy/subtypes", json!({ "item": root_val }))?;
            parse_type_hierarchy_items(&res)
        } else {
            Vec::new()
        };

        Ok(TypeHierarchyResult {
            root,
            supertypes,
            subtypes,
        })
    }

    fn workspace_symbols(&self, query: &str) -> anyhow::Result<Vec<WorkspaceSymbol>> {
        if !self.is_running() {
            return Ok(Vec::new());
        }
        let res = self.send_request("workspace/symbol", json!({ "query": query }))?;
        Ok(parse_workspace_symbols(&res))
    }

    fn code_actions(&self, path: &Path, range: Range) -> anyhow::Result<Vec<CodeActionItem>> {
        if !self.is_running() {
            return Ok(Vec::new());
        }
        let norm = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
        let matching_diags: Vec<Value> = {
            let map = self.raw_diagnostics.read();
            map.get(&norm)
                .or_else(|| map.get(path))
                .map(|list| {
                    list.iter()
                        .filter(|d| {
                            d.get("range")
                                .and_then(parse_range)
                                .map(|dr| {
                                    dr.start.line <= range.end.line && dr.end.line >= range.start.line
                                })
                                .unwrap_or(false)
                        })
                        .cloned()
                        .collect()
                })
                .unwrap_or_default()
        };
        let res = self.send_request(
            "textDocument/codeAction",
            json!({
                "textDocument": { "uri": path_to_file_uri(path) },
                "range": range_to_json(range),
                "context": { "diagnostics": matching_diags }
            }),
        )?;
        Ok(parse_code_actions(&res))
    }

    fn rename(
        &self,
        path: &Path,
        pos: Position,
        new_name: &str,
    ) -> anyhow::Result<Option<WorkspaceEdit>> {
        if !self.is_running() {
            return Ok(None);
        }
        let res = self.send_request(
            "textDocument/rename",
            json!({
                "textDocument": { "uri": path_to_file_uri(path) },
                "position": { "line": pos.line, "character": pos.character },
                "newName": new_name
            }),
        )?;
        Ok(parse_workspace_edit(&res))
    }

    fn format_document(&self, path: &Path) -> anyhow::Result<Vec<TextEdit>> {
        if !self.is_running() {
            return Ok(Vec::new());
        }
        let res = self.send_request(
            "textDocument/formatting",
            json!({
                "textDocument": { "uri": path_to_file_uri(path) },
                "options": { "tabSize": 4, "insertSpaces": true }
            }),
        )?;
        Ok(parse_text_edits(&res))
    }

    fn organize_imports(&self, path: &Path) -> anyhow::Result<Option<WorkspaceEdit>> {
        if !self.is_running() {
            return Ok(None);
        }
        let res = self.send_request(
            "textDocument/codeAction",
            json!({
                "textDocument": { "uri": path_to_file_uri(path) },
                "range": range_to_json(Range {
                    start: Position { line: 0, character: 0 },
                    end: Position { line: 0, character: 0 },
                }),
                "context": {
                    "diagnostics": [],
                    "only": ["source.organizeImports"]
                }
            }),
        )?;
        let actions = parse_code_actions(&res);
        Ok(actions.into_iter().find_map(|a| a.edit))
    }

    fn inlay_hints(&self, path: &Path, range: Range) -> anyhow::Result<Vec<InlayHintItem>> {
        if !self.is_running() {
            return Ok(Vec::new());
        }
        let res = self.send_request(
            "textDocument/inlayHint",
            json!({
                "textDocument": { "uri": path_to_file_uri(path) },
                "range": range_to_json(range),
            }),
        )?;
        Ok(parse_inlay_hints(&res))
    }

    fn class_file_contents(&self, jdt_uri: &str) -> anyhow::Result<Option<String>> {
        if !self.is_running() {
            return Ok(None);
        }
        let res = self.send_request("java/classFileContents", json!({ "uri": jdt_uri }))?;
        Ok(res.as_str().map(ToOwned::to_owned))
    }

    fn execute_command(&self, command: &str, arguments: Vec<Value>) -> anyhow::Result<Value> {
        if !self.is_running() {
            return Err(anyhow!("JDT.LS is not running"));
        }
        self.send_request(
            "workspace/executeCommand",
            json!({
                "command": command,
                "arguments": arguments
            }),
        )
    }
}

impl Drop for JdtLsBackend {
    fn drop(&mut self) {
        if self.runtime.lock().is_some() {
            let _ = self.hibernate();
        }
    }
}

pub fn encode_lsp_frame(msg: &Value) -> Vec<u8> {
    let body = msg.to_string();
    let header = format!("Content-Length: {}\r\n\r\n", body.len());
    let mut out = Vec::with_capacity(header.len() + body.len());
    out.extend_from_slice(header.as_bytes());
    out.extend_from_slice(body.as_bytes());
    out
}

pub fn read_lsp_frame<R: BufRead>(reader: &mut R) -> anyhow::Result<Option<Value>> {
    let mut content_length: Option<usize> = None;
    loop {
        let mut line = String::new();
        let n = reader.read_line(&mut line)?;
        if n == 0 {
            return Ok(None);
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            break;
        }
        if let Some((k, v)) = trimmed.split_once(':') {
            if k.trim().eq_ignore_ascii_case("content-length") {
                content_length = v.trim().parse::<usize>().ok();
            }
        }
    }

    let len = content_length.ok_or_else(|| anyhow!("missing Content-Length header"))?;
    let mut buf = vec![0u8; len];
    reader.read_exact(&mut buf)?;
    let val = serde_json::from_slice(&buf)?;
    Ok(Some(val))
}

fn text_doc_pos_params(path: &Path, pos: Position) -> Value {
    json!({
        "textDocument": { "uri": path_to_file_uri(path) },
        "position": { "line": pos.line, "character": pos.character }
    })
}

fn range_to_json(r: Range) -> Value {
    json!({
        "start": { "line": r.start.line, "character": r.start.character },
        "end": { "line": r.end.line, "character": r.end.character }
    })
}

fn parse_range(v: &Value) -> Option<Range> {
    let start = v.get("start")?;
    let end = v.get("end")?;
    Some(Range {
        start: Position {
            line: start.get("line")?.as_u64()? as u32,
            character: start.get("character")?.as_u64()? as u32,
        },
        end: Position {
            line: end.get("line")?.as_u64()? as u32,
            character: end.get("character")?.as_u64()? as u32,
        },
    })
}

fn strip_unc_prefix(path: &Path) -> PathBuf {
    let raw = path.to_string_lossy();
    if let Some(stripped) = raw.strip_prefix(r"\\?\") {
        PathBuf::from(stripped)
    } else {
        path.to_path_buf()
    }
}

/// Resolves standalone JDT.LS `-data` outside `workspace_root` (required by Eclipse InvisibleProjectImporter linked resources).
pub fn resolve_jdtls_data_dir(jdtls_home: &Path, workspace_root: &Path) -> PathBuf {
    let clean_home = strip_unc_prefix(jdtls_home);
    let clean_ws = strip_unc_prefix(workspace_root);
    let slug_raw = clean_ws
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("workspace");
    let slug: String = slug_raw
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' })
        .take(24)
        .collect();

    let norm_ws = clean_ws.to_string_lossy().replace('\\', "/").to_lowercase();
    let mut hash: u64 = 0xcbf29ce484222325;
    for b in norm_ws.as_bytes() {
        hash ^= *b as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    let dir_name = format!("{slug}_{hash:016x}");

    let runtime_root = clean_home.parent().unwrap_or(&clean_home);
    let candidate = runtime_root.join("jdtls-workspaces").join(&dir_name);
    let norm_cand = candidate.to_string_lossy().replace('\\', "/").to_lowercase();
    let norm_ws_trim = norm_ws.trim_end_matches('/');

    if norm_cand == norm_ws_trim || norm_cand.starts_with(&format!("{norm_ws_trim}/")) {
        std::env::temp_dir()
            .join("kava-jdtls-workspaces")
            .join(dir_name)
    } else {
        candidate
    }
}

fn resolve_workspace_configuration(settings: &Value, params: Option<&Value>) -> Value {
    let Some(items) = params.and_then(|p| p.get("items")).and_then(Value::as_array) else {
        return json!([]);
    };
    let out: Vec<Value> = items
        .iter()
        .map(|item| {
            let section = item.get("section").and_then(Value::as_str).unwrap_or("");
            if section.is_empty() {
                return settings.clone();
            }
            let mut cur = settings;
            for part in section.split('.') {
                match cur.get(part) {
                    Some(next) => cur = next,
                    None => return Value::Null,
                }
            }
            cur.clone()
        })
        .collect();
    Value::Array(out)
}

fn clean_forward_path(path: &Path) -> String {
    let raw = path.to_string_lossy();
    raw.strip_prefix(r"\\?\").unwrap_or(&raw).replace('\\', "/")
}

fn base_library_globs() -> Vec<String> {
    vec![
        "lib/**/*.jar".to_string(),
        "libs/**/*.jar".to_string(),
        "dependencies/**/*.jar".to_string(),
        "*.jar".to_string(),
    ]
}

fn build_referenced_libraries_with_config(workspace_root: &Path, cfg: &ProjectConfig) -> Vec<String> {
    let mut libs = if cfg.build_path.auto_scan_lib_dirs {
        base_library_globs()
    } else {
        Vec::new()
    };
    let resolved = crate::jar::resolve_project_classpath(workspace_root, cfg, true);
    for jar in resolved.compile_jars.into_iter().chain(resolved.runtime_jars) {
        let clean = clean_forward_path(&jar);
        if !libs.iter().any(|existing| existing == &clean) {
            libs.push(clean);
        }
    }
    libs
}

/// Builds the full `settings` JSON object expected by Eclipse JDT.LS (`initialize` & `workspace/didChangeConfiguration`).
pub fn build_jdtls_settings(
    workspace_root: &Path,
    cfg: &ProjectConfig,
    jdks: &[JdkInstallation],
) -> Value {
    let selected_norm = cfg.jdk_path.as_deref().map(clean_forward_path);
    let mut runtimes_json: Vec<Value> = jdks
        .iter()
        .enumerate()
        .map(|(idx, jdk)| {
            let path_str = clean_forward_path(&jdk.path);
            let is_default = match (&selected_norm, cfg.language_level) {
                (Some(sel), _) => path_str.eq_ignore_ascii_case(sel),
                (None, Some(lvl)) => jdk.major_version == lvl,
                (None, None) => idx == 0,
            };
            let runtime_name = if jdk.major_version <= 8 {
                "JavaSE-1.8".to_string()
            } else {
                format!("JavaSE-{}", jdk.major_version)
            };
            json!({
                "name": runtime_name,
                "path": path_str,
                "default": is_default
            })
        })
        .collect();

    if let Some(ref custom_jdk) = cfg.jdk_path {
        let custom_str = clean_forward_path(custom_jdk);
        let already = jdks
            .iter()
            .any(|j| clean_forward_path(&j.path).eq_ignore_ascii_case(&custom_str));
        if !already && custom_jdk.is_dir() {
            let major = crate::jdk::detect_jdk_major(custom_jdk).max(8);
            let name = if major <= 8 {
                "JavaSE-1.8".to_string()
            } else {
                format!("JavaSE-{major}")
            };
            runtimes_json.push(json!({
                "name": name,
                "path": custom_str,
                "default": true
            }));
        }
    }

    let resolved = crate::jar::resolve_project_classpath(workspace_root, cfg, true);
    let include_libs = build_referenced_libraries_with_config(workspace_root, cfg);
    let mut sources_obj = serde_json::Map::new();
    for (jar, src) in resolved.sources_map {
        sources_obj.insert(
            clean_forward_path(&jar),
            Value::String(clean_forward_path(&src)),
        );
    }

    let mut project_obj = serde_json::Map::new();
    project_obj.insert(
        "referencedLibraries".to_string(),
        json!({
            "include": include_libs,
            "exclude": cfg.build_path.exclude_patterns,
            "sources": Value::Object(sources_obj),
        }),
    );
    project_obj.insert("encoding".to_string(), json!(cfg.source_encoding));

    let build_sys = crate::build::detect_build_system_with_config(workspace_root, cfg);
    if build_sys == BuildSystem::Plain {
        let mut src_paths: Vec<String> = cfg
            .build_path
            .source_paths
            .iter()
            .chain(cfg.build_path.test_source_paths.iter())
            .filter(|s| !s.trim().is_empty())
            .cloned()
            .collect();
        if !src_paths.is_empty() {
            src_paths.sort();
            src_paths.dedup();
            project_obj.insert("sourcePaths".to_string(), json!(src_paths));
        }
        if let Some(ref out) = cfg.build_path.output_path {
            if !out.trim().is_empty() {
                project_obj.insert("outputPath".to_string(), json!(out.trim()));
            }
        }
    }

    let mut maven_cfg = serde_json::Map::new();
    if let Some(ref us) = cfg.maven.user_settings_path {
        if !us.as_os_str().is_empty() {
            maven_cfg.insert("userSettings".to_string(), json!(clean_forward_path(us)));
        }
    }
    if let Some(ref gs) = cfg.maven.global_settings_path {
        if !gs.as_os_str().is_empty() {
            maven_cfg.insert("globalSettings".to_string(), json!(clean_forward_path(gs)));
        }
    }
    maven_cfg.insert("offline".to_string(), json!({ "enabled": cfg.maven.offline }));

    let mut gradle_import = serde_json::Map::new();
    gradle_import.insert("enabled".to_string(), json!(cfg.gradle.auto_import));
    gradle_import.insert("wrapper".to_string(), json!({ "enabled": cfg.gradle.use_wrapper }));
    gradle_import.insert("offline".to_string(), json!({ "enabled": cfg.gradle.offline }));
    if let Some(ref gh) = cfg.gradle.gradle_home {
        if !gh.as_os_str().is_empty() {
            gradle_import.insert("home".to_string(), json!(clean_forward_path(gh)));
        }
    }
    if let Some(ref guh) = cfg.gradle.gradle_user_home {
        if !guh.as_os_str().is_empty() {
            gradle_import.insert("user".to_string(), json!({ "home": clean_forward_path(guh) }));
        }
    }
    if !cfg.gradle.jvm_arguments.trim().is_empty() {
        gradle_import.insert("jvmArguments".to_string(), json!(cfg.gradle.jvm_arguments.trim()));
    }

    json!({
        "java": {
            "configuration": {
                "runtimes": runtimes_json,
                "maven": Value::Object(maven_cfg),
            },
            "project": Value::Object(project_obj),
            "compile": {
                "nullAnalysis": {
                    "mode": cfg.compiler.null_analysis_mode
                }
            },
            "import": {
                "exclusions": cfg.import_exclusions,
                "gradle": Value::Object(gradle_import),
                "maven": { "enabled": true }
            },
            "maven": {
                "downloadSources": cfg.maven.download_sources
            },
            "eclipse": {
                "downloadSources": cfg.gradle.download_sources || cfg.maven.download_sources
            }
        }
    })
}

fn update_diagnostics_cache(
    cache: &Arc<RwLock<HashMap<PathBuf, Vec<Diagnostic>>>>,
    raw_cache: &Arc<RwLock<HashMap<PathBuf, Vec<Value>>>>,
    params: &Value,
) -> Option<PathBuf> {
    let uri = params.get("uri").and_then(Value::as_str)?;
    let raw_path = file_uri_to_path(uri)?;
    let path = std::fs::canonicalize(&raw_path).unwrap_or(raw_path);
    let mut items = Vec::new();
    let mut raw_items = Vec::new();
    if let Some(arr) = params.get("diagnostics").and_then(Value::as_array) {
        raw_items = arr.clone();
        for d in arr {
            let Some(range) = d.get("range").and_then(parse_range) else {
                continue;
            };
            let severity = match d.get("severity").and_then(Value::as_u64).unwrap_or(1) {
                1 => DiagnosticSeverity::Error,
                2 => DiagnosticSeverity::Warning,
                3 => DiagnosticSeverity::Information,
                _ => DiagnosticSeverity::Hint,
            };
            let message = d
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let source = d
                .get("source")
                .and_then(Value::as_str)
                .unwrap_or("jdtls")
                .to_string();
            items.push(Diagnostic {
                range,
                severity,
                message,
                source,
            });
        }
    }
    raw_cache.write().insert(path.clone(), raw_items);
    cache.write().insert(path.clone(), items);
    Some(path)
}

fn parse_locations(val: &Value) -> Vec<Location> {
    let arr: Vec<&Value> = if let Some(a) = val.as_array() {
        a.iter().collect()
    } else if val.is_object() {
        vec![val]
    } else {
        return Vec::new();
    };

    let mut out = Vec::new();
    for item in arr {
        let uri = item
            .get("uri")
            .or_else(|| item.get("targetUri"))
            .and_then(Value::as_str);
        let range = item
            .get("range")
            .or_else(|| item.get("targetSelectionRange"))
            .or_else(|| item.get("targetRange"))
            .and_then(parse_range);
        if let (Some(u), Some(r)) = (uri, range) {
            if let Some(p) = file_uri_to_path(u) {
                out.push(Location { path: p, range: r });
            } else if u.starts_with("jdt://") {
                out.push(Location {
                    path: PathBuf::from(u),
                    range: r,
                });
            }
        }
    }
    out
}

fn parse_single_completion_item(item: &Value) -> Option<CompletionItem> {
    let label = item.get("label")?.as_str()?.to_string();
    let detail = item.get("detail").and_then(Value::as_str).map(ToOwned::to_owned);
    let kind = item.get("kind").and_then(Value::as_u64).map(|k| k as u32);
    let insert_text = item
        .get("insertText")
        .and_then(Value::as_str)
        .map(ToOwned::to_owned);
    let filter_text = item
        .get("filterText")
        .and_then(Value::as_str)
        .map(ToOwned::to_owned);
    let sort_text = item
        .get("sortText")
        .and_then(Value::as_str)
        .map(ToOwned::to_owned);
    let documentation = extract_markup_string(item.get("documentation"));
    let text_edit = item.get("textEdit").and_then(parse_single_text_edit);
    let additional_text_edits = item
        .get("additionalTextEdits")
        .map(parse_text_edits)
        .unwrap_or_default();
    let data = item.get("data").cloned();
    Some(CompletionItem {
        label,
        detail,
        kind,
        insert_text,
        filter_text,
        sort_text,
        documentation,
        text_edit,
        additional_text_edits,
        data,
    })
}

fn parse_completion_items(val: &Value) -> Vec<CompletionItem> {
    let items = if let Some(arr) = val.as_array() {
        arr.as_slice()
    } else if let Some(arr) = val.get("items").and_then(Value::as_array) {
        arr.as_slice()
    } else {
        return Vec::new();
    };

    let mut parsed: Vec<CompletionItem> = items
        .iter()
        .filter_map(parse_single_completion_item)
        .collect();

    parsed.sort_by(|a, b| {
        let sa = a.sort_text.as_deref().unwrap_or(&a.label);
        let sb = b.sort_text.as_deref().unwrap_or(&b.label);
        sa.cmp(sb).then_with(|| a.label.cmp(&b.label))
    });
    parsed.truncate(200);
    parsed
}

fn extract_markup_string(val: Option<&Value>) -> Option<String> {
    let v = val?;
    if let Some(s) = v.as_str() {
        return Some(s.to_string());
    }
    if let Some(s) = v.get("value").and_then(Value::as_str) {
        return Some(s.to_string());
    }
    if let Some(arr) = v.as_array() {
        let joined: Vec<String> = arr
            .iter()
            .filter_map(|entry| extract_markup_string(Some(entry)))
            .collect();
        if !joined.is_empty() {
            return Some(joined.join("\n"));
        }
    }
    None
}

fn parse_hover(val: &Value) -> Option<HoverInfo> {
    if val.is_null() {
        return None;
    }
    let contents = extract_markup_string(val.get("contents"))?;
    let range = val.get("range").and_then(parse_range);
    Some(HoverInfo { contents, range })
}

fn parse_type_hierarchy_items(val: &Value) -> Vec<TypeHierarchyItem> {
    let Some(arr) = val.as_array() else {
        return Vec::new();
    };
    arr.iter()
        .filter_map(|item| {
            Some(TypeHierarchyItem {
                name: item.get("name")?.as_str()?.to_string(),
                detail: item.get("detail").and_then(Value::as_str).map(ToOwned::to_owned),
                kind: item.get("kind")?.as_u64()? as u32,
                uri: item.get("uri")?.as_str()?.to_string(),
                range: parse_range(item.get("range")?)?,
                selection_range: parse_range(item.get("selectionRange")?)?,
            })
        })
        .collect()
}

fn parse_workspace_symbols(val: &Value) -> Vec<WorkspaceSymbol> {
    let Some(arr) = val.as_array() else {
        return Vec::new();
    };
    arr.iter()
        .filter_map(|item| {
            let name = item.get("name")?.as_str()?.to_string();
            let kind = item.get("kind").and_then(Value::as_u64).unwrap_or(5) as u32;
            let container_name = item
                .get("containerName")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned);
            let loc = parse_locations(item.get("location")?).into_iter().next()?;
            Some(WorkspaceSymbol {
                name,
                kind,
                container_name,
                location: loc,
            })
        })
        .collect()
}

fn parse_single_text_edit(val: &Value) -> Option<TextEdit> {
    let range_val = val
        .get("range")
        .or_else(|| val.get("replace"))
        .or_else(|| val.get("insert"))?;
    Some(TextEdit {
        range: parse_range(range_val)?,
        new_text: val.get("newText")?.as_str()?.to_string(),
    })
}

fn parse_text_edits(val: &Value) -> Vec<TextEdit> {
    let Some(arr) = val.as_array() else {
        return Vec::new();
    };
    arr.iter().filter_map(parse_single_text_edit).collect()
}

fn parse_inlay_hints(val: &Value) -> Vec<InlayHintItem> {
    let Some(arr) = val.as_array() else {
        return Vec::new();
    };
    arr.iter()
        .filter_map(|item| {
            let pos = item.get("position")?;
            let line = pos.get("line")?.as_u64()? as u32;
            let character = pos.get("character")?.as_u64()? as u32;
            let label = if let Some(s) = item.get("label").and_then(Value::as_str) {
                s.to_string()
            } else if let Some(parts) = item.get("label").and_then(Value::as_array) {
                parts
                    .iter()
                    .filter_map(|p| p.get("value").and_then(Value::as_str))
                    .collect::<Vec<_>>()
                    .join("")
            } else {
                return None;
            };
            if label.trim().is_empty() {
                return None;
            }
            let kind = item.get("kind").and_then(Value::as_u64).map(|k| k as u32);
            Some(InlayHintItem {
                position: Position { line, character },
                label,
                kind,
            })
        })
        .collect()
}

fn parse_workspace_edit(val: &Value) -> Option<WorkspaceEdit> {
    if val.is_null() {
        return None;
    }
    let mut changes = Vec::new();
    if let Some(obj) = val.get("changes").and_then(Value::as_object) {
        for (uri, edits_val) in obj {
            if let Some(path) = file_uri_to_path(uri) {
                changes.push((path, parse_text_edits(edits_val)));
            }
        }
    }
    if changes.is_empty() {
        if let Some(doc_changes) = val.get("documentChanges").and_then(Value::as_array) {
            for dc in doc_changes {
                if let (Some(uri), Some(edits_val)) = (
                    dc.pointer("/textDocument/uri").and_then(Value::as_str),
                    dc.get("edits"),
                ) {
                    if let Some(path) = file_uri_to_path(uri) {
                        changes.push((path, parse_text_edits(edits_val)));
                    }
                }
            }
        }
    }
    Some(WorkspaceEdit { changes })
}

fn parse_code_actions(val: &Value) -> Vec<CodeActionItem> {
    let Some(arr) = val.as_array() else {
        return Vec::new();
    };
    arr.iter()
        .filter_map(|item| {
            let title = item.get("title")?.as_str()?.to_string();
            let kind = item.get("kind").and_then(Value::as_str).map(ToOwned::to_owned);
            let edit = item.get("edit").and_then(parse_workspace_edit);
            Some(CodeActionItem { title, kind, edit })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn lsp_frame_roundtrip() {
        let msg = json!({ "jsonrpc": "2.0", "id": 7, "method": "initialize" });
        let bytes = encode_lsp_frame(&msg);
        let mut cursor = Cursor::new(bytes);
        let decoded = read_lsp_frame(&mut cursor).unwrap().unwrap();
        assert_eq!(decoded, msg);
        assert!(read_lsp_frame(&mut cursor).unwrap().is_none());
    }

    #[test]
    fn parses_completion_text_edit_and_additional_auto_import_edits() {
        let payload = json!({
            "items": [{
                "label": "ArrayList",
                "detail": "java.util.ArrayList",
                "kind": 7,
                "textEdit": {
                    "range": { "start": { "line": 4, "character": 8 }, "end": { "line": 4, "character": 11 } },
                    "newText": "ArrayList"
                },
                "additionalTextEdits": [{
                    "range": { "start": { "line": 1, "character": 0 }, "end": { "line": 1, "character": 0 } },
                    "newText": "import java.util.ArrayList;\n"
                }]
            }]
        });
        let items = parse_completion_items(&payload);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].text_edit.as_ref().unwrap().new_text, "ArrayList");
        assert_eq!(items[0].additional_text_edits.len(), 1);
        assert!(items[0].additional_text_edits[0].new_text.contains("import java.util.ArrayList;"));
    }

    #[test]
    fn parses_completion_markup_documentation_and_resolve_data() {
        let payload = json!({
            "label": "Math - java.lang",
            "detail": "java.lang.Math",
            "kind": 7,
            "documentation": { "kind": "markdown", "value": "Math utility methods" },
            "data": { "pid": "1", "rid": "2" }
        });
        let item = parse_single_completion_item(&payload).unwrap();
        assert_eq!(item.documentation.as_deref(), Some("Math utility methods"));
        assert!(item.data.is_some());
    }

    #[test]
    fn parses_inlay_hints_string_and_parts() {
        let payload = json!([
            {
                "position": { "line": 3, "character": 12 },
                "label": "name:",
                "kind": 2
            },
            {
                "position": { "line": 5, "character": 8 },
                "label": [{ "value": ": " }, { "value": "String" }],
                "kind": 1
            }
        ]);
        let hints = parse_inlay_hints(&payload);
        assert_eq!(hints.len(), 2);
        assert_eq!(hints[0].label, "name:");
        assert_eq!(hints[1].label, ": String");
    }

    #[test]
    fn builds_referenced_libraries_and_jdtls_settings_from_config() {
        let dir = std::env::temp_dir().join(format!("kava_ref_libs_{}", std::process::id()));
        let lib = dir.join("lib");
        let _ = std::fs::create_dir_all(&lib);
        let jar = lib.join("demo-utils.jar");
        let src_jar = lib.join("demo-utils-sources.jar");
        std::fs::write(&jar, b"").unwrap();
        std::fs::write(&src_jar, b"").unwrap();

        let mut cfg = ProjectConfig::default();
        cfg.build_path.source_paths = vec!["src".to_string()];
        cfg.build_path.output_path = Some("out/classes".to_string());
        cfg.build_path.libraries.push(crate::LibraryEntry {
            path: jar.to_string_lossy().into_owned(),
            scope: crate::LibraryScope::Compile,
            sources_path: Some(src_jar.to_string_lossy().into_owned()),
            javadoc_path: None,
            enabled: true,
        });
        cfg.maven.offline = true;
        cfg.gradle.offline = true;

        let libs = build_referenced_libraries_with_config(&dir, &cfg);
        assert!(libs.iter().any(|p| p == "lib/**/*.jar"));
        assert!(libs.iter().any(|p| p.ends_with("lib/demo-utils.jar")));
        assert!(!libs.iter().any(|p| p.ends_with("demo-utils-sources.jar")));

        let settings = build_jdtls_settings(&dir, &cfg, &[]);
        assert_eq!(settings["java"]["project"]["outputPath"], "out/classes");
        assert_eq!(settings["java"]["project"]["sourcePaths"][0], "src");
        assert_eq!(settings["java"]["configuration"]["maven"]["offline"]["enabled"], true);
        assert_eq!(settings["java"]["import"]["gradle"]["offline"]["enabled"], true);
        let sources_map = settings["java"]["project"]["referencedLibraries"]["sources"]
            .as_object()
            .unwrap();
        assert_eq!(sources_map.len(), 1);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn legacy_project_config_deserializes_with_defaults() {
        let raw = r#"{
            "jdk_path": "C:\\Program Files\\Java\\jdk-21",
            "memory_profile": "Light",
            "jdtls_home": null,
            "lombok_jar": null
        }"#;
        let cfg: ProjectConfig = serde_json::from_str(raw).unwrap();
        assert_eq!(cfg.source_encoding, "UTF-8");
        assert!(cfg.build_path.auto_scan_lib_dirs);
        assert!(cfg.compiler.parameters);
        assert!(cfg.maven.use_wrapper);
        assert!(cfg.gradle.use_wrapper);
    }

    #[test]
    fn sorts_completion_items_by_sort_text_before_truncation() {
        let mut raw = Vec::new();
        for i in 0..220 {
            raw.push(json!({
                "label": format!("ZzzOther{i}"),
                "sortText": format!("9999_{i:03}")
            }));
        }
        raw.push(json!({
            "label": "Greeter",
            "filterText": "Greeter",
            "sortText": "0001_Greeter"
        }));
        let parsed = parse_completion_items(&json!({ "items": raw }));
        assert_eq!(parsed.len(), 200);
        assert_eq!(parsed[0].label, "Greeter");
    }

    #[test]
    fn resolves_jdtls_data_dir_outside_workspace_and_configuration_sections() {
        let jdtls_home = Path::new(r"C:\KavaIDE\runtime\jdtls");
        let ws = Path::new(r"\\?\C:\Users\dev\Desktop\Test");
        let data_dir = resolve_jdtls_data_dir(jdtls_home, ws);
        assert!(data_dir.starts_with(r"C:\KavaIDE\runtime\jdtls-workspaces"));
        assert!(!data_dir.starts_with(r"C:\Users\dev\Desktop\Test"));

        let nested_ws = Path::new(r"C:\KavaIDE");
        let fallback_dir = resolve_jdtls_data_dir(jdtls_home, nested_ws);
        assert!(!fallback_dir.starts_with(nested_ws));

        let settings = json!({
            "java": {
                "project": {
                    "referencedLibraries": { "include": ["lib/**/*.jar"] }
                }
            }
        });
        let resp = resolve_workspace_configuration(
            &settings,
            Some(&json!({ "items": [{ "section": "java.project.referencedLibraries" }, { "section": "missing.key" }] })),
        );
        assert_eq!(resp[0]["include"][0], "lib/**/*.jar");
        assert!(resp[1].is_null());
    }
}
