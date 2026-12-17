import { useCallback, useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import {
  approvePendingEdit,
  AuthorLineMark,
  BreakpointSpec,
  BuildOverview,
  BuildTaskExitEvent,
  BuildTaskOutputEvent,
  closeFile,
  closeWorkspace,
  dapListBreakpoints,
  dapSetBreakpoints,
  dapStartDebug,
  dapStatus,
  dapStopDebug,
  DEFAULT_PROJECT_CONFIG,
  DebugEvent,
  DebugSessionState,
  detectBuildSystem,
  DirEntry,
  dismissAuthorMarks,
  exitApp,
  getAuthorMarks,
  getMcpStatus,
  getMemorySnapshot,
  getProjectConfig,
  gitStatus,
  listDirectory,
  listPendingEdits,
  listRecentProjects,
  listRunConfigs,
  listThemes,
  lspHibernate,
  lspStart,
  lspStatus,
  LspDiagnostic,
  LspLocation,
  LspStatusSnapshot,
  McpStatus,
  MemoryProfile,
  MemorySnapshot,
  openFile,
  openJarClass,
  openWorkspace,
  OpenWorkspaceResult,
  PendingAgentEdit,
  pickFolderDialog,
  ProjectConfig,
  RecentProject,
  rejectPendingEdit,
  removeRecentProject,
  resolveStacktrace,
  RunConfiguration,
  resolveProjectThumbnail,
  runConfiguration,
  RunExitEvent,
  RunOutputEvent,
  saveFile,
  saveRunConfig,
  setAgentEditMode,
  setMcpEnabled,
  setProjectConfig,
  startBuildTask,
  stopBuildTask,
  stopRunProcess,
  ThemeFile,
} from "./api/tauri";
import { FileTree, TreeSelectOrigin } from "./components/FileTree";
import { CodeEditor, EditorTab, SheetOrigin } from "./components/CodeEditor";
import { getMediaKind } from "./utils/media";
import { TerminalPanel } from "./components/TerminalPanel";
import { StatusBar } from "./components/StatusBar";
import { JavaSidePanel } from "./components/JavaSidePanel";
import { GradlePanel } from "./components/GradlePanel";
import { DockHost } from "./components/DockHost";
import {
  getBottomPanelDescriptors,
  getLeftPanelDescriptors,
  resolveVisiblePanels,
} from "./panels/registry";
import type {
  BottomPanelId,
  LeftPanelId,
  PanelVisibilityContext,
  TabBarOrientation,
} from "./panels/types";
import { ProblemsPanel } from "./components/ProblemsPanel";
import { RunConfigModal } from "./components/RunConfigModal";
import { DebugPanel } from "./components/DebugPanel";
import { GitPanel } from "./components/GitPanel";
import { WelcomeScreen } from "./components/WelcomeScreen";
import { Icon } from "./icons/Icon";
import { Tooltip } from "./components/Tooltip";
import { TopToolbar } from "./components/TopToolbar";
import { NewProjectModal } from "./components/NewProjectModal";
import {
  ProjectSettingsCategory,
  ProjectSettingsModal,
} from "./components/ProjectSettingsModal";
import { SettingsModal } from "./components/SettingsModal";
import {
  applyThemeFile,
  DEFAULT_THEMES,
  loadSavedThemeId,
  ThemeId,
} from "./themes/palettes";
import { t } from "./i18n";
import { IdePreferences, loadPreferences } from "./utils/preferences";

function normalizePathKey(p: string): string {
  return p.replace(/\\/g, "/").toLowerCase();
}

function fileNameFromPath(p: string): string {
  const bangIdx = p.indexOf("!");
  if (bangIdx >= 0) {
    const inner = p.slice(bangIdx + 1).replace(/\.java$/, "");
    const parts = inner.split(/[\\/]/);
    return parts[parts.length - 1] || inner;
  }
  const parts = p.split(/[\\/]/);
  return parts[parts.length - 1] || p;
}

function parseJarVirtualPath(p: string): { jarPath: string; internalPath: string } | null {
  const bangIdx = p.indexOf("!");
  if (bangIdx < 0)
    return null;
  return {
    jarPath: p.slice(0, bangIdx),
    internalPath: p.slice(bangIdx + 1).replace(/\.java$/, ""),
  };
}

const SIDEBAR_WIDTH_KEY = "kava.sidebarWidth";
const SIDEBAR_TAB_ORIENTATION_KEY = "kava.sidebarTabOrientation";
const BOTTOM_TAB_ORIENTATION_KEY = "kava.bottomTabOrientation";
const PROJECT_TABS_KEY = "kava.projectTabs";
const DEFAULT_SIDEBAR_WIDTH = 240;
const MIN_SIDEBAR_WIDTH = 180;
const MAX_SIDEBAR_WIDTH = 480;

interface SavedProjectTabs {
  tabs: Array<{ path: string; pinned: boolean }>;
  activePath: string | null;
}

function loadAllProjectTabs(): Record<string, SavedProjectTabs> {
  try {
    const raw = localStorage.getItem(PROJECT_TABS_KEY);
    if (!raw)
      return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function loadProjectTabs(projectRoot: string): SavedProjectTabs | null {
  const all = loadAllProjectTabs();
  const entry = all[normalizePathKey(projectRoot)];
  if (!entry || !Array.isArray(entry.tabs))
    return null;
  return entry;
}

function saveProjectTabs(projectRoot: string, data: SavedProjectTabs): void {
  try {
    const all = loadAllProjectTabs();
    all[normalizePathKey(projectRoot)] = data;
    localStorage.setItem(PROJECT_TABS_KEY, JSON.stringify(all));
  } catch {}
}

function clampSidebarWidth(width: number): number {
  if (!Number.isFinite(width))
    return DEFAULT_SIDEBAR_WIDTH;
  return Math.min(MAX_SIDEBAR_WIDTH, Math.max(MIN_SIDEBAR_WIDTH, Math.round(width)));
}

export function App() {
  const [themes, setThemes] = useState<ThemeFile[]>(DEFAULT_THEMES);
  const [themeId, setThemeId] = useState<ThemeId>(() => loadSavedThemeId());
  const [preferences, setPreferences] = useState<IdePreferences>(() => loadPreferences());
  const [showPreferencesModal, setShowPreferencesModal] = useState(false);
  const [projectSettingsModal, setProjectSettingsModal] = useState<{
    open: boolean;
    category: ProjectSettingsCategory;
  }>({ open: false, category: "sdk" });
  const [depsRefreshToken, setDepsRefreshToken] = useState(0);
  const [activeProject, setActiveProject] = useState<{
    root: string;
    name: string;
    thumbnailUrl?: string | null;
  } | null>(null);
  const [recentProjects, setRecentProjects] = useState<RecentProject[]>([]);
  const [welcomeError, setWelcomeError] = useState<string | null>(null);
  const [showNewProjectModal, setShowNewProjectModal] = useState(false);
  const [gitBranch, setGitBranch] = useState<string | null>(null);
  const [workspaceKey, setWorkspaceKey] = useState("");
  const [treeEntries, setTreeEntries] = useState<DirEntry[]>([]);
  const [sidebarTab, setSidebarTab] = useState<"project" | "build" | "gradle" | "maven" | "deps" | "git">("project");
  const [buildOverview, setBuildOverview] = useState<BuildOverview | null>(null);
  const [buildTaskLogs, setBuildTaskLogs] = useState<string[]>([]);
  const [buildTaskRunning, setBuildTaskRunning] = useState(false);
  const [buildTaskName, setBuildTaskName] = useState<string | null>(null);
  const [sidebarTabOrientation, setSidebarTabOrientation] = useState<TabBarOrientation>(() => {
    try {
      return localStorage.getItem(SIDEBAR_TAB_ORIENTATION_KEY) === "vertical"
        ? "vertical"
        : "horizontal";
    } catch {
      return "horizontal";
    }
  });
  const [bottomTabOrientation, setBottomTabOrientation] = useState<TabBarOrientation>(() => {
    try {
      return localStorage.getItem(BOTTOM_TAB_ORIENTATION_KEY) === "vertical"
        ? "vertical"
        : "horizontal";
    } catch {
      return "horizontal";
    }
  });
  const [sidebarWidth, setSidebarWidth] = useState<number>(() => {
    try {
      const saved = localStorage.getItem(SIDEBAR_WIDTH_KEY);
      return saved ? clampSidebarWidth(Number(saved)) : DEFAULT_SIDEBAR_WIDTH;
    } catch {
      return DEFAULT_SIDEBAR_WIDTH;
    }
  });
  const [isResizingSidebar, setIsResizingSidebar] = useState(false);
  const [bottomTab, setBottomTab] = useState<
    "terminal" | "problems" | "references" | "run" | "debug" | "gradle" | "maven"
  >("terminal");

  const [docId, setDocId] = useState<number | null>(null);
  const [filePath, setFilePath] = useState<string | null>(null);
  const [openTabs, setOpenTabs] = useState<EditorTab[]>([]);
  const [sheetOrigin, setSheetOrigin] = useState<SheetOrigin | null>(null);
  const [splitOpen, setSplitOpen] = useState(false);
  const [activePane, setActivePane] = useState<"primary" | "secondary">("primary");
  const [splitDocId, setSplitDocId] = useState<number | null>(null);
  const [splitFilePath, setSplitFilePath] = useState<string | null>(null);
  const [splitTargetLine, setSplitTargetLine] = useState<number | null>(null);
  const [splitRatio, setSplitRatio] = useState(50);
  const [isResizingSplit, setIsResizingSplit] = useState(false);
  const editorSplitRowRef = useRef<HTMLDivElement>(null);
  const activePaneRef = useRef<"primary" | "secondary">("primary");
  activePaneRef.current = activePane;
  const splitDocIdRef = useRef<number | null>(null);
  splitDocIdRef.current = splitDocId;
  const openTabsRef = useRef<EditorTab[]>([]);
  openTabsRef.current = openTabs;
  const docIdRef = useRef<number | null>(null);
  docIdRef.current = docId;
  const hydratedProjectRef = useRef<string | null>(null);
  const activeProjectRootRef = useRef<string | null>(null);
  const nextMediaDocIdRef = useRef(-1);
  const allocMediaDocId = useCallback(() => nextMediaDocIdRef.current--, []);
  const [targetLine, setTargetLine] = useState<number | null>(null);
  const [refreshSignal, setRefreshSignal] = useState(0);
  const [cursor, setCursor] = useState({ line: 1, col: 1 });

  const handleRunRef = useRef<() => void>(() => {});
  const handleDebugRef = useRef<() => void>(() => {});

  useEffect(() => {
    const onGlobalKey = (e: KeyboardEvent) => {
      if (e.ctrlKey && e.key === ",") {
        e.preventDefault();
        setShowPreferencesModal(true);
      } else if (e.ctrlKey && e.altKey && e.shiftKey && e.key.toLowerCase() === "s") {
        if (activeProjectRootRef.current) {
          e.preventDefault();
          setProjectSettingsModal({ open: true, category: "sdk" });
        }
      } else if (e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey && e.key === "F10") {
        if (activeProjectRootRef.current) {
          e.preventDefault();
          handleRunRef.current();
        }
      } else if (e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey && e.key === "F9") {
        if (activeProjectRootRef.current) {
          e.preventDefault();
          handleDebugRef.current();
        }
      }
    };
    window.addEventListener("keydown", onGlobalKey);
    return () => window.removeEventListener("keydown", onGlobalKey);
  }, []);

  useEffect(() => {
    if (!isResizingSplit)
      return;
    const onMove = (e: MouseEvent) => {
      const host = editorSplitRowRef.current;
      if (!host)
        return;
      const rect = host.getBoundingClientRect();
      if (rect.width <= 0)
        return;
      const pct = ((e.clientX - rect.left) / rect.width) * 100;
      setSplitRatio(Math.min(78, Math.max(22, pct)));
    };
    const onUp = () => setIsResizingSplit(false);
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }, [isResizingSplit]);
  const [docVersion, setDocVersion] = useState(0);
  const [language, setLanguage] = useState<string | null>(null);
  const [pendingEdits, setPendingEdits] = useState<PendingAgentEdit[]>([]);
  const [authorMarksByDoc, setAuthorMarksByDoc] = useState<Record<number, AuthorLineMark[]>>({});
  const [diagnostics, setDiagnostics] = useState<LspDiagnostic[]>([]);
  const [references, setReferences] = useState<LspLocation[]>([]);

  const [runConfigs, setRunConfigs] = useState<RunConfiguration[]>([]);
  const [selectedConfigId, setSelectedConfigId] = useState<string>("");
  const [recentConfigIds, setRecentConfigIds] = useState<string[]>([]);
  const [showRunModal, setShowRunModal] = useState(false);
  const [runModalDraft, setRunModalDraft] = useState<RunConfiguration | null>(null);
  const [runRunning, setRunRunning] = useState(false);
  const [runLogs, setRunLogs] = useState<string[]>([]);

  const [debugState, setDebugState] = useState<DebugSessionState>({ status: "Idle" });
  const [breakpoints, setBreakpoints] = useState<BreakpointSpec[]>([]);
  const [debugLogs, setDebugLogs] = useState<string[]>([]);
  const [pausedLoc, setPausedLoc] = useState<{ path: string; line: number } | null>(null);

  const [mcpStatus, setMcpStatus] = useState<McpStatus>({
    enabled: true,
    edit_mode: "Direct",
    addr: "127.0.0.1:41900",
  });
  const [lspSnap, setLspSnap] = useState<LspStatusSnapshot>({
    backend_id: "eclipse-jdtls",
    state: "Stopped",
    pid: null,
    workspace_root: null,
    jdk_used: null,
    last_error: null,
  });
  const [projectConfig, setProjectCfg] = useState<ProjectConfig>(DEFAULT_PROJECT_CONFIG);
  const [memorySnapshot, setMemorySnapshot] = useState<MemorySnapshot | null>(null);
  const [, setMemAlert] = useState<string | null>(null);

  const refreshPending = useCallback(async () => {
    const items = await listPendingEdits();
    setPendingEdits(items);
  }, []);

  const handleStartSidebarResize = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      const startX = e.clientX;
      const startWidth = sidebarWidth;
      let latestWidth = startWidth;
      setIsResizingSidebar(true);
      const prevUserSelect = document.body.style.userSelect;
      const prevCursor = document.body.style.cursor;
      document.body.style.userSelect = "none";
      document.body.style.cursor = "col-resize";

      const onMouseMove = (moveEvent: MouseEvent) => {
        latestWidth = clampSidebarWidth(startWidth + (moveEvent.clientX - startX));
        setSidebarWidth(latestWidth);
      };

      const onMouseUp = () => {
        setIsResizingSidebar(false);
        document.body.style.userSelect = prevUserSelect;
        document.body.style.cursor = prevCursor;
        try {
          localStorage.setItem(SIDEBAR_WIDTH_KEY, String(latestWidth));
        } catch {}
        window.removeEventListener("mousemove", onMouseMove);
        window.removeEventListener("mouseup", onMouseUp);
      };

      window.addEventListener("mousemove", onMouseMove);
      window.addEventListener("mouseup", onMouseUp);
    },
    [sidebarWidth]
  );

  const refreshRunConfigs = useCallback(async () => {
    const list = await listRunConfigs();
    setRunConfigs(list);
    setSelectedConfigId((prev) =>
      prev && list.some((c) => c.id === prev) ? prev : list[0]?.id ?? ""
    );
  }, []);

  useEffect(() => {
    const active = themes.find((t) => t.id === themeId) ?? themes[0];
    if (active)
      applyThemeFile(active);
  }, [themes, themeId]);

  useEffect(() => {
    try {
      localStorage.setItem(SIDEBAR_TAB_ORIENTATION_KEY, sidebarTabOrientation);
    } catch {}
  }, [sidebarTabOrientation]);

  useEffect(() => {
    try {
      localStorage.setItem(BOTTOM_TAB_ORIENTATION_KEY, bottomTabOrientation);
    } catch {}
  }, [bottomTabOrientation]);

  useEffect(() => {
    if (!activeProject)
      return;
    const rootKey = normalizePathKey(activeProject.root);
    if (hydratedProjectRef.current !== rootKey)
      return;
    saveProjectTabs(activeProject.root, {
      tabs: openTabs.map((tab) => ({ path: tab.path, pinned: tab.pinned })),
      activePath: filePath,
    });
  }, [activeProject, openTabs, filePath]);

  useEffect(() => {
    listThemes()
      .then((loaded) => {
        if (loaded.length > 0)
          setThemes(loaded);
      })
      .catch(() => {});
    listRecentProjects().then(setRecentProjects).catch(() => {});
    getMcpStatus().then(setMcpStatus).catch(() => {});
    lspStatus().then(setLspSnap).catch(() => {});
    getMemorySnapshot().then(setMemorySnapshot).catch(() => {});
    dapStatus().then(setDebugState).catch(() => {});
    dapListBreakpoints().then(setBreakpoints).catch(() => {});
    refreshPending().catch(() => {});

    const unlistenDoc = listen<{ doc_id: number }>("editor:document-changed", (event) => {
      const changedId = event.payload.doc_id;
      if (changedId === docId || changedId === splitDocId)
        setRefreshSignal((s) => s + 1);
      getAuthorMarks(changedId)
        .then((marks) =>
          setAuthorMarksByDoc((prev) => ({ ...prev, [changedId]: marks }))
        )
        .catch(() => {});
      refreshPending().catch(() => {});
    });

    const unlistenWorkspaceOpened = listen<OpenWorkspaceResult>(
      "workspace:opened",
      (event) => {
        applyOpenedWorkspace(event.payload);
      }
    );

    const unlistenFilesChanged = listen("workspace:files-changed", () => {
      const root = activeProjectRootRef.current;
      if (root)
        listDirectory(root).then(setTreeEntries).catch(() => {});
    });

    const unlistenRecentUpdated = listen<RecentProject[]>(
      "projects:recent-updated",
      (event) => {
        setRecentProjects(event.payload);
      }
    );

    const unlistenMcp = listen<McpStatus>("mcp:status-changed", (event) => {
      setMcpStatus(event.payload);
      refreshPending().catch(() => {});
    });

    const unlistenLsp = listen<LspStatusSnapshot>("lsp:status-changed", (event) => {
      setLspSnap(event.payload);
    });

    const unlistenMem = listen<MemorySnapshot>("memguard:status", (event) => {
      setMemorySnapshot(event.payload);
    });

    const unlistenAlert = listen<{ message: string }>("memguard:alert", (event) => {
      setMemAlert(event.payload.message);
    });

    const unlistenRunOut = listen<RunOutputEvent>("run:output", (event) => {
      setRunLogs((prev) => [...prev.slice(-400), event.payload.chunk]);
    });

    const unlistenRunExit = listen<RunExitEvent>("run:exited", (event) => {
      setRunRunning(false);
      setRunLogs((prev) => [...prev.slice(-400), `\n[Process exited ${event.payload.exit_code}]\n`]);
    });

    const unlistenFocusConsole = listen<{ tab: "run" | "gradle" | "maven" | "terminal"; label: string }>(
      "ui:focus-console",
      (event) => {
        const { tab, label } = event.payload;
        setBottomTab(tab);
        if (tab === "run") {
          setRunRunning(true);
          setRunLogs([`> Running ${label}\n`]);
        } else if (tab === "gradle" || tab === "maven") {
          setBuildTaskRunning(true);
          setBuildTaskLogs([`> Running task: ${label}\n`]);
        }
      }
    );

    const unlistenRunConfigsUpdated = listen<RunConfiguration[]>(
      "run:configs-updated",
      (event) => {
        const list = event.payload;
        setRunConfigs(list);
        setSelectedConfigId((prev) =>
          prev && list.some((c) => c.id === prev) ? prev : list[0]?.id ?? ""
        );
      }
    );

    const unlistenDap = listen<DebugEvent>("dap:event", (event) => {
      const ev = event.payload;
      if (ev.kind === "StateChanged")
        setDebugState(ev.state);
      else if (ev.kind === "Output")
        setDebugLogs((prev) => [...prev.slice(-400), ev.output]);
      else if (ev.kind === "HotCodeReplace")
        setDebugLogs((prev) => [...prev.slice(-400), `[HCR] ${ev.message}\n`]);
      else if (ev.kind === "Terminated")
        setPausedLoc(null);
    });

    const unlistenBuildOut = listen<BuildTaskOutputEvent>("build-task:output", (event) => {
      setBuildTaskLogs((prev) => [...prev.slice(-800), event.payload.text]);
    });

    const unlistenBuildExit = listen<BuildTaskExitEvent>("build-task:exited", (event) => {
      setBuildTaskRunning(false);
      setBuildTaskLogs((prev) => [
        ...prev.slice(-800),
        `\n[Task '${event.payload.task}' exited with code ${event.payload.exit_code ?? "?"}]\n`,
      ]);
    });

    return () => {
      unlistenDoc.then((u) => u());
      unlistenWorkspaceOpened.then((u) => u());
      unlistenFilesChanged.then((u) => u());
      unlistenRecentUpdated.then((u) => u());
      unlistenMcp.then((u) => u());
      unlistenLsp.then((u) => u());
      unlistenMem.then((u) => u());
      unlistenAlert.then((u) => u());
      unlistenRunOut.then((u) => u());
      unlistenRunExit.then((u) => u());
      unlistenFocusConsole.then((u) => u());
      unlistenRunConfigsUpdated.then((u) => u());
      unlistenDap.then((u) => u());
      unlistenBuildOut.then((u) => u());
      unlistenBuildExit.then((u) => u());
    };
  }, [docId, refreshPending, refreshRunConfigs]);

  const applyOpenedWorkspace = useCallback(
    (res: OpenWorkspaceResult) => {
      const rootKey = normalizePathKey(res.root);
      hydratedProjectRef.current = null;
      activeProjectRootRef.current = rootKey;
      setActiveProject({
        root: res.root,
        name: res.name,
        thumbnailUrl: res.thumbnail_data_url ?? null,
      });
      setTreeEntries(res.entries);
      setWorkspaceKey(res.root);
      setOpenTabs([]);
      setSheetOrigin(null);
      setDocId(null);
      setFilePath(null);
      setSplitOpen(false);
      setSplitDocId(null);
      setSplitFilePath(null);
      setActivePane("primary");
      setTargetLine(null);
      setDiagnostics([]);
      setReferences([]);
      setRunLogs([]);
      setBuildTaskLogs([]);
      setBuildTaskRunning(false);
      setBuildTaskName(null);

      const saved = loadProjectTabs(res.root);
      if (!saved || saved.tabs.length === 0)
        hydratedProjectRef.current = rootKey;
      else
        void (async () => {
          const restored: EditorTab[] = [];
          const seen = new Set<string>();
          for (const item of saved.tabs) {
            if (!item || typeof item.path !== "string")
              continue;
            const mediaKind = getMediaKind(item.path);
            if (mediaKind) {
              const key = normalizePathKey(item.path);
              if (seen.has(key))
                continue;
              seen.add(key);
              restored.push({
                docId: allocMediaDocId(),
                path: item.path,
                name: fileNameFromPath(item.path),
                language: mediaKind,
                dirty: false,
                pinned: Boolean(item.pinned),
                readOnly: true,
              });
              continue;
            }
            const opened = await openFile(item.path).catch(() => null);
            if (!opened)
              continue;
            const key = normalizePathKey(opened.path);
            if (seen.has(key))
              continue;
            seen.add(key);
            restored.push({
              docId: opened.doc_id,
              path: opened.path,
              name: fileNameFromPath(opened.path),
              language: opened.language,
              dirty: opened.dirty,
              pinned: Boolean(item.pinned),
              readOnly: opened.read_only,
            });
          }
          if (activeProjectRootRef.current !== rootKey)
            return;
          setOpenTabs(restored);
          const activeKey = saved.activePath ? normalizePathKey(saved.activePath) : null;
          const activeTab =
            (activeKey && restored.find((tab) => normalizePathKey(tab.path) === activeKey)) ||
            restored[0] ||
            null;
          if (activeTab) {
            setDocId(activeTab.docId);
            setFilePath(activeTab.path);
            setLanguage(activeTab.language);
            setRefreshSignal((s) => s + 1);
          }
          hydratedProjectRef.current = rootKey;
        })();

      listRecentProjects().then(setRecentProjects).catch(() => {});
      getProjectConfig().then(setProjectCfg).catch(() => {});
      refreshRunConfigs().catch(() => {});
      gitStatus()
        .then((st) => setGitBranch(st.is_repo ? st.branch : null))
        .catch(() => setGitBranch(null));
      lspStart()
        .then(setLspSnap)
        .catch(() => lspStatus().then(setLspSnap).catch(() => {}));
    },
    [refreshRunConfigs]
  );

  const handleOpenProject = useCallback(
    async (path: string) => {
      const trimmed = path.trim();
      if (!trimmed)
        return;
      try {
        setWelcomeError(null);
        const res = await openWorkspace(trimmed);
        applyOpenedWorkspace(res);
      } catch (err) {
        setWelcomeError(String(err));
        setMemAlert(String(err));
      }
    },
    [applyOpenedWorkspace]
  );

  const handlePickFolder = useCallback(async () => {
    try {
      const selected = await pickFolderDialog();
      if (selected)
        await handleOpenProject(selected);
    } catch (err) {
      setWelcomeError(String(err));
      setMemAlert(String(err));
    }
  }, [handleOpenProject]);

  const handleCloseProject = useCallback(async () => {
    hydratedProjectRef.current = null;
    activeProjectRootRef.current = null;
    await closeWorkspace().catch(() => {});
    setActiveProject(null);
    setTreeEntries([]);
    setWorkspaceKey("");
    setGitBranch(null);
    setOpenTabs([]);
    setSheetOrigin(null);
    setDocId(null);
    setFilePath(null);
    setSplitOpen(false);
    setSplitDocId(null);
    setSplitFilePath(null);
    setActivePane("primary");
    setTargetLine(null);
    setDiagnostics([]);
    setReferences([]);
    setRunRunning(false);
    setPausedLoc(null);
    listRecentProjects().then(setRecentProjects).catch(() => {});
  }, []);

  const handleRemoveRecent = useCallback(async (path: string) => {
    const updated = await removeRecentProject(path).catch(() => null);
    if (updated)
      setRecentProjects(updated);
  }, []);

  const handleSelectFile = useCallback(
    async (
      path: string,
      jumpLine: number | null = null,
      fromTree = false,
      origin: TreeSelectOrigin | null = null
    ) => {
      const reqKey = normalizePathKey(path);
      const existing = openTabsRef.current.find((tab) => normalizePathKey(tab.path) === reqKey);
      const targetPaneDoc = activePaneRef.current === "secondary" ? splitDocIdRef.current : docIdRef.current;
      if (existing && existing.docId === targetPaneDoc && jumpLine === null)
        return;

      const mediaKind = getMediaKind(path);
      if (mediaKind) {
        const mediaDocId = existing ? existing.docId : allocMediaDocId();
        if (!existing)
          setOpenTabs((prev) =>
            prev.some((tab) => normalizePathKey(tab.path) === reqKey)
              ? prev
              : [
                  ...prev,
                  {
                    docId: mediaDocId,
                    path,
                    name: fileNameFromPath(path),
                    language: mediaKind,
                    dirty: false,
                    pinned: false,
                    readOnly: true,
                  },
                ]
          );
        if (activePaneRef.current === "secondary") {
          setSplitDocId(mediaDocId);
          setSplitFilePath(path);
          setSplitTargetLine(null);
        } else {
          setDocId(mediaDocId);
          setFilePath(path);
          setTargetLine(null);
        }
        setLanguage(mediaKind);
        setRefreshSignal((s) => s + 1);
        if (!existing && fromTree && origin)
          setSheetOrigin((prev) => ({ key: (prev?.key ?? 0) + 1, ...origin }));
        return;
      }

      const opened = await openFile(path);
      const key = normalizePathKey(opened.path);
      const wasAlreadyOpen = openTabsRef.current.some((tab) => normalizePathKey(tab.path) === key);
      setOpenTabs((prev) => {
        const existingIdx = prev.findIndex((tab) => normalizePathKey(tab.path) === key);
        if (existingIdx >= 0)
          return prev.map((tab, idx) =>
              idx === existingIdx
                ? {
                    ...tab,
                    docId: opened.doc_id,
                    path: opened.path,
                    name: fileNameFromPath(opened.path),
                    language: opened.language,
                    dirty: opened.dirty,
                    readOnly: opened.read_only,
                  }
                : tab
          );
        const nextTab: EditorTab = {
          docId: opened.doc_id,
          path: opened.path,
          name: fileNameFromPath(opened.path),
          language: opened.language,
          dirty: opened.dirty,
          pinned: false,
          readOnly: opened.read_only,
        };
        return [...prev, nextTab];
      });
      if (activePaneRef.current === "secondary") {
        setSplitDocId(opened.doc_id);
        setSplitFilePath(opened.path);
        setSplitTargetLine(jumpLine);
      } else {
        setDocId(opened.doc_id);
        setFilePath(opened.path);
        setTargetLine(jumpLine);
      }
      setDocVersion(opened.version);
      setLanguage(opened.language);
      setRefreshSignal((s) => s + 1);
      if (!wasAlreadyOpen && fromTree && origin)
        setSheetOrigin((prev) => ({ key: (prev?.key ?? 0) + 1, ...origin }));
      await refreshPending();
    },
    [refreshPending]
  );

  const handleOpenJarClass = useCallback(
    async (
      jarPath: string,
      internalPath: string,
      origin: TreeSelectOrigin | null = null
    ) => {
      try {
        const opened = await openJarClass(jarPath, internalPath);
        const key = normalizePathKey(opened.path);
        const wasAlreadyOpen = openTabsRef.current.some(
          (tab) => normalizePathKey(tab.path) === key
        );
        setOpenTabs((prev) => {
          const existingIdx = prev.findIndex((tab) => normalizePathKey(tab.path) === key);
          if (existingIdx >= 0)
            return prev.map((tab, idx) =>
              idx === existingIdx
                ? {
                    ...tab,
                    docId: opened.doc_id,
                    path: opened.path,
                    name: fileNameFromPath(opened.path),
                    language: opened.language,
                    dirty: false,
                    readOnly: true,
                  }
                : tab
            );
          const nextTab: EditorTab = {
            docId: opened.doc_id,
            path: opened.path,
            name: fileNameFromPath(opened.path),
            language: opened.language,
            dirty: false,
            pinned: false,
            readOnly: true,
          };
          return [...prev, nextTab];
        });
        if (activePaneRef.current === "secondary") {
          setSplitDocId(opened.doc_id);
          setSplitFilePath(opened.path);
          setSplitTargetLine(null);
        } else {
          setDocId(opened.doc_id);
          setFilePath(opened.path);
          setTargetLine(null);
        }
        setDocVersion(opened.version);
        setLanguage(opened.language);
        setRefreshSignal((s) => s + 1);
        if (!wasAlreadyOpen && origin)
          setSheetOrigin((prev) => ({ key: (prev?.key ?? 0) + 1, ...origin }));
      } catch (err) {
        setMemAlert(String(err));
      }
    },
    []
  );

  const handleSelectTab = useCallback(
    async (targetDocId: number) => {
      const target = openTabs.find((tab) => tab.docId === targetDocId);
      if (!target)
        return;
      if (getMediaKind(target.path) || targetDocId < 0) {
        setDocId(target.docId);
        setFilePath(target.path);
        setLanguage(target.language);
        setTargetLine(null);
        setRefreshSignal((s) => s + 1);
        return;
      }
      const jarMeta = parseJarVirtualPath(target.path);
      const opened = jarMeta
        ? await openJarClass(jarMeta.jarPath, jarMeta.internalPath).catch(() => null)
        : await openFile(target.path).catch(() => null);
      if (!opened)
        return;
      if (opened.doc_id !== targetDocId)
        setOpenTabs((prev) =>
          prev.map((tab) =>
            tab.docId === targetDocId
              ? {
                  ...tab,
                  docId: opened.doc_id,
                  path: opened.path,
                  language: opened.language,
                  dirty: opened.dirty,
                  readOnly: opened.read_only,
                }
              : tab
          )
        );
      setDocId(opened.doc_id);
      setFilePath(opened.path);
      setDocVersion(opened.version);
      setLanguage(opened.language);
      setTargetLine(null);
      setRefreshSignal((s) => s + 1);
    },
    [openTabs]
  );

  const handleSelectSplitTab = useCallback(
    async (targetDocId: number) => {
      const target = openTabs.find((tab) => tab.docId === targetDocId);
      if (!target)
        return;
      if (getMediaKind(target.path) || targetDocId < 0) {
        setSplitDocId(target.docId);
        setSplitFilePath(target.path);
        setSplitTargetLine(null);
        setRefreshSignal((s) => s + 1);
        return;
      }
      const jarMeta = parseJarVirtualPath(target.path);
      const opened = jarMeta
        ? await openJarClass(jarMeta.jarPath, jarMeta.internalPath).catch(() => null)
        : await openFile(target.path).catch(() => null);
      if (!opened)
        return;
      setSplitDocId(opened.doc_id);
      setSplitFilePath(opened.path);
      setSplitTargetLine(null);
      setRefreshSignal((s) => s + 1);
    },
    [openTabs]
  );

  const handleCloseTab = useCallback(
    async (targetDocId: number) => {
      const target = openTabs.find((tab) => tab.docId === targetDocId);
      if (!target || target.pinned)
        return;
      if (targetDocId > 0)
        await closeFile(targetDocId).catch(() => false);
      const idx = openTabs.findIndex((tab) => tab.docId === targetDocId);
      const remaining = openTabs.filter((tab) => tab.docId !== targetDocId);
      setOpenTabs(remaining);
      const nextTab = remaining[idx] ?? remaining[idx - 1] ?? null;
      if (docId === targetDocId) {
        if (nextTab) {
          setDocId(nextTab.docId);
          setFilePath(nextTab.path);
          setLanguage(nextTab.language);
          setTargetLine(null);
          setRefreshSignal((s) => s + 1);
        } else {
          setDocId(null);
          setFilePath(null);
          setLanguage(null);
          setTargetLine(null);
          setDiagnostics([]);
        }
      }
      if (splitDocId === targetDocId) {
        if (nextTab) {
          setSplitDocId(nextTab.docId);
          setSplitFilePath(nextTab.path);
          setSplitTargetLine(null);
        } else {
          setSplitOpen(false);
          setSplitDocId(null);
          setSplitFilePath(null);
          setActivePane("primary");
        }
      }
    },
    [docId, splitDocId, openTabs]
  );

  const handleSplitEditor = useCallback(() => {
    if (splitOpen) {
      setSplitOpen(false);
      setActivePane("primary");
      return;
    }
    setSplitOpen(true);
    setSplitDocId(docId);
    setSplitFilePath(filePath);
    setSplitTargetLine(null);
    setActivePane("secondary");
  }, [splitOpen, docId, filePath]);

  const handleTogglePinTab = useCallback((targetDocId: number) => {
    setOpenTabs((prev) =>
      prev.map((tab) => (tab.docId === targetDocId ? { ...tab, pinned: !tab.pinned } : tab))
    );
  }, []);

  const handleStatusSync = useCallback(
    (version: number, dirty: boolean, lang: string | null) => {
      setDocVersion(version);
      setLanguage(lang);
      if (docId !== null)
        setOpenTabs((prev) =>
          prev.map((tab) =>
            tab.docId === docId && (tab.dirty !== dirty || tab.language !== lang)
              ? { ...tab, dirty, language: lang }
              : tab
          )
        );
    },
    [docId]
  );

  const handleCursorChange = useCallback((line: number, col: number) => {
    setCursor({ line, col });
  }, []);

  useEffect(() => {
    if (docId !== null)
      getAuthorMarks(docId)
        .then((marks) => setAuthorMarksByDoc((prev) => ({ ...prev, [docId]: marks })))
        .catch(() => {});
  }, [docId, refreshSignal]);

  const handleDismissAuthorMarks = useCallback(async (targetDocId: number) => {
    await dismissAuthorMarks(targetDocId, "Agent").catch(() => false);
    setAuthorMarksByDoc((prev) => ({ ...prev, [targetDocId]: [] }));
  }, []);

  const handleToggleMcp = async () => {
    const next = await setMcpEnabled(!mcpStatus.enabled);
    setMcpStatus(next);
  };

  const handleToggleMode = async () => {
    const nextMode = mcpStatus.edit_mode === "Direct" ? "Review" : "Direct";
    const next = await setAgentEditMode(nextMode);
    setMcpStatus(next);
  };

  const handleToggleLsp = async () => {
    if (lspSnap.state === "Running") {
      const snap = await lspHibernate();
      setLspSnap(snap);
    } else {
      try {
        const snap = await lspStart();
        setLspSnap(snap);
      } catch (err) {
        const snap = await lspStatus();
        setLspSnap(snap);
        setMemAlert(String(err));
      }
    }
  };

  const handleSaveConfig = async (patch: Partial<ProjectConfig>) => {
    const updated = { ...projectConfig, ...patch };
    const saved = await setProjectConfig(updated);
    setProjectCfg(saved.config);
    setDepsRefreshToken((n) => n + 1);
  };

  const handleChangeMemoryProfile = (profile: MemoryProfile) => {
    handleSaveConfig({ memory_profile: profile }).catch(() => {});
  };

  const handleApprovePending = async (pendingId: number) => {
    await approvePendingEdit(pendingId);
    await refreshPending();
    setRefreshSignal((s) => s + 1);
  };

  const handleRejectPending = async (pendingId: number) => {
    await rejectPendingEdit(pendingId);
    await refreshPending();
  };

  const handleShowReferences = useCallback((refs: LspLocation[]) => {
    setReferences(refs);
    setBottomTab("references");
  }, []);

  const syncFileBreakpoints = async (targetPath: string, nextForFile: BreakpointSpec[]) => {
    await dapSetBreakpoints(targetPath, nextForFile);
    const all = await dapListBreakpoints();
    setBreakpoints(all);
  };

  const handleToggleBreakpoint = async (line: number) => {
    if (!filePath)
      return;
    const key = normalizePathKey(filePath);
    const currentForFile = breakpoints.filter((b) => normalizePathKey(b.path) === key);
    const exists = currentForFile.some((b) => b.line === line);
    const nextForFile = exists
      ? currentForFile.filter((b) => b.line !== line)
      : [
          ...currentForFile,
          { path: filePath, line, condition: null, hit_condition: null, log_message: null },
        ];
    await syncFileBreakpoints(filePath, nextForFile);
  };

  const handleEditBreakpointCondition = async (targetPath: string, line: number) => {
    const key = normalizePathKey(targetPath);
    const currentForFile = breakpoints.filter((b) => normalizePathKey(b.path) === key);
    const existing = currentForFile.find((b) => b.line === line);
    const cond = window.prompt(
      `Breakpoint condition for line ${line} (empty removes condition):`,
      existing?.condition ?? ""
    );
    if (cond === null)
      return;
    const clean = cond.trim() || null;
    const nextForFile = existing
      ? currentForFile.map((b) => (b.line === line ? { ...b, condition: clean } : b))
      : [
          ...currentForFile,
          { path: targetPath, line, condition: clean, hit_condition: null, log_message: null },
        ];
    await syncFileBreakpoints(targetPath, nextForFile);
  };

  const handleRemoveBreakpoint = async (targetPath: string, line: number) => {
    const key = normalizePathKey(targetPath);
    const nextForFile = breakpoints.filter(
      (b) => normalizePathKey(b.path) === key && b.line !== line
    );
    await syncFileBreakpoints(targetPath, nextForFile);
  };

  useEffect(() => {
    if (!workspaceKey) {
      setBuildOverview(null);
      return;
    }
    let cancelled = false;
    detectBuildSystem()
      .then((info) => {
        if (cancelled)
          return;
        setBuildOverview(info);
        setSidebarTab((cur) => {
          if (cur === "gradle" && info.build_system !== "Gradle")
            return "project";
          if (cur === "maven" && info.build_system !== "Maven")
            return "project";
          return cur;
        });
        setBottomTab((cur) => {
          if (cur === "gradle" && info.build_system !== "Gradle")
            return "terminal";
          if (cur === "maven" && info.build_system !== "Maven")
            return "terminal";
          return cur;
        });
      })
      .catch(() => {
        if (!cancelled)
          setBuildOverview(null);
      });
    return () => {
      cancelled = true;
    };
  }, [workspaceKey]);

  const handleStartBuildTask = useCallback(
    async (task: string) => {
      const targetTab = buildOverview?.build_system === "Maven" ? "maven" : "gradle";
      setBuildTaskLogs([]);
      setBuildTaskName(task);
      setBuildTaskRunning(true);
      setBottomTab(targetTab);
      try {
        await startBuildTask(task);
      } catch (e) {
        setBuildTaskRunning(false);
        setBuildTaskLogs((prev) => [...prev, `[Error] ${String(e)}\n`]);
      }
    },
    [buildOverview?.build_system]
  );

  const handleStopBuildTask = useCallback(() => {
    stopBuildTask().catch(() => {});
  }, []);

  const handleEnsureGradleRunConfigs = useCallback(
    async (tasks: { name: string; path: string }[], rootName: string) => {
      let latest = runConfigs;
      for (const task of tasks) {
        const exists = latest.some(
          (c) =>
            c.kind.type === "GradleTask" &&
            (c.kind.tasks[0] === task.path || c.kind.tasks[0] === task.name)
        );
        if (exists)
          continue;
        latest = await saveRunConfig({
          id: "",
          name: `${rootName} [${task.name}]`,
          kind: { type: "GradleTask", tasks: [task.path] },
          jdk_path: null,
          vm_options: [],
          program_args: [],
          env: {},
          working_dir: null,
        });
      }
      if (latest !== runConfigs) {
        setRunConfigs(latest);
        setSelectedConfigId((prev) =>
          prev && latest.some((c) => c.id === prev) ? prev : latest[0]?.id ?? ""
        );
      }
    },
    [runConfigs]
  );

  const recentStorageKey = activeProject?.root
    ? `kava.recentRunConfigs:${activeProject.root}`
    : null;

  useEffect(() => {
    if (!recentStorageKey) {
      setRecentConfigIds([]);
      return;
    }
    try {
      const raw = localStorage.getItem(recentStorageKey);
      const parsed = raw ? JSON.parse(raw) : [];
      setRecentConfigIds(Array.isArray(parsed) ? parsed.filter((x) => typeof x === "string") : []);
    } catch {
      setRecentConfigIds([]);
    }
  }, [recentStorageKey]);

  const recordRecentConfig = useCallback(
    (id: string) => {
      if (!id)
        return;
      setRecentConfigIds((prev) => {
        const next = [id, ...prev.filter((x) => x !== id)].slice(0, 5);
        if (recentStorageKey)
          try {
            localStorage.setItem(recentStorageKey, JSON.stringify(next));
          } catch {}
        return next;
      });
    },
    [recentStorageKey]
  );

  const handleSelectConfig = useCallback(
    (id: string) => {
      setSelectedConfigId(id);
      recordRecentConfig(id);
    },
    [recordRecentConfig]
  );

  const runConfigById = async (id: string) => {
    handleSelectConfig(id);
    setRunLogs([]);
    setBottomTab("run");
    setRunRunning(true);
    try {
      await runConfiguration(id);
    } catch (e) {
      setRunRunning(false);
      setRunLogs((prev) => [...prev, `[Error] ${String(e)}\n`]);
    }
  };

  const debugConfigById = async (id: string) => {
    handleSelectConfig(id);
    setDebugLogs([]);
    setBottomTab("debug");
    try {
      const st = await dapStartDebug(id);
      setDebugState(st);
    } catch (e) {
      setDebugLogs((prev) => [...prev, `[Error] ${String(e)}\n`]);
      setMemAlert(String(e));
    }
  };

  const handleRun = async () => {
    if (!selectedConfigId) {
      setShowRunModal(true);
      return;
    }
    await runConfigById(selectedConfigId);
  };

  const handleDebug = async () => {
    if (!selectedConfigId) {
      setShowRunModal(true);
      return;
    }
    await debugConfigById(selectedConfigId);
  };

  handleRunRef.current = () => {
    void handleRun();
  };
  handleDebugRef.current = () => {
    void handleDebug();
  };

  const handleStopAll = async () => {
    if (runRunning) {
      await stopRunProcess().catch(() => {});
      setRunRunning(false);
    }
    if (debugState.status === "Running" || debugState.status === "Paused" || debugState.status === "Launching") {
      const st = await dapStopDebug().catch(() => ({ status: "Idle" as const }));
      setDebugState(st);
      setPausedLoc(null);
    }
  };

  const handlePausedLocation = useCallback(
    (path: string | null, line: number | null) => {
      if (!path || line === null) {
        setPausedLoc(null);
        return;
      }
      setPausedLoc({ path, line });
      handleSelectFile(path, line).catch(() => {});
    },
    [handleSelectFile]
  );

  const handleRunLineClick = async (lineText: string) => {
    const resolved = await resolveStacktrace(lineText);
    if (resolved)
      handleSelectFile(resolved.path, resolved.line).catch(() => {});
  };

  const activeFileBreakpoints = filePath
    ? breakpoints.filter((b) => normalizePathKey(b.path) === normalizePathKey(filePath))
    : [];
  const activePausedLine =
    filePath && pausedLoc && normalizePathKey(pausedLoc.path) === normalizePathKey(filePath)
      ? pausedLoc.line
      : null;

  const isDebugActive =
    debugState.status === "Running" ||
    debugState.status === "Paused" ||
    debugState.status === "Launching";

  if (!activeProject)
    return (
      <>
        <WelcomeScreen
          recentProjects={recentProjects}
          errorMessage={welcomeError}
          mcpStatus={mcpStatus}
          onToggleMcp={handleToggleMcp}
          onNewProject={() => setShowNewProjectModal(true)}
          onOpenProject={handleOpenProject}
          onPickFolder={handlePickFolder}
          onRemoveRecent={handleRemoveRecent}
          onProjectsChanged={setRecentProjects}
          onOpenPreferences={() => setShowPreferencesModal(true)}
        />
        {showNewProjectModal && (
          <NewProjectModal
            defaultBasePackage={preferences.defaultBasePackage}
            onClose={() => setShowNewProjectModal(false)}
            onCreated={(res) => {
              setShowNewProjectModal(false);
              applyOpenedWorkspace(res);
            }}
          />
        )}
        {showPreferencesModal && (
          <SettingsModal
            preferences={preferences}
            themes={themes}
            themeId={themeId}
            onChangeTheme={setThemeId}
            onThemesChanged={(next, selectId) => {
              setThemes(next);
              if (selectId)
                setThemeId(selectId);
            }}
            onSaved={setPreferences}
            onClose={() => setShowPreferencesModal(false)}
          />
        )}
      </>
    );

  return (
    <div className="ide-shell">
      <TopToolbar
        projectName={activeProject.name}
        projectRoot={activeProject.root}
        projectThumbnail={activeProject.thumbnailUrl}
        recentProjects={recentProjects}
        gitBranch={gitBranch}
        themes={themes}
        themeId={themeId}
        onChangeTheme={setThemeId}
        runConfigs={runConfigs}
        selectedConfigId={selectedConfigId}
        recentConfigIds={recentConfigIds}
        runRunning={runRunning}
        isDebugActive={isDebugActive}
        onSelectConfig={handleSelectConfig}
        onRun={handleRun}
        onDebug={handleDebug}
        onRunConfig={(id) => void runConfigById(id)}
        onDebugConfig={(id) => void debugConfigById(id)}
        onStopAll={handleStopAll}
        onOpenConfigs={() => setShowRunModal(true)}
        onNewProject={() => setShowNewProjectModal(true)}
        onPickFolder={handlePickFolder}
        onOpenProject={handleOpenProject}
        onCloseProject={handleCloseProject}
        onOpenProjectSettings={() =>
          setProjectSettingsModal({ open: true, category: "sdk" })
        }
        onOpenPreferences={() => setShowPreferencesModal(true)}
        onSaveFile={() => {
          if (docId !== null && docId > 0)
            saveFile(docId).catch(() => {});
        }}
        onExitApp={() => {
          exitApp().catch(() => {});
        }}
        onOpenGitPanel={() => setSidebarTab("git")}
        onSelectSidebarTab={setSidebarTab}
        onSelectBottomTab={setBottomTab}
      />

      <div className="main-split">
        <DockHost
          kind="sidebar"
          orientation={sidebarTabOrientation}
          activeId={sidebarTab}
          panels={resolveVisiblePanels<LeftPanelId>(getLeftPanelDescriptors(), {
            buildOverview,
            projectConfig,
            diagnosticsCount: diagnostics.length,
            referencesCount: references.length,
            runRunning,
            isDebugActive,
            buildTaskRunning,
          })}
          ctx={{
            buildOverview,
            projectConfig,
            diagnosticsCount: diagnostics.length,
            referencesCount: references.length,
            runRunning,
            isDebugActive,
            buildTaskRunning,
          }}
          onSelect={setSidebarTab}
          style={{ width: `${sidebarWidth}px` }}
        >
          {sidebarTab === "project" ? (
            <FileTree
              projectName={activeProject.name}
              projectRoot={activeProject.root}
              entries={treeEntries}
              activePath={filePath}
              diagnostics={diagnostics}
              projectJdkPath={projectConfig.jdk_path}
              depsRefreshToken={depsRefreshToken}
              tabBarOrientation={sidebarTabOrientation}
              onChangeTabBarOrientation={setSidebarTabOrientation}
              onSelectFile={(p, line, origin) =>
                handleSelectFile(p, line ?? null, true, origin ?? null)
              }
              onSelectJarClass={(jarPath, internalPath, origin) =>
                handleOpenJarClass(jarPath, internalPath, origin ?? null)
              }
              onOpenBuildPath={() =>
                setProjectSettingsModal({ open: true, category: "buildpath" })
              }
              onRefreshRoot={async () => {
                const loaded = await listDirectory(activeProject.root);
                setTreeEntries(loaded);
              }}
            />
          ) : sidebarTab === "git" ? (
            <GitPanel
              workspaceKey={workspaceKey}
              onOpenFile={(p, line) => handleSelectFile(p, line ?? null)}
            />
          ) : sidebarTab === "gradle" ? (
            <GradlePanel
              workspaceRoot={workspaceKey}
              projectConfig={projectConfig}
              runConfigs={runConfigs}
              onRunBuildTask={handleStartBuildTask}
              onRunConfig={(id) => void runConfigById(id)}
              onDebugConfig={(id) => void debugConfigById(id)}
              onSaveConfig={handleSaveConfig}
              onEnsureRunConfigs={handleEnsureGradleRunConfigs}
              onLinkGradleProject={(dir) => void handleOpenProject(dir)}
              onCreateRunConfig={(task, rootName) => {
                setRunModalDraft({
                  id: "",
                  name: `${rootName} [${task.name}]`,
                  kind: { type: "GradleTask", tasks: [task.path] },
                  jdk_path: null,
                  vm_options: [],
                  program_args: [],
                  env: {},
                  working_dir: null,
                });
                setShowRunModal(true);
              }}
              onOpenProjectSettings={(cat) =>
                setProjectSettingsModal({ open: true, category: cat })
              }
            />
          ) : (
            <JavaSidePanel
              mode={sidebarTab}
              workspaceRoot={workspaceKey}
              projectConfig={projectConfig}
              onSaveJdk={(jdkPath) => handleSaveConfig({ jdk_path: jdkPath })}
              onOpenLocation={(p, line) => handleSelectFile(p, line)}
              onRunBuildTask={handleStartBuildTask}
              onOpenProjectSettings={(cat) =>
                setProjectSettingsModal({ open: true, category: cat })
              }
            />
          )}
        </DockHost>
        <div
          className={`sidebar-resizer ${isResizingSidebar ? "dragging" : ""}`}
          onMouseDown={handleStartSidebarResize}
          onDoubleClick={() => {
            setSidebarWidth(DEFAULT_SIDEBAR_WIDTH);
            try {
              localStorage.setItem(SIDEBAR_WIDTH_KEY, String(DEFAULT_SIDEBAR_WIDTH));
            } catch {}
          }}
          title="Drag to resize (double-click to reset)"
        />

        <main className="workspace-center">
          <section className="editor-pane">
            <div ref={editorSplitRowRef} className="editor-split-row">
              <div
                className="editor-split-pane"
                style={{ flex: splitOpen ? `0 0 ${splitRatio}%` : "1 1 100%" }}
              >
                <CodeEditor
                  docId={docId}
                  filePath={filePath}
                  tabs={openTabs}
                  activeDocId={docId}
                  sheetOrigin={sheetOrigin}
                  targetLine={targetLine}
                  refreshSignal={refreshSignal}
                  pendingEdits={pendingEdits}
                  authorMarks={docId !== null ? authorMarksByDoc[docId] ?? [] : []}
                  onDismissAuthorMarks={handleDismissAuthorMarks}
                  breakpoints={activeFileBreakpoints}
                  pausedLine={activePausedLine}
                  preferences={preferences}
                  paneId="primary"
                  isFocusedPane={activePane === "primary"}
                  isSplitOpen={splitOpen}
                  onFocusPane={() => setActivePane("primary")}
                  onSplitEditor={handleSplitEditor}
                  onDocumentMutated={() => setRefreshSignal((s) => s + 1)}
                  onSelectTab={handleSelectTab}
                  onCloseTab={handleCloseTab}
                  onTogglePinTab={handleTogglePinTab}
                  onToggleBreakpoint={handleToggleBreakpoint}
                  onEditBreakpointCondition={(line) => {
                    if (filePath)
                      handleEditBreakpointCondition(filePath, line);
                  }}
                  onCursorChange={handleCursorChange}
                  onStatusSync={handleStatusSync}
                  onApprovePending={handleApprovePending}
                  onRejectPending={handleRejectPending}
                  onDiagnosticsUpdate={setDiagnostics}
                  onNavigateLocation={(p, line) => handleSelectFile(p, line)}
                  onShowReferences={handleShowReferences}
                />
              </div>
              {splitOpen && (
                <>
                  <div
                    className={`editor-split-divider ${isResizingSplit ? "dragging" : ""}`}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      setIsResizingSplit(true);
                    }}
                  />
                  <div className="editor-split-pane" style={{ flex: "1 1 0" }}>
                    <CodeEditor
                      docId={splitDocId}
                      filePath={splitFilePath}
                      tabs={openTabs}
                      activeDocId={splitDocId}
                      sheetOrigin={null}
                      targetLine={splitTargetLine}
                      refreshSignal={refreshSignal}
                      pendingEdits={pendingEdits}
                      authorMarks={splitDocId !== null ? authorMarksByDoc[splitDocId] ?? [] : []}
                      onDismissAuthorMarks={handleDismissAuthorMarks}
                      breakpoints={
                        splitFilePath
                          ? breakpoints.filter(
                              (b) => normalizePathKey(b.path) === normalizePathKey(splitFilePath)
                            )
                          : []
                      }
                      pausedLine={
                        splitFilePath &&
                        pausedLoc &&
                        normalizePathKey(pausedLoc.path) === normalizePathKey(splitFilePath)
                          ? pausedLoc.line
                          : null
                      }
                      preferences={preferences}
                      paneId="secondary"
                      isFocusedPane={activePane === "secondary"}
                      isSplitOpen={splitOpen}
                      onFocusPane={() => setActivePane("secondary")}
                      onCloseSplit={() => {
                        setSplitOpen(false);
                        setActivePane("primary");
                      }}
                      onDocumentMutated={() => setRefreshSignal((s) => s + 1)}
                      onSelectTab={handleSelectSplitTab}
                      onCloseTab={handleCloseTab}
                      onTogglePinTab={handleTogglePinTab}
                      onToggleBreakpoint={handleToggleBreakpoint}
                      onEditBreakpointCondition={(line) => {
                        if (splitFilePath)
                          handleEditBreakpointCondition(splitFilePath, line);
                      }}
                      onCursorChange={handleCursorChange}
                      onStatusSync={handleStatusSync}
                      onApprovePending={handleApprovePending}
                      onRejectPending={handleRejectPending}
                      onDiagnosticsUpdate={setDiagnostics}
                      onNavigateLocation={(p, line) => handleSelectFile(p, line)}
                      onShowReferences={handleShowReferences}
                    />
                  </div>
                </>
              )}
            </div>
          </section>

          <DockHost
            kind="bottom"
            orientation={bottomTabOrientation}
            activeId={bottomTab}
            panels={resolveVisiblePanels<BottomPanelId>(
              getBottomPanelDescriptors({
                buildOverview,
                projectConfig,
                diagnosticsCount: diagnostics.length,
                referencesCount: references.length,
                runRunning,
                isDebugActive,
                buildTaskRunning,
              }),
              {
                buildOverview,
                projectConfig,
                diagnosticsCount: diagnostics.length,
                referencesCount: references.length,
                runRunning,
                isDebugActive,
                buildTaskRunning,
              }
            )}
            ctx={{
              buildOverview,
              projectConfig,
              diagnosticsCount: diagnostics.length,
              referencesCount: references.length,
              runRunning,
              isDebugActive,
              buildTaskRunning,
            }}
            onSelect={setBottomTab}
            extraTabBarEnd={
              <Tooltip content="Cambiar orientación de pestañas" side="top">
                <button
                  type="button"
                  className="icon-tab-btn tab-orient-toggle"
                  onClick={() =>
                    setBottomTabOrientation((v) => (v === "horizontal" ? "vertical" : "horizontal"))
                  }
                  aria-label="Cambiar orientación de pestañas"
                >
                  <Icon
                    name="nav.panel-bottom"
                    size="sm"
                    tone="muted"
                    rotate={bottomTabOrientation === "horizontal" ? 0 : 90}
                  />
                </button>
              </Tooltip>
            }
          >
            {bottomTab === "terminal" ? (
              <TerminalPanel
                onOpenStacktrace={(path, line) => handleSelectFile(path, line)}
              />
            ) : bottomTab === "gradle" || bottomTab === "maven" ? (
              <div className="run-console">
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 6, gap: 8 }}>
                  <span className="empty-hint" style={{ margin: 0 }}>
                    {buildTaskName
                      ? `${bottomTab === "gradle" ? "Gradle" : "Maven"}: ${buildTaskName} (${buildTaskRunning ? "Running..." : "Finished"})`
                      : `Select a ${bottomTab === "gradle" ? "Gradle" : "Maven"} task from the sidebar to run.`}
                  </span>
                  {buildTaskRunning && (
                    <Tooltip content="Detener tarea" side="left">
                      <button
                        type="button"
                        className="kava-icon-btn sm"
                        onClick={handleStopBuildTask}
                        aria-label="Detener tarea"
                      >
                        <Icon name="run.stop" size="sm" tone="stop" />
                      </button>
                    </Tooltip>
                  )}
                </div>
                {buildTaskLogs.join("").split(/\r?\n/).map((line, i) => (
                  <div
                    key={i}
                    className="run-line"
                    onClick={() => handleRunLineClick(line)}
                  >
                    {line}
                  </div>
                ))}
              </div>
            ) : bottomTab === "run" ? (
              <div className="run-console">
                {runLogs.length === 0 && (
                  <div className="empty-hint">{t("bottom.runEmpty")}</div>
                )}
                {runLogs.join("").split(/\r?\n/).map((line, i) => (
                  <div
                    key={i}
                    className="run-line"
                    onClick={() => handleRunLineClick(line)}
                  >
                    {line}
                  </div>
                ))}
              </div>
            ) : bottomTab === "debug" ? (
              <DebugPanel
                debugState={debugState}
                breakpoints={breakpoints}
                debugLogs={debugLogs}
                onNavigateLocation={(p, line) => handleSelectFile(p, line)}
                onPausedLocation={handlePausedLocation}
                onRemoveBreakpoint={handleRemoveBreakpoint}
                onEditBreakpointCondition={handleEditBreakpointCondition}
              />
            ) : (
              <ProblemsPanel
                mode={bottomTab}
                activePath={filePath}
                diagnostics={diagnostics}
                references={references}
                onNavigate={(p, line) => handleSelectFile(p, line)}
              />
            )}
          </DockHost>
        </main>
      </div>

      <StatusBar
        cursorLine={cursor.line}
        cursorCol={cursor.col}
        language={language}
        docVersion={docVersion}
        mcpStatus={mcpStatus}
        lspStatus={lspSnap}
        memoryProfile={projectConfig.memory_profile}
        memorySnapshot={memorySnapshot}
        onToggleMcp={handleToggleMcp}
        onToggleMode={handleToggleMode}
        onToggleLsp={handleToggleLsp}
        onChangeMemoryProfile={handleChangeMemoryProfile}
      />

      {showRunModal && (
        <RunConfigModal
          configs={runConfigs}
          selectedId={selectedConfigId || null}
          initialDraft={runModalDraft}
          onClose={() => {
            setShowRunModal(false);
            setRunModalDraft(null);
          }}
          onChanged={(next, selectId) => {
            setRunConfigs(next);
            if (selectId)
              setSelectedConfigId(selectId);
          }}
        />
      )}
      {showNewProjectModal && (
        <NewProjectModal
          defaultBasePackage={preferences.defaultBasePackage}
          onClose={() => setShowNewProjectModal(false)}
          onCreated={(res) => {
            setShowNewProjectModal(false);
            applyOpenedWorkspace(res);
          }}
        />
      )}
      {showPreferencesModal && (
        <SettingsModal
          preferences={preferences}
          themes={themes}
          themeId={themeId}
          onChangeTheme={setThemeId}
          onThemesChanged={(next, selectId) => {
            setThemes(next);
            if (selectId)
              setThemeId(selectId);
          }}
          onSaved={setPreferences}
          onClose={() => setShowPreferencesModal(false)}
        />
      )}
      {projectSettingsModal.open && (
        <ProjectSettingsModal
          projectName={activeProject.name}
          projectRoot={activeProject.root}
          projectConfig={projectConfig}
          lspSnapshot={lspSnap}
          initialCategory={projectSettingsModal.category}
          onApplied={(next) => {
            setProjectCfg(next);
            setDepsRefreshToken((n) => n + 1);
            resolveProjectThumbnail(next.thumbnail ?? null)
              .then((url) =>
                setActiveProject((prev) => (prev ? { ...prev, thumbnailUrl: url } : prev))
              )
              .catch(() => {});
            listRecentProjects().then(setRecentProjects).catch(() => {});
          }}
          onLspStatusChange={setLspSnap}
          onOpenFile={(p) => handleSelectFile(p, null)}
          onClose={() => setProjectSettingsModal((prev) => ({ ...prev, open: false }))}
        />
      )}
    </div>
  );
}
