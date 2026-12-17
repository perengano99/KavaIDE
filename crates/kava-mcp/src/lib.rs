pub mod server;

use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use kava_editor::{
    AgentEditMode, AgentEditOutcome, DocumentId, DocumentStore, EditAuthor, EditorError,
};
use kava_java_lsp::build::{run_gradle_task, run_maven_task, run_tests};
use kava_java_lsp::{
    Diagnostic, DiagnosticSeverity, JavaLspBackend, Position, Range, TypeHierarchyDirection,
};
use kava_syntax::{extract_java_outline, find_java_symbol, syntax_errors, SupportedLanguage};
use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

const SUPPORTED_PROTOCOL_VERSIONS: &[&str] = &["2025-06-18", "2025-03-26", "2024-11-05"];
const DEFAULT_PROTOCOL_VERSION: &str = "2025-03-26";
const SERVER_INSTRUCTIONS: &str = "KavaIDE Java MCP. Rules: 1) Call workspace_status first. If workspace_open is false (home screen), call create_project or import_project. If workspace_open is true, work strictly inside workspace_root (never switch projects). 2) Token-saving loop: workspace_symbols or read_structure(path) for AST outline (never read full .java files). 3) read_structure(path, symbol=\"Class.method\") or start_line/end_line for targeted slice. 4) edit_ast_range(path, symbol, replacement, expected_version, save=true) over apply_edit; create_file/delete_file for files. 5) Cowork: get_edit_history(path) shows User/Agent changes and Agent highlights; undo_edit/redo_edit revert or reapply. 6) get_diagnostics(path) then run_tests(filter)/run_maven_task/run_gradle_task (parsed errors only).";

static SESSION_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpServerConfig {
    /// Enabled by default; controlled from KavaIDE's status-bar toggle.
    pub enabled: bool,
    pub edit_mode: AgentEditMode,
}

impl Default for McpServerConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            edit_mode: AgentEditMode::Direct,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreateProjectRequest {
    pub parent_dir: String,
    pub name: String,
    pub kind: String,
    pub package_name: Option<String>,
    pub group_id: Option<String>,
    pub java_version: Option<u32>,
    pub create_git: bool,
    pub add_sample_code: bool,
}

pub trait WorkspaceHost: Send + Sync {
    fn is_workspace_open(&self) -> bool;
    fn create_project(&self, req: CreateProjectRequest) -> Result<PathBuf, String>;
    fn open_project(&self, path: &Path) -> Result<PathBuf, String>;
    fn delete_project(&self, path: &Path) -> Result<(), String>;
    fn notify_files_changed(&self);
    fn get_project_config(&self) -> Result<Value, String> {
        Err("get_project_config not supported by host".to_string())
    }
    fn update_project_config(&self, _patch: Value) -> Result<Value, String> {
        Err("update_project_config not supported by host".to_string())
    }
    fn list_run_configs(&self) -> Result<Value, String> {
        Err("list_run_configs not supported by host".to_string())
    }
    fn upsert_run_config(&self, _config: Value) -> Result<Value, String> {
        Err("upsert_run_config not supported by host".to_string())
    }
    fn run_configuration(&self, _config_id_or_name: &str) -> Result<Value, String> {
        Err("run_configuration not supported by host".to_string())
    }
    fn run_console_task(&self, _task: &str) -> Result<Value, String> {
        Err("run_console_task not supported by host".to_string())
    }
}

#[derive(Default)]
pub struct DefaultWorkspaceHost {
    workspace_open: Arc<RwLock<bool>>,
    workspace_root: Arc<RwLock<PathBuf>>,
}

impl DefaultWorkspaceHost {
    pub fn new(workspace_root: Arc<RwLock<PathBuf>>, open: bool) -> Self {
        Self {
            workspace_open: Arc::new(RwLock::new(open)),
            workspace_root,
        }
    }
}

impl WorkspaceHost for DefaultWorkspaceHost {
    fn is_workspace_open(&self) -> bool {
        *self.workspace_open.read()
    }

    fn create_project(&self, req: CreateProjectRequest) -> Result<PathBuf, String> {
        let dir = PathBuf::from(&req.parent_dir).join(&req.name);
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        *self.workspace_root.write() = dir.clone();
        *self.workspace_open.write() = true;
        Ok(dir)
    }

    fn open_project(&self, path: &Path) -> Result<PathBuf, String> {
        if !path.is_dir() {
            return Err(format!("not a directory: {}", path.display()));
        }
        let resolved = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
        *self.workspace_root.write() = resolved.clone();
        *self.workspace_open.write() = true;
        Ok(resolved)
    }

    fn delete_project(&self, path: &Path) -> Result<(), String> {
        if path.exists() {
            std::fs::remove_dir_all(path).map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    fn notify_files_changed(&self) {}
}

#[derive(Debug, Clone, PartialEq)]
pub enum DispatchOutcome {
    Response {
        body: Value,
        session_id: Option<String>,
    },
    NotificationAck,
}

pub type DocChangedCallback = Arc<dyn Fn(DocumentId, u64) + Send + Sync>;

#[derive(Clone)]
pub struct McpDispatcher {
    workspace_root: Arc<RwLock<PathBuf>>,
    store: Arc<RwLock<DocumentStore>>,
    lsp: Arc<RwLock<dyn JavaLspBackend>>,
    config: Arc<RwLock<McpServerConfig>>,
    on_doc_changed: DocChangedCallback,
    host: Arc<dyn WorkspaceHost>,
}

impl McpDispatcher {
    pub fn new(
        workspace_root: Arc<RwLock<PathBuf>>,
        store: Arc<RwLock<DocumentStore>>,
        lsp: Arc<RwLock<dyn JavaLspBackend>>,
        config: Arc<RwLock<McpServerConfig>>,
        on_doc_changed: DocChangedCallback,
    ) -> Self {
        let host = Arc::new(DefaultWorkspaceHost::new(Arc::clone(&workspace_root), true));
        Self::with_host(workspace_root, store, lsp, config, on_doc_changed, host)
    }

    pub fn with_host(
        workspace_root: Arc<RwLock<PathBuf>>,
        store: Arc<RwLock<DocumentStore>>,
        lsp: Arc<RwLock<dyn JavaLspBackend>>,
        config: Arc<RwLock<McpServerConfig>>,
        on_doc_changed: DocChangedCallback,
        host: Arc<dyn WorkspaceHost>,
    ) -> Self {
        Self {
            workspace_root,
            store,
            lsp,
            config,
            on_doc_changed,
            host,
        }
    }

    pub fn is_enabled(&self) -> bool {
        self.config.read().enabled
    }

    pub fn set_enabled(&self, enabled: bool) {
        self.config.write().enabled = enabled;
    }

    pub fn config(&self) -> McpServerConfig {
        *self.config.read()
    }

    pub fn set_edit_mode(&self, mode: AgentEditMode) {
        self.config.write().edit_mode = mode;
        self.store.write().set_mode(mode);
    }

    /// Processes a single JSON-RPC 2.0 MCP request (returns Value::Null for notifications).
    pub fn handle_jsonrpc(&self, req: Value) -> Value {
        match self.handle_single_request(req) {
            DispatchOutcome::Response { body, .. } => body,
            DispatchOutcome::NotificationAck => Value::Null,
        }
    }

    /// Processes single or batch JSON-RPC 2.0 payloads over Streamable HTTP.
    pub fn handle_http_payload(&self, payload: Value) -> DispatchOutcome {
        match payload {
            Value::Array(items) => {
                if items.is_empty() {
                    return DispatchOutcome::Response {
                        body: rpc_error(Value::Null, -32600, "invalid empty batch"),
                        session_id: None,
                    };
                }
                let mut responses = Vec::new();
                let mut session_id = None;
                for item in items {
                    if let DispatchOutcome::Response { body, session_id: sid } =
                        self.handle_single_request(item)
                    {
                        if session_id.is_none() {
                            session_id = sid;
                        }
                        responses.push(body);
                    }
                }
                if responses.is_empty() {
                    DispatchOutcome::NotificationAck
                } else {
                    DispatchOutcome::Response {
                        body: Value::Array(responses),
                        session_id,
                    }
                }
            }
            other => self.handle_single_request(other),
        }
    }

    fn handle_single_request(&self, req: Value) -> DispatchOutcome {
        if !req.is_object() {
            return DispatchOutcome::Response {
                body: rpc_error(Value::Null, -32600, "invalid JSON-RPC request"),
                session_id: None,
            };
        }

        let is_notification = req.get("id").is_none();
        let id = req.get("id").cloned().unwrap_or(Value::Null);
        let Some(method) = req.get("method").and_then(Value::as_str) else {
            if is_notification {
                return DispatchOutcome::NotificationAck;
            }
            return DispatchOutcome::Response {
                body: rpc_error(id, -32600, "invalid JSON-RPC request: missing method"),
                session_id: None,
            };
        };

        if !self.is_enabled() {
            if is_notification {
                return DispatchOutcome::NotificationAck;
            }
            return DispatchOutcome::Response {
                body: rpc_error(id, -32000, "MCP server disabled"),
                session_id: None,
            };
        }

        if is_notification {
            return DispatchOutcome::NotificationAck;
        }

        let params = req.get("params").cloned().unwrap_or_else(|| json!({}));
        match method {
            "initialize" => {
                let requested = params.get("protocolVersion").and_then(Value::as_str);
                let version = negotiate_protocol_version(requested);
                let sid = next_session_id();
                DispatchOutcome::Response {
                    body: rpc_ok(
                        id,
                        json!({
                            "protocolVersion": version,
                            "serverInfo": {
                                "name": "kava-mcp",
                                "version": env!("CARGO_PKG_VERSION")
                            },
                            "capabilities": {
                                "tools": { "listChanged": false },
                                "resources": { "subscribe": false, "listChanged": false },
                                "prompts": { "listChanged": false }
                            },
                            "instructions": SERVER_INSTRUCTIONS
                        }),
                    ),
                    session_id: Some(sid),
                }
            }
            "ping" => DispatchOutcome::Response {
                body: rpc_ok(id, json!({})),
                session_id: None,
            },
            "tools/list" => DispatchOutcome::Response {
                body: rpc_ok(id, json!({ "tools": tool_schemas() })),
                session_id: None,
            },
            "tools/call" => DispatchOutcome::Response {
                body: self.handle_tool_call(id, params),
                session_id: None,
            },
            "resources/list" => DispatchOutcome::Response {
                body: rpc_ok(id, json!({ "resources": [] })),
                session_id: None,
            },
            "prompts/list" => DispatchOutcome::Response {
                body: rpc_ok(id, json!({ "prompts": [] })),
                session_id: None,
            },
            _ => DispatchOutcome::Response {
                body: rpc_error(id, -32601, &format!("method not found: {method}")),
                session_id: None,
            },
        }
    }

    fn handle_tool_call(&self, id: Value, params: Value) -> Value {
        let Some(name) = params.get("name").and_then(Value::as_str) else {
            return rpc_error(id, -32602, "missing tool name");
        };
        let args = params.get("arguments").cloned().unwrap_or_else(|| json!({}));

        let result = match name {
            "workspace_status" => self.tool_workspace_status(),
            "project_info" => self.tool_project_info(),
            "get_project_config" => self.tool_get_project_config(),
            "update_project_config" => self.tool_update_project_config(args),
            "list_run_configs" => self.tool_list_run_configs(),
            "upsert_run_config" => self.tool_upsert_run_config(args),
            "run_configuration" => self.tool_run_configuration(args),
            "run_console_task" => self.tool_run_console_task(args),
            "create_project" => self.tool_create_project(args),
            "import_project" => self.tool_import_project(args),
            "delete_project" => self.tool_delete_project(args),
            "create_file" => self.tool_create_file(args),
            "delete_file" => self.tool_delete_file(args),
            "read_structure" => self.tool_read_structure(args),
            "apply_edit" => self.tool_apply_edit(args),
            "edit_ast_range" => self.tool_edit_ast_range(args),
            "get_edit_history" => self.tool_get_edit_history(args),
            "undo_edit" => self.tool_undo_edit(args),
            "redo_edit" => self.tool_redo_edit(args),
            "get_diagnostics" => self.tool_get_diagnostics(args),
            "goto_definition" => self.tool_goto_definition(args),
            "find_references" => self.tool_find_references(args),
            "type_hierarchy" => self.tool_type_hierarchy(args),
            "hover_type" => self.tool_hover_type(args),
            "workspace_symbols" => self.tool_workspace_symbols(args),
            "run_maven_task" => self.tool_run_maven_task(args),
            "run_gradle_task" => self.tool_run_gradle_task(args),
            "run_tests" => self.tool_run_tests(args),
            _ => return rpc_error(id, -32601, &format!("unknown tool: {name}")),
        };

        match result {
            Ok(payload) => rpc_ok(
                id,
                json!({
                    "content": [{
                        "type": "text",
                        "text": serde_json::to_string(&payload).unwrap_or_default()
                    }]
                }),
            ),
            Err(msg) => rpc_ok(
                id,
                json!({
                    "content": [{
                        "type": "text",
                        "text": msg
                    }],
                    "isError": true
                }),
            ),
        }
    }

    fn ensure_workspace_open(&self) -> Result<(), String> {
        if !self.host.is_workspace_open() {
            return Err(
                "No active project open; call create_project or import_project from home screen first."
                    .to_string(),
            );
        }
        Ok(())
    }

    fn ensure_no_workspace_open(&self) -> Result<(), String> {
        if self.host.is_workspace_open() {
            let root = self.workspace_root.read().display().to_string();
            return Err(format!(
                "Project already open at `{root}`; work inside active workspace or close it in KavaIDE first."
            ));
        }
        Ok(())
    }

    fn tool_workspace_status(&self) -> Result<Value, String> {
        let open = self.host.is_workspace_open();
        let root = if open {
            Some(self.workspace_root.read().clone())
        } else {
            None
        };
        let edit_mode = self.config.read().edit_mode;
        let lsp_snap = self.lsp.read().status();
        let open_docs: Vec<Value> = self
            .store
            .read()
            .list_documents()
            .into_iter()
            .map(|d| {
                json!({
                    "id": d.id,
                    "path": d.path,
                    "version": d.version,
                    "dirty": d.dirty
                })
            })
            .collect();

        Ok(json!({
            "workspace_open": open,
            "workspace_root": root,
            "edit_mode": edit_mode,
            "lsp_state": lsp_snap.state,
            "lsp_backend": lsp_snap.backend_id,
            "open_docs": open_docs
        }))
    }

    fn tool_project_info(&self) -> Result<Value, String> {
        let mut status = self.tool_workspace_status()?;
        if self.host.is_workspace_open() {
            if let Ok(cfg) = self.host.get_project_config() {
                if let Some(obj) = status.as_object_mut() {
                    obj.insert("project_config".to_string(), cfg);
                }
            }
        }
        Ok(status)
    }

    fn tool_get_project_config(&self) -> Result<Value, String> {
        self.ensure_workspace_open()?;
        self.host.get_project_config()
    }

    fn tool_update_project_config(&self, args: Value) -> Result<Value, String> {
        self.ensure_workspace_open()?;
        let patch = args.get("patch").cloned().unwrap_or(args);
        if !patch.is_object() {
            return Err("update_project_config expects a JSON object patch".to_string());
        }
        self.host.update_project_config(patch)
    }

    fn tool_list_run_configs(&self) -> Result<Value, String> {
        self.ensure_workspace_open()?;
        self.host.list_run_configs()
    }

    fn tool_upsert_run_config(&self, args: Value) -> Result<Value, String> {
        self.ensure_workspace_open()?;
        let cfg = args.get("config").cloned().unwrap_or(args);
        if !cfg.is_object() {
            return Err("upsert_run_config expects a RunConfiguration JSON object".to_string());
        }
        self.host.upsert_run_config(cfg)
    }

    fn tool_run_configuration(&self, args: Value) -> Result<Value, String> {
        self.ensure_workspace_open()?;
        let target = args
            .get("config_id")
            .or_else(|| args.get("id"))
            .or_else(|| args.get("name"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or("missing config_id, id, or name")?;
        self.save_all_dirty_docs();
        self.host.run_configuration(target)
    }

    fn tool_run_console_task(&self, args: Value) -> Result<Value, String> {
        self.ensure_workspace_open()?;
        let task = args
            .get("task")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or("missing task")?;
        self.save_all_dirty_docs();
        self.host.run_console_task(task)
    }

    fn tool_create_project(&self, args: Value) -> Result<Value, String> {
        self.ensure_no_workspace_open()?;
        let parent_dir = args
            .get("parent_dir")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or("missing parent_dir")?
            .to_string();
        let name = args
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or("missing name")?
            .to_string();
        let kind = args
            .get("kind")
            .and_then(Value::as_str)
            .unwrap_or("Maven")
            .to_string();

        let req = CreateProjectRequest {
            parent_dir,
            name,
            kind,
            package_name: args
                .get("package_name")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
            group_id: args
                .get("group_id")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
            java_version: args
                .get("java_version")
                .and_then(Value::as_u64)
                .map(|v| v as u32),
            create_git: args
                .get("create_git")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            add_sample_code: args
                .get("add_sample_code")
                .and_then(Value::as_bool)
                .unwrap_or(true),
        };
        let created = self.host.create_project(req)?;
        Ok(json!({
            "workspace_open": true,
            "workspace_root": created
        }))
    }

    fn tool_import_project(&self, args: Value) -> Result<Value, String> {
        self.ensure_no_workspace_open()?;
        let raw = args
            .get("path")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or("missing path")?;
        let opened = self.host.open_project(Path::new(raw))?;
        Ok(json!({
            "workspace_open": true,
            "workspace_root": opened
        }))
    }

    fn tool_delete_project(&self, args: Value) -> Result<Value, String> {
        let confirm = args
            .get("confirm")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if !confirm {
            return Err("delete_project requires confirm=true".to_string());
        }
        let raw = args
            .get("path")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or("missing path")?;
        let target = Path::new(raw);

        if self.host.is_workspace_open() {
            let active = canonical_or_norm(&self.workspace_root.read());
            let cand = canonical_or_norm(target);
            if cand == active {
                return Err(
                    "Cannot delete currently open project; close it in KavaIDE first.".to_string(),
                );
            }
        }
        self.host.delete_project(target)?;
        Ok(json!({
            "deleted": raw
        }))
    }

    fn tool_create_file(&self, args: Value) -> Result<Value, String> {
        self.ensure_workspace_open()?;
        let path = self.resolve_workspace_scoped_path(&args)?;
        let content = args
            .get("content")
            .and_then(Value::as_str)
            .unwrap_or("");
        let overwrite = args
            .get("overwrite")
            .and_then(Value::as_bool)
            .unwrap_or(false);

        if path.exists() && !overwrite {
            return Err(format!(
                "file already exists: {} (set overwrite=true to replace)",
                path.display()
            ));
        }
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        std::fs::write(&path, content).map_err(|e| e.to_string())?;

        let (doc_id, version) = {
            let mut store = self.store.write();
            let existing = store.close_by_path(&path);
            let _ = existing;
            let doc_id = store.open_file(path.clone()).map_err(format_editor_err)?;
            let version = store.get(doc_id).map(|d| d.version()).unwrap_or(0);
            (doc_id, version)
        };
        self.host.notify_files_changed();

        Ok(json!({
            "doc_id": doc_id,
            "doc_version": version,
            "path": path
        }))
    }

    fn tool_delete_file(&self, args: Value) -> Result<Value, String> {
        self.ensure_workspace_open()?;
        let path = self.resolve_workspace_scoped_path(&args)?;
        if !path.exists() {
            return Err(format!("file not found: {}", path.display()));
        }
        if path.is_dir() {
            return Err(format!("target is a directory, not a file: {}", path.display()));
        }
        self.store.write().close_by_path(&path);
        std::fs::remove_file(&path).map_err(|e| e.to_string())?;
        self.host.notify_files_changed();

        Ok(json!({
            "deleted": path
        }))
    }

    fn tool_read_structure(&self, args: Value) -> Result<Value, String> {
        self.ensure_workspace_open()?;
        let path = self.resolve_path(&args)?;
        let symbol = args.get("symbol").and_then(Value::as_str);
        let start_line = args.get("start_line").and_then(Value::as_u64).map(|v| v as usize);
        let end_line = args.get("end_line").and_then(Value::as_u64).map(|v| v as usize);
        let has_range = start_line.is_some() || end_line.is_some();
        let include_outline = args
            .get("include_outline")
            .and_then(Value::as_bool)
            .unwrap_or(symbol.is_none() && !has_range);

        let (doc_id, version, text) = self.load_document_snapshot(&path)?;

        let symbol_info = if let Some(sym_path) = symbol {
            let found = find_java_symbol(&text, sym_path).ok_or_else(|| {
                format!(
                    "symbol `{sym_path}` not found in {}; call read_structure(path) without symbol to inspect outline",
                    path.display()
                )
            })?;
            let snippet = text
                .get(found.start_byte..found.end_byte)
                .unwrap_or("")
                .to_string();
            Some(json!({
                "symbol": found,
                "source": snippet
            }))
        } else {
            None
        };

        let line_slice = if has_range {
            Some(extract_line_slice(&text, start_line, end_line))
        } else {
            None
        };

        let mut out = serde_json::Map::new();
        out.insert("doc_id".to_string(), json!(doc_id));
        out.insert("doc_version".to_string(), json!(version));
        out.insert("path".to_string(), json!(path));
        if include_outline {
            out.insert("outline".to_string(), json!(extract_java_outline(&text)));
        }
        if let Some(info) = symbol_info {
            out.insert("matched_symbol".to_string(), info);
        }
        if let Some(slice) = line_slice {
            out.insert("lines".to_string(), slice);
        }
        Ok(Value::Object(out))
    }

    fn tool_apply_edit(&self, args: Value) -> Result<Value, String> {
        self.ensure_workspace_open()?;
        let path = self.resolve_path(&args)?;
        let start_char = args
            .get("start_char")
            .and_then(Value::as_u64)
            .ok_or("missing start_char")? as usize;
        let end_char = args
            .get("end_char")
            .and_then(Value::as_u64)
            .ok_or("missing end_char")? as usize;
        let replacement = args
            .get("replacement")
            .and_then(Value::as_str)
            .ok_or("missing replacement")?;
        let expected_version = args.get("expected_version").and_then(Value::as_u64);
        let description = args
            .get("description")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);
        let save = args.get("save").and_then(Value::as_bool).unwrap_or(true);

        let (doc_id, outcome, saved) = {
            let mut store = self.store.write();
            let doc_id = store.open_file(path).map_err(format_editor_err)?;
            let outcome = store
                .apply_or_stage_agent_edit(
                    doc_id,
                    expected_version,
                    start_char,
                    end_char,
                    replacement,
                    description,
                )
                .map_err(format_editor_err)?;
            let saved = if save && matches!(outcome, AgentEditOutcome::Applied { .. }) {
                store.save_document(doc_id).map_err(format_editor_err)?;
                true
            } else {
                false
            };
            (doc_id, outcome, saved)
        };

        if let AgentEditOutcome::Applied { version } = outcome {
            (self.on_doc_changed)(doc_id, version);
        }

        Ok(json!({
            "doc_id": doc_id,
            "outcome": outcome,
            "saved": saved
        }))
    }

    fn tool_edit_ast_range(&self, args: Value) -> Result<Value, String> {
        self.ensure_workspace_open()?;
        let path = self.resolve_path(&args)?;
        let symbol = args
            .get("symbol")
            .and_then(Value::as_str)
            .ok_or("missing symbol")?;
        let replacement = args
            .get("replacement")
            .and_then(Value::as_str)
            .ok_or("missing replacement")?;
        let expected_version = args.get("expected_version").and_then(Value::as_u64);
        let description = args
            .get("description")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned)
            .or_else(|| Some(format!("edit_ast_range:{symbol}")));
        let save = args.get("save").and_then(Value::as_bool).unwrap_or(true);

        let (doc_id, outcome, saved) = {
            let mut store = self.store.write();
            let doc_id = store.open_file(path.clone()).map_err(format_editor_err)?;
            let (start_char, end_char) = {
                let doc = store
                    .get(doc_id)
                    .ok_or_else(|| format!("document {doc_id} missing"))?;
                let text = doc.rope().to_string();
                let found = find_java_symbol(&text, symbol).ok_or_else(|| {
                    format!(
                        "symbol `{symbol}` not found in {}; call read_structure(path) to inspect valid symbol paths",
                        path.display()
                    )
                })?;
                let sc = doc.byte_to_char(found.start_byte).map_err(format_editor_err)?;
                let ec = doc.byte_to_char(found.end_byte).map_err(format_editor_err)?;
                (sc, ec)
            };

            let outcome = store
                .apply_or_stage_agent_edit(
                    doc_id,
                    expected_version,
                    start_char,
                    end_char,
                    replacement,
                    description,
                )
                .map_err(format_editor_err)?;
            let saved = if save && matches!(outcome, AgentEditOutcome::Applied { .. }) {
                store.save_document(doc_id).map_err(format_editor_err)?;
                true
            } else {
                false
            };
            (doc_id, outcome, saved)
        };

        if let AgentEditOutcome::Applied { version } = outcome {
            (self.on_doc_changed)(doc_id, version);
        }

        Ok(json!({
            "doc_id": doc_id,
            "symbol": symbol,
            "outcome": outcome,
            "saved": saved
        }))
    }

    fn tool_get_edit_history(&self, args: Value) -> Result<Value, String> {
        self.ensure_workspace_open()?;
        let path = self.resolve_path(&args)?;
        let since_version = args.get("since_version").and_then(Value::as_u64);
        let limit = args.get("limit").and_then(Value::as_u64).unwrap_or(20) as usize;

        let mut store = self.store.write();
        let doc_id = store.open_file(path.clone()).map_err(format_editor_err)?;
        let (version, can_undo, can_redo) = {
            let doc = store
                .get(doc_id)
                .ok_or_else(|| format!("document {doc_id} missing"))?;
            (doc.version(), doc.can_undo(), doc.can_redo())
        };
        let history = store.edit_history_since(doc_id, since_version, limit);
        let author_marks = store.author_marks(doc_id, Some(EditAuthor::Agent));

        Ok(json!({
            "doc_id": doc_id,
            "path": path,
            "doc_version": version,
            "can_undo": can_undo,
            "can_redo": can_redo,
            "author_marks": author_marks,
            "history": history
        }))
    }

    fn tool_undo_edit(&self, args: Value) -> Result<Value, String> {
        self.ensure_workspace_open()?;
        let path = self.resolve_path(&args)?;
        let (doc_id, outcome) = {
            let mut store = self.store.write();
            let doc_id = store.open_file(path).map_err(format_editor_err)?;
            let outcome = store.undo(doc_id).map_err(format_editor_err)?;
            (doc_id, outcome)
        };
        (self.on_doc_changed)(doc_id, outcome.version);
        Ok(json!({
            "doc_id": doc_id,
            "outcome": outcome
        }))
    }

    fn tool_redo_edit(&self, args: Value) -> Result<Value, String> {
        self.ensure_workspace_open()?;
        let path = self.resolve_path(&args)?;
        let (doc_id, outcome) = {
            let mut store = self.store.write();
            let doc_id = store.open_file(path).map_err(format_editor_err)?;
            let outcome = store.redo(doc_id).map_err(format_editor_err)?;
            (doc_id, outcome)
        };
        (self.on_doc_changed)(doc_id, outcome.version);
        Ok(json!({
            "doc_id": doc_id,
            "outcome": outcome
        }))
    }

    fn tool_get_diagnostics(&self, args: Value) -> Result<Value, String> {
        self.ensure_workspace_open()?;
        let path = self.resolve_path(&args)?;
        let (_doc_id, version, text) = self.load_document_snapshot(&path)?;

        let mut diagnostics: Vec<Diagnostic> = self.lsp.read().diagnostics(&path);
        if let Some(lang) = SupportedLanguage::from_path(&path) {
            for err in syntax_errors(lang, &text) {
                diagnostics.push(Diagnostic {
                    range: Range {
                        start: Position {
                            line: err.line as u32,
                            character: err.column as u32,
                        },
                        end: Position {
                            line: err.end_line as u32,
                            character: err.end_column as u32,
                        },
                    },
                    severity: DiagnosticSeverity::Error,
                    message: err.message,
                    source: "kava-syntax".to_string(),
                });
            }
        }

        Ok(json!({
            "path": path,
            "doc_version": version,
            "lsp_backend": self.lsp.read().backend_id(),
            "diagnostics": diagnostics
        }))
    }

    fn tool_goto_definition(&self, args: Value) -> Result<Value, String> {
        self.ensure_workspace_open()?;
        let path = self.resolve_path(&args)?;
        let pos = required_position(&args)?;

        let loc = self
            .lsp
            .read()
            .goto_definition(&path, pos)
            .map_err(|e| format!("LSP goto_definition failed: {e}"))?;

        Ok(json!({
            "location": loc,
            "lsp_backend": self.lsp.read().backend_id()
        }))
    }

    fn tool_find_references(&self, args: Value) -> Result<Value, String> {
        self.ensure_workspace_open()?;
        let path = self.resolve_path(&args)?;
        let pos = required_position(&args)?;
        let include_declaration = args
            .get("include_declaration")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let refs = self
            .lsp
            .read()
            .find_references(&path, pos, include_declaration)
            .map_err(|e| format!("LSP find_references failed: {e}"))?;
        Ok(json!({
            "count": refs.len(),
            "references": refs,
            "lsp_backend": self.lsp.read().backend_id()
        }))
    }

    fn tool_type_hierarchy(&self, args: Value) -> Result<Value, String> {
        self.ensure_workspace_open()?;
        let path = self.resolve_path(&args)?;
        let pos = required_position(&args)?;
        let dir = match args
            .get("direction")
            .and_then(Value::as_str)
            .unwrap_or("both")
        {
            "supertypes" => TypeHierarchyDirection::Supertypes,
            "subtypes" => TypeHierarchyDirection::Subtypes,
            _ => TypeHierarchyDirection::Both,
        };
        let hierarchy = self
            .lsp
            .read()
            .type_hierarchy(&path, pos, dir)
            .map_err(|e| format!("LSP type_hierarchy failed: {e}"))?;
        Ok(json!({
            "hierarchy": hierarchy,
            "lsp_backend": self.lsp.read().backend_id()
        }))
    }

    fn tool_hover_type(&self, args: Value) -> Result<Value, String> {
        self.ensure_workspace_open()?;
        let path = self.resolve_path(&args)?;
        let pos = required_position(&args)?;
        let hover = self
            .lsp
            .read()
            .hover(&path, pos)
            .map_err(|e| format!("LSP hover_type failed: {e}"))?;
        Ok(json!({
            "hover": hover,
            "lsp_backend": self.lsp.read().backend_id()
        }))
    }

    fn tool_workspace_symbols(&self, args: Value) -> Result<Value, String> {
        self.ensure_workspace_open()?;
        let query = args
            .get("query")
            .and_then(Value::as_str)
            .ok_or("missing query")?;
        let symbols = self
            .lsp
            .read()
            .workspace_symbols(query)
            .map_err(|e| format!("LSP workspace_symbols failed: {e}"))?;
        Ok(json!({
            "count": symbols.len(),
            "symbols": symbols,
            "lsp_backend": self.lsp.read().backend_id()
        }))
    }

    fn tool_run_maven_task(&self, args: Value) -> Result<Value, String> {
        self.ensure_workspace_open()?;
        let task = args
            .get("task")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .ok_or("missing task")?;
        self.save_all_dirty_docs();
        let root = self.resolve_workspace_root(&args);
        let extra = string_array_arg(&args, "args");
        Ok(serde_json::to_value(run_maven_task(&root, task, &extra)).unwrap_or(Value::Null))
    }

    fn tool_run_gradle_task(&self, args: Value) -> Result<Value, String> {
        self.ensure_workspace_open()?;
        let task = args
            .get("task")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .ok_or("missing task")?;
        self.save_all_dirty_docs();
        let root = self.resolve_workspace_root(&args);
        let extra = string_array_arg(&args, "args");
        Ok(serde_json::to_value(run_gradle_task(&root, task, &extra)).unwrap_or(Value::Null))
    }

    fn tool_run_tests(&self, args: Value) -> Result<Value, String> {
        self.ensure_workspace_open()?;
        self.save_all_dirty_docs();
        let root = self.resolve_workspace_root(&args);
        let filter = args.get("filter").and_then(Value::as_str);
        Ok(serde_json::to_value(run_tests(&root, filter)).unwrap_or(Value::Null))
    }

    fn save_all_dirty_docs(&self) {
        let mut store = self.store.write();
        let dirty_ids: Vec<DocumentId> = store
            .list_documents()
            .into_iter()
            .filter(|d| d.dirty && d.path.is_some())
            .map(|d| d.id)
            .collect();
        for id in dirty_ids {
            let _ = store.save_document(id);
        }
    }

    fn resolve_path(&self, args: &Value) -> Result<PathBuf, String> {
        let raw = args
            .get("path")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or("missing path")?;
        let p = strip_unc_prefix(PathBuf::from(raw));
        if p.is_absolute() {
            Ok(p)
        } else {
            Ok(strip_unc_prefix(self.workspace_root.read().clone()).join(p))
        }
    }

    fn resolve_workspace_scoped_path(&self, args: &Value) -> Result<PathBuf, String> {
        let candidate = self.resolve_path(args)?;
        let root = canonical_or_norm(&self.workspace_root.read());
        let norm_cand = lexical_normalize(&candidate);
        if !norm_cand.starts_with(&root) {
            return Err(format!(
                "path `{}` escapes active workspace root `{}`",
                candidate.display(),
                root.display()
            ));
        }
        Ok(norm_cand)
    }

    fn resolve_workspace_root(&self, args: &Value) -> PathBuf {
        if let Some(p) = args.get("workspace_root").and_then(Value::as_str) {
            if !p.trim().is_empty() {
                return PathBuf::from(p);
            }
        }
        self.workspace_root.read().clone()
    }

    fn load_document_snapshot(&self, path: &PathBuf) -> Result<(DocumentId, u64, String), String> {
        let mut store = self.store.write();
        let doc_id = store.open_file(path.clone()).map_err(format_editor_err)?;
        let doc = store
            .get(doc_id)
            .ok_or_else(|| format!("document {doc_id} missing"))?;
        Ok((doc_id, doc.version(), doc.rope().to_string()))
    }
}

fn strip_unc_prefix(p: PathBuf) -> PathBuf {
    let s = p.to_string_lossy();
    if let Some(stripped) = s.strip_prefix(r"\\?\") {
        PathBuf::from(stripped)
    } else {
        p
    }
}

fn canonical_or_norm(path: &Path) -> PathBuf {
    std::fs::canonicalize(path)
        .map(strip_unc_prefix)
        .unwrap_or_else(|_| lexical_normalize(path))
}

fn lexical_normalize(path: &Path) -> PathBuf {
    let clean = strip_unc_prefix(path.to_path_buf());
    let abs = if clean.is_absolute() {
        clean
    } else {
        strip_unc_prefix(
            std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")),
        )
        .join(clean)
    };
    let mut out = PathBuf::new();
    for comp in abs.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

fn negotiate_protocol_version(requested: Option<&str>) -> &'static str {
    if let Some(req) = requested {
        if let Some(&matched) = SUPPORTED_PROTOCOL_VERSIONS.iter().find(|&&v| v == req) {
            return matched;
        }
    }
    DEFAULT_PROTOCOL_VERSION
}

fn next_session_id() -> String {
    let seq = SESSION_SEQ.fetch_add(1, Ordering::Relaxed);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0);
    format!("kava-{:x}-{:x}", nanos, seq)
}

fn extract_line_slice(text: &str, start_line: Option<usize>, end_line: Option<usize>) -> Value {
    let all_lines: Vec<&str> = text.lines().collect();
    let total_lines = all_lines.len();
    if total_lines == 0 {
        return json!({
            "start_line": 0,
            "end_line": 0,
            "total_lines": 0,
            "text": ""
        });
    }
    let start = start_line.unwrap_or(0).min(total_lines - 1);
    let end = end_line.unwrap_or(total_lines - 1).min(total_lines - 1);
    let (s, e) = if start <= end { (start, end) } else { (start, start) };
    let slice_text = all_lines[s..=e].join("\n");
    json!({
        "start_line": s,
        "end_line": e,
        "total_lines": total_lines,
        "text": slice_text
    })
}

fn required_position(args: &Value) -> Result<Position, String> {
    let line = args
        .get("line")
        .and_then(Value::as_u64)
        .ok_or("missing line (0-based)")? as u32;
    let character = args
        .get("character")
        .and_then(Value::as_u64)
        .ok_or("missing character (0-based)")? as u32;
    Ok(Position { line, character })
}

fn string_array_arg(args: &Value, key: &str) -> Vec<String> {
    args.get(key)
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(ToOwned::to_owned)
                .collect()
        })
        .unwrap_or_default()
}

fn format_editor_err(err: EditorError) -> String {
    match &err {
        EditorError::VersionConflict { .. } => {
            format!("{err}; call read_structure(path) to get latest doc_version")
        }
        _ => err.to_string(),
    }
}

fn rpc_ok(id: Value, result: Value) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "result": result
    })
}

fn rpc_error(id: Value, code: i32, message: &str) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": {
            "code": code,
            "message": message
        }
    })
}

fn tool_schemas() -> Value {
    json!([
        {
            "name": "workspace_status",
            "description": "Returns workspace_open, workspace_root, edit_mode (Direct/Review), LSP state, and open Rope buffers.",
            "inputSchema": { "type": "object", "properties": {} }
        },
        {
            "name": "get_project_config",
            "description": "Returns active project configuration (.kava/project.json: jdk_path, memory_profile, compiler, maven, gradle, build_path).",
            "inputSchema": { "type": "object", "properties": {} }
        },
        {
            "name": "update_project_config",
            "description": "Merges a JSON patch into active project config (.kava/project.json), saves it, and syncs JDT.LS when possible.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "patch": { "type": "object", "description": "Partial ProjectConfig fields to merge (e.g. jdk_path, memory_profile, gradle, maven, compiler)." }
                },
                "required": ["patch"]
            }
        },
        {
            "name": "list_run_configs",
            "description": "Lists saved Run/Debug Configurations (.kava/run_configs.json) for the active project.",
            "inputSchema": { "type": "object", "properties": {} }
        },
        {
            "name": "upsert_run_config",
            "description": "Creates or updates a RunConfiguration in .kava/run_configs.json and refreshes IDE run dropdown.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "config": { "type": "object", "description": "RunConfiguration object (id, name, kind, vm_options, program_args, env, working_dir, jdk_path)." }
                },
                "required": ["config"]
            }
        },
        {
            "name": "run_configuration",
            "description": "Saves dirty buffers, starts a RunConfiguration by config_id or name, and opens KavaIDE's Run console tab.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "config_id": { "type": "string", "description": "Run configuration id (e.g. 'default-main')." },
                    "name": { "type": "string", "description": "Optional fallback match by configuration name." }
                }
            }
        },
        {
            "name": "run_console_task",
            "description": "Saves dirty buffers, runs a Gradle or Maven task streaming live into KavaIDE's Gradle/Maven console tab (e.g. 'build', 'runClient', 'test').",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "task": { "type": "string", "description": "Gradle or Maven task name." }
                },
                "required": ["task"]
            }
        },
        {
            "name": "create_project",
            "description": "Scaffolds and opens a new Java project when on Home screen (fails if a project is already open).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "parent_dir": { "type": "string" },
                    "name": { "type": "string" },
                    "kind": { "type": "string", "enum": ["Plain", "Maven", "Gradle", "Empty"] },
                    "package_name": { "type": "string" },
                    "group_id": { "type": "string" },
                    "java_version": { "type": "integer" },
                    "create_git": { "type": "boolean" },
                    "add_sample_code": { "type": "boolean" }
                },
                "required": ["parent_dir", "name"]
            }
        },
        {
            "name": "import_project",
            "description": "Opens an existing project folder when on Home screen (fails if a project is already open).",
            "inputSchema": {
                "type": "object",
                "properties": { "path": { "type": "string" } },
                "required": ["path"]
            }
        },
        {
            "name": "delete_project",
            "description": "Deletes a closed project directory from disk (requires confirm=true; cannot delete active open project).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string" },
                    "confirm": { "type": "boolean" }
                },
                "required": ["path", "confirm"]
            }
        },
        {
            "name": "create_file",
            "description": "Creates a file inside active workspace_root, loads it into Rope, and refreshes UI file tree.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string" },
                    "content": { "type": "string" },
                    "overwrite": { "type": "boolean" }
                },
                "required": ["path"]
            }
        },
        {
            "name": "delete_file",
            "description": "Deletes a file inside active workspace_root, closing its Rope buffer and refreshing UI file tree.",
            "inputSchema": {
                "type": "object",
                "properties": { "path": { "type": "string" } },
                "required": ["path"]
            }
        },
        {
            "name": "read_structure",
            "description": "Reads Java AST outline, symbol source ('Class.method'), or 0-based line slice from live Rope buffer.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "Absolute or workspace-relative file path." },
                    "symbol": { "type": "string", "description": "Dot-path AST symbol (e.g. 'Calculator.add')." },
                    "start_line": { "type": "integer", "description": "0-based inclusive start line for bounded read." },
                    "end_line": { "type": "integer", "description": "0-based inclusive end line." },
                    "include_outline": { "type": "boolean", "description": "Include AST outline when symbol or line range is set (default false)." }
                },
                "required": ["path"]
            }
        },
        {
            "name": "apply_edit",
            "description": "Applies atomic char-range edit to live Rope buffer (or stages in Review mode). Use expected_version from read_structure.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string" },
                    "start_char": { "type": "integer" },
                    "end_char": { "type": "integer" },
                    "replacement": { "type": "string" },
                    "expected_version": { "type": "integer" },
                    "description": { "type": "string" },
                    "save": { "type": "boolean", "description": "Flush buffer to disk in Direct mode (default true)." }
                },
                "required": ["path", "start_char", "end_char", "replacement"]
            }
        },
        {
            "name": "edit_ast_range",
            "description": "Replaces a named Java AST symbol ('Class.method' or 'method') atomically in live Rope buffer. Preferred over apply_edit.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string" },
                    "symbol": { "type": "string" },
                    "replacement": { "type": "string" },
                    "expected_version": { "type": "integer" },
                    "description": { "type": "string" },
                    "save": { "type": "boolean", "description": "Flush buffer to disk in Direct mode (default true)." }
                },
                "required": ["path", "symbol", "replacement"]
            }
        },
        {
            "name": "get_edit_history",
            "description": "Returns User/Agent edit history (line ranges, versions, descriptions) and active Agent highlight marks for cowork.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string" },
                    "since_version": { "type": "integer" },
                    "limit": { "type": "integer" }
                },
                "required": ["path"]
            }
        },
        {
            "name": "undo_edit",
            "description": "Undoes the latest edit group (User or Agent) on a Rope buffer and syncs UI/LSP.",
            "inputSchema": {
                "type": "object",
                "properties": { "path": { "type": "string" } },
                "required": ["path"]
            }
        },
        {
            "name": "redo_edit",
            "description": "Redoes the latest undone edit group on a Rope buffer and syncs UI/LSP.",
            "inputSchema": {
                "type": "object",
                "properties": { "path": { "type": "string" } },
                "required": ["path"]
            }
        },
        {
            "name": "get_diagnostics",
            "description": "Returns syntax and Java LSP diagnostics for a file.",
            "inputSchema": {
                "type": "object",
                "properties": { "path": { "type": "string" } },
                "required": ["path"]
            }
        },
        {
            "name": "goto_definition",
            "description": "Resolves definition location for a symbol at 0-based line/character via Java LSP.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string" },
                    "line": { "type": "integer" },
                    "character": { "type": "integer" }
                },
                "required": ["path", "line", "character"]
            }
        },
        {
            "name": "find_references",
            "description": "Finds workspace references to symbol at 0-based line/character via Java LSP.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string" },
                    "line": { "type": "integer" },
                    "character": { "type": "integer" },
                    "include_declaration": { "type": "boolean" }
                },
                "required": ["path", "line", "character"]
            }
        },
        {
            "name": "type_hierarchy",
            "description": "Resolves supertypes/subtypes for Java type at 0-based line/character.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string" },
                    "line": { "type": "integer" },
                    "character": { "type": "integer" },
                    "direction": { "type": "string", "enum": ["supertypes", "subtypes", "both"] }
                },
                "required": ["path", "line", "character"]
            }
        },
        {
            "name": "hover_type",
            "description": "Returns resolved type signature and Javadoc hover info at 0-based line/character.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string" },
                    "line": { "type": "integer" },
                    "character": { "type": "integer" }
                },
                "required": ["path", "line", "character"]
            }
        },
        {
            "name": "workspace_symbols",
            "description": "Searches classes, interfaces, and methods across the Java workspace via LSP.",
            "inputSchema": {
                "type": "object",
                "properties": { "query": { "type": "string" } },
                "required": ["query"]
            }
        },
        {
            "name": "run_maven_task",
            "description": "Runs Maven task and returns parsed compiler errors and test failures only.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "task": { "type": "string" },
                    "workspace_root": { "type": "string" },
                    "args": { "type": "array", "items": { "type": "string" } }
                },
                "required": ["task"]
            }
        },
        {
            "name": "run_gradle_task",
            "description": "Runs Gradle task and returns parsed compiler errors and test failures only.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "task": { "type": "string" },
                    "workspace_root": { "type": "string" },
                    "args": { "type": "array", "items": { "type": "string" } }
                },
                "required": ["task"]
            }
        },
        {
            "name": "run_tests",
            "description": "Runs Maven/Gradle tests with optional filter and returns only parsed failures.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "filter": { "type": "string" },
                    "workspace_root": { "type": "string" }
                }
            }
        }
    ])
}

#[cfg(test)]
mod tests {
    use super::*;
    use kava_java_lsp::StubJavaLspBackend;

    fn setup_dispatcher_with_root(
        mode: AgentEditMode,
        root: PathBuf,
        open: bool,
    ) -> (McpDispatcher, Arc<RwLock<DocumentStore>>, Arc<AtomicU64>) {
        let mut store = DocumentStore::new();
        store.set_mode(mode);
        let store = Arc::new(RwLock::new(store));
        let lsp: Arc<RwLock<dyn JavaLspBackend>> = Arc::new(RwLock::new(StubJavaLspBackend));
        let config = Arc::new(RwLock::new(McpServerConfig {
            enabled: true,
            edit_mode: mode,
        }));
        let notified = Arc::new(AtomicU64::new(0));
        let notified_ref = Arc::clone(&notified);
        let cb: DocChangedCallback = Arc::new(move |_id, ver| {
            notified_ref.store(ver, Ordering::SeqCst);
        });
        let workspace_root = Arc::new(RwLock::new(root));
        let host = Arc::new(DefaultWorkspaceHost::new(Arc::clone(&workspace_root), open));
        (
            McpDispatcher::with_host(workspace_root, store.clone(), lsp, config, cb, host),
            store,
            notified,
        )
    }

    fn setup_dispatcher(
        mode: AgentEditMode,
    ) -> (McpDispatcher, Arc<RwLock<DocumentStore>>, Arc<AtomicU64>) {
        setup_dispatcher_with_root(mode, PathBuf::from("."), true)
    }

    fn parse_tool_json(resp: &Value) -> Value {
        let text = resp["result"]["content"][0]["text"]
            .as_str()
            .expect("missing tool content text");
        serde_json::from_str(text).expect("tool content text must be compact JSON")
    }

    #[test]
    fn toggle_off_rejects_mcp_calls() {
        let (dispatcher, _, _) = setup_dispatcher(AgentEditMode::Direct);
        dispatcher.set_enabled(false);

        let resp = dispatcher.handle_jsonrpc(json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/list"
        }));
        assert_eq!(resp["error"]["code"], -32000);

        dispatcher.set_enabled(true);
        let ok = dispatcher.handle_jsonrpc(json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/list"
        }));
        assert_eq!(ok["result"]["tools"].as_array().unwrap().len(), 27);
    }

    #[test]
    fn initialize_negotiates_version_instructions_and_notifications() {
        let (dispatcher, _, _) = setup_dispatcher(AgentEditMode::Direct);

        let init = dispatcher.handle_http_payload(json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": { "protocolVersion": "2025-06-18" }
        }));
        let DispatchOutcome::Response { body, session_id } = init else {
            panic!("expected initialize response");
        };
        assert_eq!(body["result"]["protocolVersion"], "2025-06-18");
        assert!(body["result"]["instructions"]
            .as_str()
            .unwrap()
            .contains("workspace_status"));
        assert!(session_id.is_some());

        let fallback = dispatcher.handle_http_payload(json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "initialize",
            "params": { "protocolVersion": "1999-01-01" }
        }));
        let DispatchOutcome::Response { body, .. } = fallback else {
            panic!("expected fallback response");
        };
        assert_eq!(body["result"]["protocolVersion"], "2025-03-26");

        let notif = dispatcher.handle_http_payload(json!({
            "jsonrpc": "2.0",
            "method": "notifications/initialized"
        }));
        assert_eq!(notif, DispatchOutcome::NotificationAck);

        let notif_batch = dispatcher.handle_http_payload(json!([
            { "jsonrpc": "2.0", "method": "notifications/initialized" },
            { "jsonrpc": "2.0", "method": "notifications/cancelled", "params": { "requestId": 1 } }
        ]));
        assert_eq!(notif_batch, DispatchOutcome::NotificationAck);

        let mixed = dispatcher.handle_http_payload(json!([
            { "jsonrpc": "2.0", "method": "notifications/initialized" },
            { "jsonrpc": "2.0", "id": 9, "method": "ping" }
        ]));
        let DispatchOutcome::Response { body, .. } = mixed else {
            panic!("expected batch response");
        };
        let arr = body.as_array().unwrap();
        assert_eq!(arr.len(), 1);
        assert_eq!(arr[0]["id"], 9);
    }

    #[test]
    fn project_lifecycle_and_active_workspace_lock() {
        let dir = tempfile::tempdir().unwrap();
        let closed_proj = dir.path().join("ClosedProj");
        std::fs::create_dir_all(&closed_proj).unwrap();

        let (dispatcher, _, _) =
            setup_dispatcher_with_root(AgentEditMode::Direct, dir.path().to_path_buf(), false);

        // From Home: file tools rejected until project is opened
        let blocked_read = dispatcher.handle_jsonrpc(json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": { "name": "read_structure", "arguments": { "path": "Main.java" } }
        }));
        assert_eq!(blocked_read["result"]["isError"], true);

        // From Home: create_project succeeds and transitions workspace_open=true
        let created = dispatcher.handle_jsonrpc(json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": {
                "name": "create_project",
                "arguments": { "parent_dir": dir.path(), "name": "ActiveApp", "kind": "Maven" }
            }
        }));
        let created_payload = parse_tool_json(&created);
        assert_eq!(created_payload["workspace_open"], true);

        // With active project open: import_project / create_project are blocked
        let blocked_import = dispatcher.handle_jsonrpc(json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": { "name": "import_project", "arguments": { "path": closed_proj } }
        }));
        assert_eq!(blocked_import["result"]["isError"], true);

        // delete_project requires confirm=true and blocks deleting active project
        let no_confirm = dispatcher.handle_jsonrpc(json!({
            "jsonrpc": "2.0",
            "id": 4,
            "method": "tools/call",
            "params": { "name": "delete_project", "arguments": { "path": closed_proj, "confirm": false } }
        }));
        assert_eq!(no_confirm["result"]["isError"], true);

        let active_del = dispatcher.handle_jsonrpc(json!({
            "jsonrpc": "2.0",
            "id": 5,
            "method": "tools/call",
            "params": {
                "name": "delete_project",
                "arguments": { "path": dir.path().join("ActiveApp"), "confirm": true }
            }
        }));
        assert_eq!(active_del["result"]["isError"], true);

        let closed_del = dispatcher.handle_jsonrpc(json!({
            "jsonrpc": "2.0",
            "id": 6,
            "method": "tools/call",
            "params": { "name": "delete_project", "arguments": { "path": closed_proj, "confirm": true } }
        }));
        assert!(closed_del["result"].get("isError").is_none());
        assert!(!closed_proj.exists());
    }

    #[test]
    fn create_delete_file_and_cowork_history_undo_redo() {
        let dir = tempfile::tempdir().unwrap();
        let (dispatcher, _, _) =
            setup_dispatcher_with_root(AgentEditMode::Direct, dir.path().to_path_buf(), true);

        // Path traversal outside workspace_root is blocked
        let escape = dispatcher.handle_jsonrpc(json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": { "name": "create_file", "arguments": { "path": "../outside.java", "content": "x" } }
        }));
        assert_eq!(escape["result"]["isError"], true);

        // Windows verbatim UNC prefix (\\?\) in workspace_root must not break relative create_file
        let unc_root = PathBuf::from(format!(r"\\?\{}", dir.path().display()));
        let (unc_disp, _, _) =
            setup_dispatcher_with_root(AgentEditMode::Direct, unc_root, true);
        let unc_created = unc_disp.handle_jsonrpc(json!({
            "jsonrpc": "2.0",
            "id": 100,
            "method": "tools/call",
            "params": { "name": "create_file", "arguments": { "path": "gradle.properties", "content": "org.gradle.daemon=true\n" } }
        }));
        assert!(unc_created["result"].get("isError").is_none());
        assert!(dir.path().join("gradle.properties").exists());

        let created = dispatcher.handle_jsonrpc(json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": {
                "name": "create_file",
                "arguments": {
                    "path": "src/App.java",
                    "content": "public class App {\n    public int f() {\n        return 1;\n    }\n}\n"
                }
            }
        }));
        assert_eq!(parse_tool_json(&created)["doc_version"], 0);

        let edited = dispatcher.handle_jsonrpc(json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": {
                "name": "edit_ast_range",
                "arguments": {
                    "path": "src/App.java",
                    "symbol": "App.f",
                    "replacement": "public int f() {\n        return 9;\n    }",
                    "expected_version": 0,
                    "save": true
                }
            }
        }));
        assert_eq!(parse_tool_json(&edited)["outcome"]["status"], "applied");

        let hist = dispatcher.handle_jsonrpc(json!({
            "jsonrpc": "2.0",
            "id": 4,
            "method": "tools/call",
            "params": { "name": "get_edit_history", "arguments": { "path": "src/App.java" } }
        }));
        let hist_payload = parse_tool_json(&hist);
        assert_eq!(hist_payload["history"].as_array().unwrap().len(), 1);
        assert_eq!(hist_payload["author_marks"].as_array().unwrap().len(), 1);
        assert_eq!(hist_payload["can_undo"], true);

        let undone = dispatcher.handle_jsonrpc(json!({
            "jsonrpc": "2.0",
            "id": 5,
            "method": "tools/call",
            "params": { "name": "undo_edit", "arguments": { "path": "src/App.java" } }
        }));
        assert_eq!(parse_tool_json(&undone)["outcome"]["version"], 0);

        let redone = dispatcher.handle_jsonrpc(json!({
            "jsonrpc": "2.0",
            "id": 6,
            "method": "tools/call",
            "params": { "name": "redo_edit", "arguments": { "path": "src/App.java" } }
        }));
        assert_eq!(parse_tool_json(&redone)["outcome"]["version"], 1);

        let deleted = dispatcher.handle_jsonrpc(json!({
            "jsonrpc": "2.0",
            "id": 7,
            "method": "tools/call",
            "params": { "name": "delete_file", "arguments": { "path": "src/App.java" } }
        }));
        assert!(deleted["result"].get("isError").is_none());
        assert!(!dir.path().join("src/App.java").exists());
    }

    #[test]
    fn read_structure_and_edit_ast_range_in_direct_and_review_modes() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("Demo.java");
        std::fs::write(
            &file,
            "public class Demo {\n    public int val() {\n        return 1;\n    }\n}\n",
        )
        .unwrap();

        let (dispatcher, store, notified) =
            setup_dispatcher_with_root(AgentEditMode::Direct, dir.path().to_path_buf(), true);

        let read_res = dispatcher.handle_jsonrpc(json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {
                "name": "read_structure",
                "arguments": { "path": "Demo.java", "symbol": "Demo.val" }
            }
        }));
        assert!(read_res["result"].get("structuredContent").is_none());
        let read_payload = parse_tool_json(&read_res);
        assert_eq!(read_payload["doc_version"], 0);
        assert!(read_payload.get("outline").is_none());
        assert!(read_payload["matched_symbol"]["source"]
            .as_str()
            .unwrap()
            .contains("return 1;"));

        let slice_res = dispatcher.handle_jsonrpc(json!({
            "jsonrpc": "2.0",
            "id": 10,
            "method": "tools/call",
            "params": {
                "name": "read_structure",
                "arguments": { "path": "Demo.java", "start_line": 1, "end_line": 2 }
            }
        }));
        let slice_payload = parse_tool_json(&slice_res);
        assert_eq!(slice_payload["lines"]["start_line"], 1);
        assert_eq!(slice_payload["lines"]["end_line"], 2);

        let edit_res = dispatcher.handle_jsonrpc(json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": {
                "name": "edit_ast_range",
                "arguments": {
                    "path": "Demo.java",
                    "symbol": "Demo.val",
                    "replacement": "public int val() {\n        return 42;\n    }",
                    "expected_version": 0,
                    "save": true
                }
            }
        }));
        let edit_payload = parse_tool_json(&edit_res);
        assert_eq!(edit_payload["outcome"]["status"], "applied");
        assert_eq!(edit_payload["saved"], true);
        assert_eq!(notified.load(Ordering::SeqCst), 1);

        let ws_res = dispatcher.handle_jsonrpc(json!({
            "jsonrpc": "2.0",
            "id": 20,
            "method": "tools/call",
            "params": { "name": "workspace_status", "arguments": {} }
        }));
        let ws_payload = parse_tool_json(&ws_res);
        assert_eq!(ws_payload["open_docs"].as_array().unwrap().len(), 1);
        assert_eq!(ws_payload["workspace_open"], true);

        let missing_sym = dispatcher.handle_jsonrpc(json!({
            "jsonrpc": "2.0",
            "id": 21,
            "method": "tools/call",
            "params": {
                "name": "edit_ast_range",
                "arguments": {
                    "path": "Demo.java",
                    "symbol": "Demo.nope",
                    "replacement": "x"
                }
            }
        }));
        assert_eq!(missing_sym["result"]["isError"], true);

        dispatcher.set_edit_mode(AgentEditMode::Review);
        let stage_res = dispatcher.handle_jsonrpc(json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": {
                "name": "apply_edit",
                "arguments": {
                    "path": file,
                    "start_char": 0,
                    "end_char": 0,
                    "replacement": "// header\n",
                    "expected_version": 1,
                    "save": true
                }
            }
        }));
        let stage_payload = parse_tool_json(&stage_res);
        assert_eq!(stage_payload["outcome"]["status"], "staged");
        assert_eq!(stage_payload["saved"], false);
        assert_eq!(store.read().pending_edits(None).len(), 1);
    }

    #[test]
    fn diagnostics_and_goto_definition_via_stub() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("Broken.java");
        std::fs::write(&file, "public class Broken { int x = ; }").unwrap();

        let (dispatcher, _, _) = setup_dispatcher(AgentEditMode::Direct);
        let diags = dispatcher.handle_jsonrpc(json!({
            "jsonrpc": "2.0",
            "id": 10,
            "method": "tools/call",
            "params": { "name": "get_diagnostics", "arguments": { "path": file } }
        }));
        let diag_payload = parse_tool_json(&diags);
        assert!(!diag_payload["diagnostics"].as_array().unwrap().is_empty());

        let goto = dispatcher.handle_jsonrpc(json!({
            "jsonrpc": "2.0",
            "id": 11,
            "method": "tools/call",
            "params": {
                "name": "goto_definition",
                "arguments": { "path": file, "line": 0, "character": 13 }
            }
        }));
        let goto_payload = parse_tool_json(&goto);
        assert!(goto_payload["location"].is_null());
        assert_eq!(goto_payload["lsp_backend"], "stub-uninitialized");
    }

    #[test]
    fn semantic_h2_tools_and_plain_run_tests_dispatch() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("Sample.java");
        std::fs::write(&file, "public class Sample {}").unwrap();

        let (dispatcher, _, _) = setup_dispatcher(AgentEditMode::Direct);

        let refs = dispatcher.handle_jsonrpc(json!({
            "jsonrpc": "2.0",
            "id": 20,
            "method": "tools/call",
            "params": {
                "name": "find_references",
                "arguments": { "path": file, "line": 0, "character": 13 }
            }
        }));
        assert_eq!(parse_tool_json(&refs)["count"], 0);

        let hier = dispatcher.handle_jsonrpc(json!({
            "jsonrpc": "2.0",
            "id": 21,
            "method": "tools/call",
            "params": {
                "name": "type_hierarchy",
                "arguments": { "path": file, "line": 0, "character": 13, "direction": "supertypes" }
            }
        }));
        assert!(parse_tool_json(&hier)["hierarchy"]["root"].is_null());

        let hover = dispatcher.handle_jsonrpc(json!({
            "jsonrpc": "2.0",
            "id": 22,
            "method": "tools/call",
            "params": {
                "name": "hover_type",
                "arguments": { "path": file, "line": 0, "character": 13 }
            }
        }));
        assert!(parse_tool_json(&hover)["hover"].is_null());

        let syms = dispatcher.handle_jsonrpc(json!({
            "jsonrpc": "2.0",
            "id": 23,
            "method": "tools/call",
            "params": {
                "name": "workspace_symbols",
                "arguments": { "query": "Sample" }
            }
        }));
        assert_eq!(parse_tool_json(&syms)["count"], 0);

        let tests_res = dispatcher.handle_jsonrpc(json!({
            "jsonrpc": "2.0",
            "id": 24,
            "method": "tools/call",
            "params": {
                "name": "run_tests",
                "arguments": { "workspace_root": dir.path() }
            }
        }));
        let tests_payload = parse_tool_json(&tests_res);
        assert_eq!(tests_payload["success"], false);
        assert_eq!(tests_payload["build_system"], "Plain");
    }
}
