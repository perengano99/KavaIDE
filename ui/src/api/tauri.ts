import { invoke } from "@tauri-apps/api/core";

export interface DirEntry {
  name: string;
  path: string;
  is_dir: boolean;
}

export interface OpenFileResult {
  doc_id: number;
  path: string;
  version: number;
  total_lines: number;
  language: string | null;
  dirty: boolean;
  read_only: boolean;
}

export interface HighlightSpan {
  start_col: number;
  end_col: number;
  token: string;
}

export interface ViewportLine {
  text: string;
  spans: HighlightSpan[];
}

export interface ViewportResponse {
  doc_id: number;
  version: number;
  total_lines: number;
  start_line: number;
  lines: ViewportLine[];
  language: string | null;
  dirty: boolean;
  read_only: boolean;
  can_undo: boolean;
  can_redo: boolean;
}

export interface UndoRedoResult {
  author: "User" | "Agent";
  version: number;
  caret_char: number;
  caret_line: number;
  caret_col: number;
  can_undo: boolean;
  can_redo: boolean;
  dirty: boolean;
}

export interface EditHistoryItem {
  author: "User" | "Agent";
  version_before: number;
  version_after: number;
  timestamp_ms: number;
  start_line: number;
  end_line: number;
  line_delta: number;
  description: string | null;
}

export interface AuthorLineMark {
  id: number;
  author: "User" | "Agent";
  start_line: number;
  end_line: number;
  version: number;
  timestamp_ms: number;
  description: string | null;
}

export interface AstSymbol {
  name: string;
  kind: string;
  signature: string;
  start_line: number;
  end_line: number;
  start_byte: number;
  end_byte: number;
  children: AstSymbol[];
}

export interface McpStatus {
  enabled: boolean;
  edit_mode: "Direct" | "Review";
  addr: string;
}

export interface PendingAgentEdit {
  id: number;
  doc_id: number;
  expected_version: number | null;
  start_char: number;
  end_char: number;
  replacement: string;
  original_snippet: string;
  description: string | null;
  timestamp_ms: number;
}

export interface TerminalTabInfo {
  id: number;
  shell: "power_shell5" | "cmd";
  title: string;
}

export interface StacktraceLink {
  file_name: string;
  line: number;
  package_hint: string | null;
  raw_match: string;
}

export interface ResolvedStacktrace {
  path: string;
  line: number;
}

export interface RecentProject {
  name: string;
  path: string;
  last_opened_ms: number;
  thumbnail_data_url?: string | null;
}

export interface OpenWorkspaceResult {
  root: string;
  name: string;
  entries: DirEntry[];
  thumbnail_data_url?: string | null;
}

export interface ThumbnailUpdateResult {
  path: string | null;
  data_url: string | null;
}

export type ProjectTemplateKind = "Plain" | "Maven" | "Gradle" | "Empty";

export interface CreateProjectOptions {
  parent_dir: string;
  name: string;
  kind: ProjectTemplateKind;
  create_git: boolean;
  add_sample_code: boolean;
  jdk_path?: string;
  java_version?: number;
  group_id?: string;
  artifact_id?: string;
  version?: string;
  package_name?: string;
  gradle_dsl?: "groovy" | "kotlin";
  memory_profile?: MemoryProfile;
}

export const createProject = (options: CreateProjectOptions) =>
  invoke<OpenWorkspaceResult>("create_project", { options });

export const listExternalGenerators = () =>
  invoke<string[]>("list_external_generators");

export const openWorkspace = (path: string) =>
  invoke<OpenWorkspaceResult>("open_workspace", { path });

export const closeWorkspace = () =>
  invoke<void>("close_workspace");

export const listRecentProjects = () =>
  invoke<RecentProject[]>("list_recent_projects");

export const removeRecentProject = (path: string) =>
  invoke<RecentProject[]>("remove_recent_project", { path });

export const renameProject = (oldPath: string, newName: string) =>
  invoke<RecentProject[]>("rename_project", { oldPath, newName });

export const cloneProject = (sourcePath: string, newName: string) =>
  invoke<RecentProject[]>("clone_project", { sourcePath, newName });

export const deleteProjectFromDisk = (path: string) =>
  invoke<RecentProject[]>("delete_project_from_disk", { path });

export const revealInExplorer = (path: string) =>
  invoke<void>("reveal_in_explorer", { path });

export const pickFolderDialog = () =>
  invoke<string | null>("pick_folder_dialog");

export interface ThemeColors {
  background: string;
  surface: string;
  elevated_bubble: string;
  border: string;
  text_primary: string;
  text_secondary: string;
  accent_primary: string;
  accent_secondary: string;
  logo_cobalt: string;
  logo_teal: string;
}

export interface ThemeFonts {
  ui: string;
  console: string;
}

export interface ThemeFile {
  id: string;
  name: string;
  description: string;
  color_scheme: "dark" | "light";
  colors: ThemeColors;
  fonts?: ThemeFonts;
}

export const listThemes = () =>
  invoke<ThemeFile[]>("list_themes");

export const saveTheme = (theme: ThemeFile) =>
  invoke<ThemeFile[]>("save_theme", { theme });

export const deleteTheme = (id: string) =>
  invoke<ThemeFile[]>("delete_theme", { id });

export const importThemeDialog = () =>
  invoke<ThemeFile | null>("import_theme_dialog");

export const exportThemeDialog = (id: string) =>
  invoke<string | null>("export_theme_dialog", { id });

export const exitApp = () =>
  invoke<void>("exit_app");

export const listDirectory = (path: string) =>
  invoke<DirEntry[]>("list_directory", { path });

export const openFile = (path: string) =>
  invoke<OpenFileResult>("open_file", { path });

export const openJarClass = (jarPath: string, internalPath: string) =>
  invoke<OpenFileResult>("open_jar_class", { jarPath, internalPath });

export const closeFile = (docId: number) =>
  invoke<boolean>("close_file", { docId });

export const saveFile = (docId: number) =>
  invoke<void>("save_file", { docId });

export const getViewport = (docId: number, startLine: number, lineCount: number) =>
  invoke<ViewportResponse>("get_viewport", { docId, startLine, lineCount });

export const applyUserEdit = (params: {
  docId: number;
  startLine: number;
  startCol: number;
  endLine: number;
  endCol: number;
  replacement: string;
  expectedVersion?: number;
  forceBarrier?: boolean;
}) => invoke<number>("apply_user_edit", params);

export const undoDocument = (docId: number) =>
  invoke<UndoRedoResult>("undo_document", { docId });

export const redoDocument = (docId: number) =>
  invoke<UndoRedoResult>("redo_document", { docId });

export const getEditHistory = (docId: number) =>
  invoke<EditHistoryItem[]>("get_edit_history", { docId });

export const getAuthorMarks = (docId: number) =>
  invoke<AuthorLineMark[]>("get_author_marks", { docId });

export const dismissAuthorMarks = (docId: number, author?: "User" | "Agent") =>
  invoke<boolean>("dismiss_author_marks", { docId, author: author ?? null });

export const formatJsonDocument = (docId: number) =>
  invoke<number>("format_json_document", { docId });

export const getJavaOutline = (docId: number) =>
  invoke<AstSymbol[]>("get_java_outline", { docId });

export const getMcpStatus = () =>
  invoke<McpStatus>("get_mcp_status");

export const setMcpEnabled = (enabled: boolean) =>
  invoke<McpStatus>("set_mcp_enabled", { enabled });

export const setAgentEditMode = (mode: "Direct" | "Review") =>
  invoke<McpStatus>("set_agent_edit_mode", { mode });

export const listPendingEdits = (docId?: number) =>
  invoke<PendingAgentEdit[]>("list_pending_edits", { docId: docId ?? null });

export const approvePendingEdit = (pendingId: number) =>
  invoke<{ doc_id: number; version: number }>("approve_pending_edit", { pendingId });

export const rejectPendingEdit = (pendingId: number) =>
  invoke<number>("reject_pending_edit", { pendingId });

export const terminalSpawn = (shell: "power_shell5" | "cmd", cols: number, rows: number) =>
  invoke<TerminalTabInfo>("terminal_spawn", { shell, cols, rows });

export const terminalWrite = (tabId: number, data: string) =>
  invoke<void>("terminal_write", { tabId, data });

export const terminalResize = (tabId: number, cols: number, rows: number) =>
  invoke<void>("terminal_resize", { tabId, cols, rows });

export const terminalClose = (tabId: number) =>
  invoke<boolean>("terminal_close", { tabId });

export const resolveStacktrace = (rawText: string) =>
  invoke<ResolvedStacktrace | null>("resolve_stacktrace", { rawText });

export type LspState = "Stopped" | "Starting" | "Running" | "Hibernated" | "Error";
export type MemoryProfile = "Light" | "Balanced" | "Large";
export type BuildSystem = "Plain" | "Maven" | "Gradle";

export interface LspStatusSnapshot {
  backend_id: string;
  state: LspState;
  pid: number | null;
  workspace_root: string | null;
  jdk_used: string | null;
  last_error: string | null;
}

export interface JdkInstallation {
  name: string;
  path: string;
  major_version: number;
}

export type LibraryScope = "compile" | "runtime" | "test" | "provided";

export interface LibraryEntry {
  path: string;
  scope: LibraryScope;
  sources_path: string | null;
  javadoc_path: string | null;
  enabled: boolean;
}

export interface BuildPathConfig {
  source_paths: string[];
  test_source_paths: string[];
  resource_paths: string[];
  output_path: string | null;
  auto_scan_lib_dirs: boolean;
  libraries: LibraryEntry[];
  exclude_patterns: string[];
}

export interface CompilerConfig {
  release: number | null;
  parameters: boolean;
  debug_info: boolean;
  enable_preview: boolean;
  deprecation_warnings: boolean;
  unchecked_warnings: boolean;
  extra_javac_args: string[];
  annotation_processing_enabled: boolean;
  processor_jars: string[];
  null_analysis_mode: "disabled" | "interactive" | "automatic" | string;
}

export interface MavenConfig {
  use_wrapper: boolean;
  executable_path: string | null;
  user_settings_path: string | null;
  global_settings_path: string | null;
  local_repository: string | null;
  offline: boolean;
  skip_tests: boolean;
  download_sources: boolean;
  download_javadoc: boolean;
  active_profiles: string[];
  vm_options: string;
  extra_args: string[];
}

export interface GradleConfig {
  use_wrapper: boolean;
  gradle_home: string | null;
  gradle_user_home: string | null;
  jvm_arguments: string;
  offline: boolean;
  auto_import: boolean;
  download_sources: boolean;
  stop_daemon_on_close: boolean;
  extra_args: string[];
}

export interface ProjectConfig {
  jdk_path: string | null;
  memory_profile: MemoryProfile;
  jdtls_home: string | null;
  lombok_jar: string | null;
  java_debug_jar: string | null;
  language_level: number | null;
  source_encoding: string;
  build_system_override: BuildSystem | null;
  build_path: BuildPathConfig;
  compiler: CompilerConfig;
  maven: MavenConfig;
  gradle: GradleConfig;
  gradle_presets?: GradleRunPreset[];
  import_exclusions: string[];
  thumbnail?: string | null;
}

export interface GradleRunPreset {
  id: string;
  name: string;
  task: string;
  args: string[];
  debug: boolean;
}

export interface GradleTaskNode {
  name: string;
  path: string;
  group: string;
  description: string;
  project: string;
}

export interface GradleDependencyNode {
  name: string;
  group: string;
  version: string;
  path: string;
}

export interface GradleConfigDeps {
  name: string;
  dependencies: GradleDependencyNode[];
}

export interface GradleProjectModel {
  root_name: string;
  subprojects: string[];
  tasks: GradleTaskNode[];
  dependencies?: GradleConfigDeps[];
  fingerprint: string;
  cached_at: number;
  source: "gradle" | "cache" | "static_fallback";
  warning?: string | null;
}

export const DEFAULT_PROJECT_CONFIG: ProjectConfig = {
  jdk_path: null,
  memory_profile: "Balanced",
  jdtls_home: null,
  lombok_jar: null,
  java_debug_jar: null,
  language_level: null,
  source_encoding: "UTF-8",
  build_system_override: null,
  build_path: {
    source_paths: [],
    test_source_paths: [],
    resource_paths: [],
    output_path: null,
    auto_scan_lib_dirs: true,
    libraries: [],
    exclude_patterns: ["**/*-sources.jar", "**/*-src.jar", "**/*-javadoc.jar"],
  },
  compiler: {
    release: null,
    parameters: true,
    debug_info: true,
    enable_preview: false,
    deprecation_warnings: false,
    unchecked_warnings: false,
    extra_javac_args: [],
    annotation_processing_enabled: true,
    processor_jars: [],
    null_analysis_mode: "interactive",
  },
  maven: {
    use_wrapper: true,
    executable_path: null,
    user_settings_path: null,
    global_settings_path: null,
    local_repository: null,
    offline: false,
    skip_tests: false,
    download_sources: false,
    download_javadoc: false,
    active_profiles: [],
    vm_options: "",
    extra_args: [],
  },
  gradle: {
    use_wrapper: true,
    gradle_home: null,
    gradle_user_home: null,
    jvm_arguments: "",
    offline: false,
    auto_import: true,
    download_sources: false,
    stop_daemon_on_close: false,
    extra_args: [],
  },
  gradle_presets: [],
  import_exclusions: ["**/target/**", "**/build/**", "**/.gradle/**", "**/node_modules/**"],
  thumbnail: null,
};

export interface ProjectConfigSaveResult {
  config: ProjectConfig;
  restart_required: boolean;
  synced: boolean;
}

export interface ClasspathSummary {
  build_system: BuildSystem;
  compile_jars: string[];
  runtime_jars: string[];
  missing_paths: string[];
  output_path: string;
}

export interface LspPosition {
  line: number;
  character: number;
}

export interface LspRange {
  start: LspPosition;
  end: LspPosition;
}

export interface LspDiagnostic {
  range: LspRange;
  severity: "error" | "warning" | "information" | "hint";
  message: string;
  source: string;
}

export interface LspLocation {
  path: string;
  range: LspRange;
}

export interface CompletionItem {
  label: string;
  detail: string | null;
  kind: number | null;
  insert_text: string | null;
  filter_text?: string | null;
  sort_text?: string | null;
  documentation: string | null;
  text_edit?: TextEdit | null;
  additional_text_edits?: TextEdit[];
  data?: unknown | null;
}

export interface InlayHintItem {
  position: LspPosition;
  label: string;
  kind: number | null;
}

export interface HoverInfo {
  contents: string;
  range: LspRange | null;
}

export interface TextEdit {
  range: LspRange;
  new_text: string;
}

export interface WorkspaceEdit {
  changes: [string, TextEdit[]][];
}

export interface CodeActionItem {
  title: string;
  kind: string | null;
  edit: WorkspaceEdit | null;
}

export interface JarEntryInfo {
  internal_path: string;
  package_name: string;
  class_name: string;
  is_inner: boolean;
}

export interface BuildTaskSpec {
  id: string;
  label: string;
  build_system: BuildSystem;
  task: string;
}

export interface BuildOverview {
  build_system: BuildSystem;
  tasks: BuildTaskSpec[];
}

export interface BuildDiagnostic {
  path: string | null;
  line: number | null;
  column: number | null;
  message: string;
}

export interface TestFailure {
  class_name: string;
  test_name: string;
  message: string;
}

export interface BuildTaskResult {
  build_system: BuildSystem;
  task: string;
  success: boolean;
  exit_code: number;
  errors: BuildDiagnostic[];
  test_failures: TestFailure[];
  summary: string;
}

export interface MemorySnapshot {
  core_rss_mb: number;
  lsp_rss_mb: number | null;
  total_rss_mb: number;
  lsp_limit_mb: number;
  open_docs: number;
  evicted_total: number;
  last_action: string | null;
}

export const lspStatus = () => invoke<LspStatusSnapshot>("lsp_status");
export const lspStart = () => invoke<LspStatusSnapshot>("lsp_start");
export const lspHibernate = () => invoke<LspStatusSnapshot>("lsp_hibernate");
export const lspRestart = () => invoke<LspStatusSnapshot>("lsp_restart");
export const listJdks = () => invoke<JdkInstallation[]>("list_jdks");
export const getProjectConfig = () => invoke<ProjectConfig>("get_project_config");
export const setProjectConfig = (config: ProjectConfig) =>
  invoke<ProjectConfigSaveResult>("set_project_config", { config });
export const detectProjectThumbnail = () =>
  invoke<ThumbnailUpdateResult>("detect_project_thumbnail_cmd");
export const resolveProjectThumbnail = (path: string | null) =>
  invoke<string | null>("resolve_project_thumbnail", { path });
export const setProjectThumbnailFromFile = (sourcePath: string) =>
  invoke<ThumbnailUpdateResult>("set_project_thumbnail_from_file", { sourcePath });
export const lspSyncProjectConfig = () => invoke<boolean>("lsp_sync_project_config");
export const lspCleanWorkspace = () => invoke<LspStatusSnapshot>("lsp_clean_workspace");
export const getClasspathSummary = () => invoke<ClasspathSummary>("get_classpath_summary");
export const detectLombokJar = () => invoke<string | null>("detect_lombok_jar");
export const stopGradleDaemon = () => invoke<boolean>("stop_gradle_daemon_cmd");
export const pickFilesDialog = (
  title: string,
  filterName: string,
  extensions: string[],
  multiple = false
) =>
  invoke<string[]>("pick_files_dialog", {
    title,
    filterName,
    extensions,
    multiple,
  });
export const pickDirectoryDialog = (title: string) =>
  invoke<string | null>("pick_directory_dialog", { title });

export const lspCompletion = (path: string, line: number, character: number) =>
  invoke<CompletionItem[]>("lsp_completion", { path, line, character });

export const lspResolveCompletion = (item: CompletionItem) =>
  invoke<CompletionItem>("lsp_resolve_completion", { item });

export const lspHover = (path: string, line: number, character: number) =>
  invoke<HoverInfo | null>("lsp_hover", { path, line, character });

export const lspGotoDefinition = (path: string, line: number, character: number) =>
  invoke<LspLocation | null>("lsp_goto_definition", { path, line, character });

export const lspFindReferences = (
  path: string,
  line: number,
  character: number,
  includeDeclaration = false
) =>
  invoke<LspLocation[]>("lsp_find_references", {
    path,
    line,
    character,
    includeDeclaration,
  });

export const lspCodeActions = (path: string, range: LspRange) =>
  invoke<CodeActionItem[]>("lsp_code_actions", { path, range });

export const lspFormatDocument = (path: string) =>
  invoke<TextEdit[]>("lsp_format_document", { path });

export const lspOrganizeImports = (path: string) =>
  invoke<WorkspaceEdit | null>("lsp_organize_imports", { path });

export const lspInlayHints = (path: string, startLine: number, endLine: number) =>
  invoke<InlayHintItem[]>("lsp_inlay_hints", { path, startLine, endLine });

export const lspDiagnostics = (path: string) =>
  invoke<LspDiagnostic[]>("lsp_diagnostics", { path });

export const lspClassFileContents = (jdtUri: string) =>
  invoke<string | null>("lsp_class_file_contents", { jdtUri });

export const listProjectJars = () => invoke<string[]>("list_project_jars");
export const listJarEntries = (jarPath: string) =>
  invoke<JarEntryInfo[]>("list_jar_entries", { jarPath });

export interface BuildTaskOutputEvent {
  stream: "stdout" | "stderr";
  text: string;
}

export interface BuildTaskExitEvent {
  exit_code: number | null;
  task: string;
}

export const detectBuildSystem = () => invoke<BuildOverview>("detect_build_system");
export const inspectGradleProject = (forceRefresh = false) =>
  invoke<GradleProjectModel>("inspect_gradle_project", { forceRefresh });
export const runBuildTask = (task: string) =>
  invoke<BuildTaskResult>("run_build_task", { task });
export const startBuildTask = (task: string) =>
  invoke<number>("start_build_task", { task });
export const stopBuildTask = () => invoke<boolean>("stop_build_task");

export const getMemorySnapshot = () => invoke<MemorySnapshot>("get_memory_snapshot");
export const triggerEviction = () => invoke<number>("trigger_eviction");

export type RunKind =
  | { type: "MainClass"; main_class: string; project_name: string | null; classpath: string[] }
  | { type: "JUnit"; target: string }
  | { type: "MavenTask"; goals: string[] }
  | { type: "GradleTask"; tasks: string[] }
  | { type: "RemoteAttach"; host: string; port: number };

export interface RunConfiguration {
  id: string;
  name: string;
  kind: RunKind;
  jdk_path: string | null;
  vm_options: string[];
  program_args: string[];
  env: Record<string, string>;
  working_dir: string | null;
}

export interface DetectedMainClass {
  main_class: string;
  project_name: string | null;
  file_path: string | null;
}

export interface RunOutputEvent {
  chunk: string;
  is_stderr: boolean;
}

export interface RunExitEvent {
  exit_code: number;
}

export interface BreakpointSpec {
  path: string;
  line: number;
  condition: string | null;
  hit_condition: string | null;
  log_message: string | null;
}

export interface VerifiedBreakpoint {
  id: number | null;
  verified: boolean;
  line: number | null;
  message: string | null;
}

export interface DebugThread {
  id: number;
  name: string;
}

export interface StackFrame {
  id: number;
  name: string;
  path: string | null;
  line: number;
  column: number;
}

export interface Scope {
  name: string;
  variables_reference: number;
  expensive: boolean;
}

export interface Variable {
  name: string;
  value: string;
  var_type: string | null;
  variables_reference: number;
}

export interface EvaluateResult {
  result: string;
  var_type: string | null;
  variables_reference: number;
}

export interface HcrResult {
  changed_types: string[];
  message: string;
}

export type DebugSessionState =
  | { status: "Idle" }
  | { status: "Launching" }
  | { status: "Running" }
  | { status: "Paused"; thread_id: number; reason: string }
  | { status: "Terminated" };

export type DebugEvent =
  | { kind: "StateChanged"; state: DebugSessionState }
  | { kind: "Output"; category: string; output: string }
  | { kind: "HotCodeReplace"; message: string; warning: boolean }
  | { kind: "Terminated" };

export type FileGitState = "Modified" | "Added" | "Deleted" | "Renamed" | "Untracked";

export interface GitFileEntry {
  path: string;
  staged: boolean;
  state: FileGitState;
}

export interface GitStatus {
  is_repo: boolean;
  branch: string;
  ahead: number;
  behind: number;
  entries: GitFileEntry[];
}

export type DiffLineKind = "Context" | "Added" | "Removed";

export interface DiffLine {
  kind: DiffLineKind;
  old_line: number | null;
  new_line: number | null;
  content: string;
}

export interface DiffHunk {
  header: string;
  lines: DiffLine[];
}

export interface GitDiffResult {
  path: string;
  staged: boolean;
  hunks: DiffHunk[];
}

export const listRunConfigs = () => invoke<RunConfiguration[]>("list_run_configs");
export const saveRunConfig = (config: RunConfiguration) =>
  invoke<RunConfiguration[]>("save_run_config", { config });
export const deleteRunConfig = (id: string) =>
  invoke<RunConfiguration[]>("delete_run_config", { id });
export const detectMainClasses = () => invoke<DetectedMainClass[]>("detect_main_classes");
export const runConfiguration = (configId: string) =>
  invoke<number>("run_configuration", { configId });
export const stopRunProcess = () => invoke<boolean>("stop_run_process");

export const dapStartDebug = (configId: string) =>
  invoke<DebugSessionState>("dap_start_debug", { configId });
export const dapStopDebug = () => invoke<DebugSessionState>("dap_stop_debug");
export const dapStatus = () => invoke<DebugSessionState>("dap_status");
export const dapSetBreakpoints = (path: string, breakpoints: BreakpointSpec[]) =>
  invoke<VerifiedBreakpoint[]>("dap_set_breakpoints", { path, breakpoints });
export const dapListBreakpoints = () => invoke<BreakpointSpec[]>("dap_list_breakpoints");
export const dapContinue = (threadId: number) =>
  invoke<void>("dap_continue", { threadId });
export const dapPause = (threadId: number) => invoke<void>("dap_pause", { threadId });
export const dapStepOver = (threadId: number) =>
  invoke<void>("dap_step_over", { threadId });
export const dapStepInto = (threadId: number) =>
  invoke<void>("dap_step_into", { threadId });
export const dapStepOut = (threadId: number) =>
  invoke<void>("dap_step_out", { threadId });
export const dapThreads = () => invoke<DebugThread[]>("dap_threads");
export const dapStackTrace = (threadId: number) =>
  invoke<StackFrame[]>("dap_stack_trace", { threadId });
export const dapScopes = (frameId: number) => invoke<Scope[]>("dap_scopes", { frameId });
export const dapVariables = (variablesReference: number) =>
  invoke<Variable[]>("dap_variables", { variablesReference });
export const dapEvaluate = (expression: string, frameId: number | null) =>
  invoke<EvaluateResult>("dap_evaluate", { expression, frameId });
export const dapHotCodeReplace = () => invoke<HcrResult>("dap_hot_code_replace");

export const gitStatus = () => invoke<GitStatus>("git_status");
export const gitDiff = (path: string, staged: boolean) =>
  invoke<GitDiffResult>("git_diff", { path, staged });
export const gitStage = (paths: string[]) => invoke<void>("git_stage", { paths });
export const gitUnstage = (paths: string[]) => invoke<void>("git_unstage", { paths });
export const gitCommit = (message: string) => invoke<string>("git_commit", { message });
export const gitPush = (remote?: string, branch?: string) =>
  invoke<string>("git_push", { remote: remote ?? null, branch: branch ?? null });

export interface MediaFilePayload {
  mime: string;
  bytes: number[];
  size_bytes: number;
}

export const readMediaFile = (path: string) =>
  invoke<MediaFilePayload>("read_media_file", { path });
