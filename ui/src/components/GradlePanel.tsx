import { Icon } from "../icons/Icon";
import { Tooltip } from "./Tooltip";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import {
  GradleProjectModel,
  GradleTaskNode,
  inspectGradleProject,
  listProjectJars,
  pickFolderDialog,
  ProjectConfig,
  RunConfiguration,
} from "../api/tauri";

interface GradlePanelProps {
  workspaceRoot: string;
  projectConfig: ProjectConfig;
  runConfigs: RunConfiguration[];
  onRunBuildTask: (task: string) => Promise<void> | void;
  onRunConfig: (id: string) => void;
  onDebugConfig: (id: string) => void;
  onSaveConfig: (patch: Partial<ProjectConfig>) => void;
  onCreateRunConfig?: (task: GradleTaskNode, rootName: string) => void;
  onEnsureRunConfigs?: (tasks: GradleTaskNode[], rootName: string) => Promise<void> | void;
  onOpenProjectSettings?: (category: "sdk" | "buildpath" | "gradle") => void;
  onLinkGradleProject?: (dir: string) => void;
}

interface GradleViewPrefs {
  showCounts: boolean;
  showUngrouped: boolean;
  showFilterBar: boolean;
  showCustomRunner: boolean;
  showDescriptions: boolean;
  singleClickRun: boolean;
}

const DEFAULT_VIEW_PREFS: GradleViewPrefs = {
  showCounts: false,
  showUngrouped: true,
  showFilterBar: true,
  showCustomRunner: true,
  showDescriptions: false,
  singleClickRun: false,
};

const SEED_TASK_NAMES = [
  "runClient",
  "runServer",
  "run",
  "neoForgeIdeSync",
  "clean",
  "build",
  "test",
];

const PINNED_KEY_PREFIX = "kava.gradle.pinned:";
const VIEW_PREFS_KEY = "kava.gradle.viewPrefs";

const GROUP_PRIORITY: Record<string, number> = {
  application: 10,
  run: 15,
  neoforge: 20,
  moddev: 21,
  forge: 22,
  fabric: 23,
  loom: 24,
  build: 30,
  verification: 40,
  documentation: 50,
  distribution: 60,
  publishing: 70,
  "build setup": 80,
  ide: 90,
  help: 100,
  quick: 110,
  other: 999,
};

function groupPriority(group: string): number {
  const key = group.trim().toLowerCase();
  return GROUP_PRIORITY[key] ?? 200;
}

function loadViewPrefs(): GradleViewPrefs {
  try {
    const raw = localStorage.getItem(VIEW_PREFS_KEY);
    if (!raw)
      return DEFAULT_VIEW_PREFS;
    return { ...DEFAULT_VIEW_PREFS, ...JSON.parse(raw) };
  } catch {
    return DEFAULT_VIEW_PREFS;
  }
}

function ChevronIcon({ expanded }: { expanded: boolean }) {
  return (
    <svg
      className={`tree-chevron-svg ${expanded ? "expanded" : ""}`}
      width="12"
      height="12"
      viewBox="0 0 12 12"
      fill="none"
      aria-hidden="true"
    >
      <path
        d="M4.3 2.7L7.8 6L4.3 9.3"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function ViewOptionsIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M2.5 4.5H13.5M2.5 8H13.5M2.5 11.5H13.5" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
      <circle cx="5.5" cy="4.5" r="1.4" fill="var(--panel)" stroke="currentColor" strokeWidth="1.2" />
      <circle cx="10.5" cy="8" r="1.4" fill="var(--panel)" stroke="currentColor" strokeWidth="1.2" />
      <circle cx="6.5" cy="11.5" r="1.4" fill="var(--panel)" stroke="currentColor" strokeWidth="1.2" />
    </svg>
  );
}

type GradleFolderVariant = "root" | "pinned" | "tasks" | "deps" | "runs" | "group" | "depcfg";

function FolderIcon({ open, variant = "group" }: { open: boolean; variant?: GradleFolderVariant }) {
  return (
    <svg
      className={`tree-type-icon is-folder gradle-folder-${variant}`}
      width="15"
      height="15"
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
    >
      {open ? (
        <>
          <path
            d="M1.8 4.2C1.8 3.54 2.34 3 3 3H6.1L7.3 4.3H13C13.66 4.3 14.2 4.84 14.2 5.5V6.6H3.3L1.8 12.2V4.2Z"
            fill="currentColor"
            opacity="0.22"
          />
          <path
            d="M1.8 4.2C1.8 3.54 2.34 3 3 3H6.1L7.3 4.3H13C13.66 4.3 14.2 4.84 14.2 5.5V6.5M2 12.6L3.4 6.6H14.4L13 12.6C12.88 13.06 12.46 13.4 11.98 13.4H2.9C2.26 13.4 1.85 13.08 2 12.6Z"
            stroke="currentColor"
            strokeWidth="1.2"
            strokeLinejoin="round"
          />
        </>
      ) : (
        <>
          <path
            d="M1.8 4.2C1.8 3.54 2.34 3 3 3H6.1L7.3 4.3H13C13.66 4.3 14.2 4.84 14.2 5.5V12C14.2 12.66 13.66 13.2 13 13.2H3C2.34 13.2 1.8 12.66 1.8 12V4.2Z"
            fill="currentColor"
            opacity="0.16"
          />
          <path
            d="M1.8 4.2C1.8 3.54 2.34 3 3 3H6.1L7.3 4.3H13C13.66 4.3 14.2 4.84 14.2 5.5V12C14.2 12.66 13.66 13.2 13 13.2H3C2.34 13.2 1.8 12.66 1.8 12V4.2Z"
            stroke="currentColor"
            strokeWidth="1.2"
            strokeLinejoin="round"
          />
        </>
      )}
    </svg>
  );
}

function TaskIcon() {
  return (
    <svg className="tree-item-icon gradle-task-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <circle cx="8" cy="8" r="5.2" stroke="currentColor" strokeWidth="1.25" opacity="0.85" />
      <path d="M6.7 5.7L10.7 8L6.7 10.3V5.7Z" fill="currentColor" opacity="0.85" />
    </svg>
  );
}

function DepIcon() {
  return (
    <svg className="tree-item-icon gradle-dep-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M8 2.2L13 5V11L8 13.8L3 11V5L8 2.2Z" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" />
      <path d="M3 5L8 7.8L13 5M8 7.8V13.8" stroke="currentColor" strokeWidth="1.1" />
    </svg>
  );
}

function RunConfigIcon() {
  return (
    <svg className="tree-item-icon gradle-run-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M4.5 3.5L12.5 8L4.5 12.5V3.5Z" stroke="currentColor" strokeWidth="1.25" strokeLinejoin="round" />
    </svg>
  );
}

function LoadingSpinner() {
  return (
    <svg className="gradle-spinner" width="12" height="12" viewBox="0 0 16 16" fill="none" aria-label="Loading">
      <circle cx="8" cy="8" r="5.5" stroke="currentColor" strokeOpacity="0.22" strokeWidth="1.8" />
      <path d="M13.5 8A5.5 5.5 0 0 0 8 2.5" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
    </svg>
  );
}

function TreeGuides({ depth }: { depth: number }) {
  if (depth <= 0)
    return null;
  return (
    <>
      {Array.from({ length: depth }, (_, i) => (
        <span key={i} className="tree-guide" aria-hidden="true" />
      ))}
    </>
  );
}

function loadPinned(workspaceRoot: string): string[] {
  try {
    const raw = localStorage.getItem(`${PINNED_KEY_PREFIX}${workspaceRoot}`);
    if (!raw)
      return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export function GradlePanel({
  workspaceRoot,
  projectConfig,
  runConfigs,
  onRunBuildTask,
  onRunConfig,
  onDebugConfig,
  onSaveConfig,
  onCreateRunConfig,
  onEnsureRunConfigs,
  onOpenProjectSettings,
  onLinkGradleProject,
}: GradlePanelProps) {
  const [model, setModel] = useState<GradleProjectModel | null>(null);
  const [jars, setJars] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [filter, setFilter] = useState("");
  const [prefs, setPrefs] = useState<GradleViewPrefs>(() => loadViewPrefs());
  const [pinnedPaths, setPinnedPaths] = useState<string[]>(() => loadPinned(workspaceRoot));
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [expandedNodes, setExpandedNodes] = useState<Record<string, boolean>>({
    pinned: true,
    root: true,
    "sec:tasks": true,
    "sec:deps": false,
    "sec:configs": true,
  });
  const [customTask, setCustomTask] = useState("");
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuPos, setMenuPos] = useState<{ top: number; left: number } | null>(null);

  const treeRef = useRef<HTMLDivElement | null>(null);
  const menuBtnRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const customInputRef = useRef<HTMLInputElement | null>(null);
  const seededRootRef = useRef<string | null>(null);

  const loadAll = async (forceRefresh: boolean) => {
    setLoading(true);
    try {
      const [nextModel, nextJars] = await Promise.all([
        inspectGradleProject(forceRefresh),
        listProjectJars().catch(() => []),
      ]);
      setModel(nextModel);
      setJars(nextJars);
      if (
        onEnsureRunConfigs &&
        runConfigs.length === 0 &&
        seededRootRef.current !== workspaceRoot &&
        nextModel.tasks.length > 0
      ) {
        seededRootRef.current = workspaceRoot;
        const picked: GradleTaskNode[] = [];
        for (const name of SEED_TASK_NAMES) {
          const match = nextModel.tasks.find((t) => t.name === name);
          if (match)
            picked.push(match);
          if (picked.length >= 5)
            break;
        }
        if (picked.length > 0)
          void onEnsureRunConfigs(picked, nextModel.root_name);
      }
    } catch {
      // keep previous state on transient failure
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    setPinnedPaths(loadPinned(workspaceRoot));
    void loadAll(false);
  }, [workspaceRoot]);

  useEffect(() => {
    try {
      localStorage.setItem(`${PINNED_KEY_PREFIX}${workspaceRoot}`, JSON.stringify(pinnedPaths));
    } catch {}
  }, [workspaceRoot, pinnedPaths]);

  useEffect(() => {
    try {
      localStorage.setItem(VIEW_PREFS_KEY, JSON.stringify(prefs));
    } catch {}
  }, [prefs]);

  const updateMenuPosition = useCallback(() => {
    const sidebarEl = treeRef.current?.closest(".sidebar") ?? treeRef.current;
    const btnEl = menuBtnRef.current;
    if (!sidebarEl)
      return;
    const sidebarRect = sidebarEl.getBoundingClientRect();
    const btnRect = btnEl?.getBoundingClientRect();
    const menuWidth = 230;
    const gap = 6;
    const spaceRight = window.innerWidth - sidebarRect.right;
    const left =
      spaceRight >= menuWidth + gap + 8
        ? sidebarRect.right + gap
        : Math.max(8, sidebarRect.left - menuWidth - gap);
    const rawTop = btnRect ? btnRect.top : sidebarRect.top + 32;
    const top = Math.max(8, Math.min(rawTop, window.innerHeight - 320));
    setMenuPos({ top, left });
  }, []);

  useLayoutEffect(() => {
    if (!menuOpen)
      return;
    updateMenuPosition();
    window.addEventListener("resize", updateMenuPosition);
    return () => window.removeEventListener("resize", updateMenuPosition);
  }, [menuOpen, updateMenuPosition]);

  useEffect(() => {
    if (!menuOpen)
      return;
    const onPointerDown = (e: globalThis.MouseEvent) => {
      const target = e.target as Node;
      if (popoverRef.current?.contains(target) || menuBtnRef.current?.contains(target))
        return;
      setMenuOpen(false);
    };
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape")
        setMenuOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [menuOpen]);

  const offline = projectConfig.gradle?.offline ?? false;
  const downloadSources = projectConfig.gradle?.download_sources ?? false;

  const toggleNode = (key: string) =>
    setExpandedNodes((prev) => ({ ...prev, [key]: !(prev[key] ?? true) }));

  const expandCollapseAll = (expand: boolean) => {
    const next: Record<string, boolean> = {
      pinned: expand,
      root: expand,
      "sec:tasks": expand,
      "sec:deps": expand,
      "sec:configs": expand,
    };
    if (model) {
      for (const proj of model.subprojects)
        next[`proj:${proj}`] = expand;
      for (const task of model.tasks)
        next[`grp:${task.project}:${task.group}`] = expand;
      for (const cfg of model.dependencies ?? [])
        next[`depcfg:${cfg.name}`] = expand;
    }
    setExpandedNodes(next);
  };

  const togglePin = (taskPath: string) => {
    setPinnedPaths((prev) =>
      prev.includes(taskPath) ? prev.filter((p) => p !== taskPath) : [...prev, taskPath]
    );
  };

  const runTaskWithArgs = (task: GradleTaskNode, debug = false) => {
    if (onEnsureRunConfigs)
      void onEnsureRunConfigs([task], rootName);
    const cmd = debug ? `${task.path} --debug-jvm` : task.path;
    void onRunBuildTask(cmd);
  };

  const handleLinkProject = async () => {
    const dir = await pickFolderDialog().catch(() => null);
    if (dir && onLinkGradleProject)
      onLinkGradleProject(dir);
  };

  const countSuffix = (n: number) => (prefs.showCounts ? ` (${n})` : "");

  const filteredTasks = useMemo(() => {
    const all = model?.tasks ?? [];
    const q = filter.trim().toLowerCase();
    return all.filter((t) => {
      if (!prefs.showUngrouped && t.group === "other" && !q)
        return false;
      if (!q)
        return true;
      return (
        t.name.toLowerCase().includes(q) ||
        t.path.toLowerCase().includes(q) ||
        t.group.toLowerCase().includes(q) ||
        t.description.toLowerCase().includes(q)
      );
    });
  }, [model, filter, prefs.showUngrouped]);

  const orderedGroupsByProject = useMemo(() => {
    const projMap = new Map<string, Array<[string, GradleTaskNode[]]>>();
    const temp = new Map<string, Map<string, GradleTaskNode[]>>();
    for (const task of filteredTasks) {
      let grpMap = temp.get(task.project);
      if (!grpMap) {
        grpMap = new Map<string, GradleTaskNode[]>();
        temp.set(task.project, grpMap);
      }
      const list = grpMap.get(task.group) ?? [];
      list.push(task);
      grpMap.set(task.group, list);
    }
    for (const [proj, grpMap] of temp.entries()) {
      const sorted = Array.from(grpMap.entries()).sort(([ga], [gb]) => {
        const pa = groupPriority(ga);
        const pb = groupPriority(gb);
        return pa !== pb ? pa - pb : ga.localeCompare(gb);
      });
      projMap.set(proj, sorted);
    }
    return projMap;
  }, [filteredTasks]);

  const gradleRunConfigs = useMemo(
    () => runConfigs.filter((c) => c.kind.type === "GradleTask"),
    [runConfigs]
  );

  const pinnedTasks = useMemo(() => {
    const map = new Map((model?.tasks ?? []).map((t) => [t.path, t]));
    return pinnedPaths.map(
      (p) => map.get(p) ?? { name: p, path: p, group: "pinned", description: "", project: ":" }
    );
  }, [model, pinnedPaths]);

  const rootName = model?.root_name ?? "Gradle";
  const multiProject = orderedGroupsByProject.size > 1;

  const renderTaskRow = (task: GradleTaskNode, depth: number, keyPrefix: string) => {
    const isPinned = pinnedPaths.includes(task.path);
    const rowKey = `${keyPrefix}:${task.path}`;
    const isSelected = selectedPath === rowKey;
    return (
      <div
        key={rowKey}
        className={`tree-row gradle-task-row ${isSelected ? "selected" : ""}`}
        onClick={() => {
          setSelectedPath(rowKey);
          if (prefs.singleClickRun)
            runTaskWithArgs(task);
        }}
        onDoubleClick={() => {
          if (!prefs.singleClickRun)
            runTaskWithArgs(task);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            runTaskWithArgs(task);
          }
        }}
        role="treeitem"
        aria-selected={isSelected}
        tabIndex={0}
        title={task.description || task.path}
      >
        <TreeGuides depth={depth} />
        <span className="tree-chevron-spacer" aria-hidden="true" />
        <TaskIcon />
        <span className="tree-name gradle-node-task">{task.name}</span>
        {prefs.showDescriptions && task.description && (
          <span className="gradle-task-desc">{task.description}</span>
        )}
        <span className="gradle-row-actions" onClick={(e) => e.stopPropagation()}>
          <Tooltip content="QuickRun" side="top">
            <button
              type="button"
              className="kava-icon-btn xs"
              onClick={() => runTaskWithArgs(task, false)}
              aria-label="QuickRun"
            >
              <Icon name="run.play" size="xs" tone="run" />
            </button>
          </Tooltip>
          <Tooltip content="QuickDebug (--debug-jvm)" side="top">
            <button
              type="button"
              className="kava-icon-btn xs"
              onClick={() => runTaskWithArgs(task, true)}
              aria-label="QuickDebug"
            >
              <Icon name="run.debug" size="xs" tone="debug" />
            </button>
          </Tooltip>
          <Tooltip content={isPinned ? "Unpin" : "Pin"} side="top">
            <button
              type="button"
              className="kava-icon-btn xs"
              onClick={() => togglePin(task.path)}
              aria-label={isPinned ? "Unpin" : "Pin"}
            >
              <Icon name={isPinned ? "action.pin-filled" : "action.pin"} size="xs" tone={isPinned ? "accent" : "muted"} />
            </button>
          </Tooltip>
          {onCreateRunConfig && (
            <Tooltip content="Create Run Configuration" side="top">
              <button
                type="button"
                className="kava-icon-btn xs"
                onClick={() => onCreateRunConfig(task, rootName)}
                aria-label="Create Run Configuration"
              >
                <Icon name="action.add" size="xs" />
              </button>
            </Tooltip>
          )}
        </span>
      </div>
    );
  };

  return (
    <div className="file-tree gradle-panel" ref={treeRef} role="tree" aria-label="Gradle">
      <div className={`gradle-header ${menuOpen ? "menu-open" : ""}`}>
        <span className="gradle-title">Gradle</span>
        <div className="gradle-header-actions">
          <button
            ref={menuBtnRef}
            type="button"
            className={`tree-action-btn ${menuOpen ? "active" : ""}`}
            onClick={(e) => {
              e.stopPropagation();
              setMenuOpen((v) => !v);
            }}
            title="Opciones del panel Gradle"
            aria-label="Opciones del panel Gradle"
            aria-expanded={menuOpen}
          >
            <ViewOptionsIcon />
          </button>
        </div>
      </div>

      {menuOpen &&
        menuPos &&
        createPortal(
          <div
            ref={popoverRef}
            className="tree-options-popover"
            style={{ top: `${menuPos.top}px`, left: `${menuPos.left}px`, width: 230 }}
            role="menu"
          >
            <div className="tree-options-group-title">Visualización</div>
            <label className="tree-option-item">
              <input
                type="checkbox"
                checked={prefs.showCounts}
                onChange={(e) => setPrefs((p) => ({ ...p, showCounts: e.target.checked }))}
              />
              <span className="tree-option-label">Mostrar conteo en carpetas</span>
            </label>
            <label className="tree-option-item">
              <input
                type="checkbox"
                checked={prefs.showUngrouped}
                onChange={(e) => setPrefs((p) => ({ ...p, showUngrouped: e.target.checked }))}
              />
              <span className="tree-option-label">Mostrar tareas sin grupo (other)</span>
            </label>
            <label className="tree-option-item">
              <input
                type="checkbox"
                checked={prefs.showDescriptions}
                onChange={(e) => setPrefs((p) => ({ ...p, showDescriptions: e.target.checked }))}
              />
              <span className="tree-option-label">Mostrar descripciones</span>
            </label>

            <div className="tree-options-sep" />

            <div className="tree-options-group-title">Accesibilidad</div>
            <label className="tree-option-item">
              <input
                type="checkbox"
                checked={prefs.singleClickRun}
                onChange={(e) => setPrefs((p) => ({ ...p, singleClickRun: e.target.checked }))}
              />
              <span className="tree-option-label">Ejecutar tarea con un clic</span>
            </label>
            <label className="tree-option-item">
              <input
                type="checkbox"
                checked={prefs.showFilterBar}
                onChange={(e) => setPrefs((p) => ({ ...p, showFilterBar: e.target.checked }))}
              />
              <span className="tree-option-label">Mostrar buscador de tareas</span>
            </label>
            <label className="tree-option-item">
              <input
                type="checkbox"
                checked={prefs.showCustomRunner}
                onChange={(e) => setPrefs((p) => ({ ...p, showCustomRunner: e.target.checked }))}
              />
              <span className="tree-option-label">Mostrar barra de comando</span>
            </label>
          </div>,
          document.body
        )}

      <div className="gradle-toolbar">
        <button
          type="button"
          className="gradle-tool-btn"
          onClick={() => void loadAll(true)}
          disabled={loading}
          title="Sync Gradle Projects"
        >
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path d="M13.2 8A5.2 5.2 0 1 1 11.7 4.3" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
            <path d="M12.5 2.4V5H9.9" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
        <button
          type="button"
          className="gradle-tool-btn"
          onClick={() => onOpenProjectSettings?.("buildpath")}
          title="Select Project Data To Import"
        >
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path d="M2.2 4.2C2.2 3.5 2.7 3 3.4 3H6.2L7.3 4.2H12.6C13.3 4.2 13.8 4.7 13.8 5.4V11.8C13.8 12.5 13.3 13 12.6 13H3.4C2.7 13 2.2 12.5 2.2 11.8V4.2Z" stroke="currentColor" strokeWidth="1.3" />
          </svg>
        </button>
        <button
          type="button"
          className={`gradle-tool-btn ${downloadSources ? "active" : ""}`}
          onClick={() =>
            onSaveConfig({ gradle: { ...projectConfig.gradle, download_sources: !downloadSources } })
          }
          title={`Download Sources (${downloadSources ? "ON" : "OFF"})`}
        >
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path d="M8 2.5V10.2M5.2 7.6L8 10.4L10.8 7.6M3 13H13" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
        <span className="gradle-toolbar-sep" aria-hidden="true" />
        <button
          type="button"
          className="gradle-tool-btn"
          onClick={() => void handleLinkProject()}
          title="Link Gradle Project"
        >
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path d="M8 3.2V12.8M3.2 8H12.8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
          </svg>
        </button>
        <button
          type="button"
          className="gradle-tool-btn"
          disabled
          title="Unlink Gradle Project (root project cannot be unlinked)"
        >
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path d="M3.2 8H12.8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
          </svg>
        </button>
        <span className="gradle-toolbar-sep" aria-hidden="true" />
        <button
          type="button"
          className="gradle-tool-btn"
          onClick={() => {
            if (!prefs.showCustomRunner)
              setPrefs((p) => ({ ...p, showCustomRunner: true }));
            window.setTimeout(() => customInputRef.current?.focus(), 0);
          }}
          title="Execute Gradle Task"
        >
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <rect x="2.5" y="2.5" width="11" height="11" rx="2" stroke="currentColor" strokeWidth="1.3" />
            <path d="M6.4 5.5L10.6 8L6.4 10.5V5.5Z" fill="currentColor" />
          </svg>
        </button>
        <button
          type="button"
          className={`gradle-tool-btn ${offline ? "active" : ""}`}
          onClick={() => onSaveConfig({ gradle: { ...projectConfig.gradle, offline: !offline } })}
          title={`Toggle Offline Mode (${offline ? "ON" : "OFF"})`}
        >
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <circle cx="8" cy="8" r="5.3" stroke="currentColor" strokeWidth="1.3" />
            <path d="M4.2 4.2L11.8 11.8" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
          </svg>
        </button>
        <button
          type="button"
          className="gradle-tool-btn"
          onClick={() => void onRunBuildTask("dependencies")}
          title="Analyze Dependencies"
        >
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <circle cx="6.8" cy="6.8" r="3.8" stroke="currentColor" strokeWidth="1.3" />
            <path d="M9.7 9.7L13.2 13.2" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
          </svg>
        </button>
        <span className="gradle-toolbar-sep" aria-hidden="true" />
        <button
          type="button"
          className="gradle-tool-btn"
          onClick={() => expandCollapseAll(true)}
          title="Expand All"
        >
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path d="M3 5.5V3H5.5M10.5 3H13V5.5M13 10.5V13H10.5M5.5 13H3V10.5" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
        <button
          type="button"
          className="gradle-tool-btn"
          onClick={() => expandCollapseAll(false)}
          title="Collapse All"
        >
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path d="M5.5 3V5.5H3M10.5 3V5.5H13M13 10.5H10.5V13M3 10.5H5.5V13" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
        <span className="gradle-toolbar-sep" aria-hidden="true" />
        <button
          type="button"
          className="gradle-tool-btn"
          onClick={() => onOpenProjectSettings?.("gradle")}
          title="Config"
        >
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <circle cx="8" cy="8" r="2.2" stroke="currentColor" strokeWidth="1.3" />
            <path d="M8 2.2V3.6M8 12.4V13.8M2.2 8H3.6M12.4 8H13.8M3.9 3.9L4.9 4.9M11.1 11.1L12.1 12.1M12.1 3.9L11.1 4.9M4.9 11.1L3.9 12.1" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
          </svg>
        </button>
      </div>

      {prefs.showFilterBar && (
        <div className="gradle-filter-wrap">
          <input
            type="text"
            className="panel-select gradle-filter-input"
            placeholder="Filter tasks…"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          />
        </div>
      )}

      {model?.source === "static_fallback" && (
        <div className="gradle-fallback-banner">
          <span title={model.warning ?? undefined}>Static fallback</span>
          <button type="button" className="kava-btn sm" onClick={() => void loadAll(true)}>
            Sync
          </button>
        </div>
      )}

      <div className="tree-scroll gradle-tree">
        {pinnedTasks.length > 0 && (
          <div className="tree-node-wrap">
            <div className="tree-row" onClick={() => toggleNode("pinned")} role="treeitem" aria-expanded={!!expandedNodes.pinned}>
              <button
                type="button"
                className="tree-chevron-btn"
                onClick={(e) => {
                  e.stopPropagation();
                  toggleNode("pinned");
                }}
                tabIndex={-1}
                aria-label="Toggle Pinned"
              >
                <ChevronIcon expanded={!!expandedNodes.pinned} />
              </button>
              <FolderIcon open={!!expandedNodes.pinned} variant="pinned" />
              <span className="tree-name gradle-node-section">
                Pinned{countSuffix(pinnedTasks.length)}
              </span>
              {loading && <LoadingSpinner />}
            </div>
            <div className={`tree-children-wrap ${expandedNodes.pinned ? "expanded" : ""}`}>
              <div className="tree-children-inner" role="group">
                {pinnedTasks.map((task) => renderTaskRow(task, 1, "pin"))}
              </div>
            </div>
          </div>
        )}

        <div className="tree-node-wrap">
          <div className="tree-row" onClick={() => toggleNode("root")} role="treeitem" aria-expanded={!!expandedNodes.root}>
            <button
              type="button"
              className="tree-chevron-btn"
              onClick={(e) => {
                e.stopPropagation();
                toggleNode("root");
              }}
              tabIndex={-1}
              aria-label={`Toggle ${rootName}`}
            >
              <ChevronIcon expanded={!!expandedNodes.root} />
            </button>
            <FolderIcon open={!!expandedNodes.root} variant="root" />
            <span className="tree-name gradle-node-root">{rootName}</span>
            {loading && <LoadingSpinner />}
          </div>

          <div className={`tree-children-wrap ${expandedNodes.root ? "expanded" : ""}`}>
            <div className="tree-children-inner" role="group">
              {/* 1. Tasks (ordered by priority) */}
              <div className="tree-node-wrap">
                <div className="tree-row" onClick={() => toggleNode("sec:tasks")} role="treeitem" aria-expanded={!!expandedNodes["sec:tasks"]}>
                  <TreeGuides depth={1} />
                  <button
                    type="button"
                    className="tree-chevron-btn"
                    onClick={(e) => {
                      e.stopPropagation();
                      toggleNode("sec:tasks");
                    }}
                    tabIndex={-1}
                    aria-label="Toggle Tasks"
                  >
                    <ChevronIcon expanded={!!expandedNodes["sec:tasks"]} />
                  </button>
                  <FolderIcon open={!!expandedNodes["sec:tasks"]} variant="tasks" />
                  <span className="tree-name gradle-node-section">
                    Tasks{countSuffix(filteredTasks.length)}
                  </span>
                  {loading && <LoadingSpinner />}
                </div>
                <div className={`tree-children-wrap ${expandedNodes["sec:tasks"] ? "expanded" : ""}`}>
                  <div className="tree-children-inner" role="group">
                    {Array.from(orderedGroupsByProject.entries()).map(([projPath, groups]) => {
                      if (!multiProject)
                        return groups.map(([groupName, groupTasks]) => {
                          const grpKey = `grp:${projPath}:${groupName}`;
                          const grpExpanded = filter.trim().length > 0 || (expandedNodes[grpKey] ?? false);
                          return (
                            <div key={grpKey} className="tree-node-wrap">
                              <div className="tree-row" onClick={() => toggleNode(grpKey)} role="treeitem" aria-expanded={grpExpanded}>
                                <TreeGuides depth={2} />
                                <button
                                  type="button"
                                  className="tree-chevron-btn"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    toggleNode(grpKey);
                                  }}
                                  tabIndex={-1}
                                  aria-label={`Toggle ${groupName}`}
                                >
                                  <ChevronIcon expanded={grpExpanded} />
                                </button>
                                <FolderIcon open={grpExpanded} variant="group" />
                                <span className="tree-name gradle-node-group">
                                  {groupName}{countSuffix(groupTasks.length)}
                                </span>
                              </div>
                              <div className={`tree-children-wrap ${grpExpanded ? "expanded" : ""}`}>
                                <div className="tree-children-inner" role="group">
                                  {groupTasks.map((task) => renderTaskRow(task, 3, "task"))}
                                </div>
                              </div>
                            </div>
                          );
                        });

                      const projKey = `proj:${projPath}`;
                      const projExpanded = filter.trim().length > 0 || (expandedNodes[projKey] ?? projPath === ":");
                      const projLabel = projPath === ":" ? rootName : projPath;
                      return (
                        <div key={projKey} className="tree-node-wrap">
                          <div className="tree-row" onClick={() => toggleNode(projKey)} role="treeitem" aria-expanded={projExpanded}>
                            <TreeGuides depth={2} />
                            <button
                              type="button"
                              className="tree-chevron-btn"
                              onClick={(e) => {
                                e.stopPropagation();
                                toggleNode(projKey);
                              }}
                              tabIndex={-1}
                              aria-label={`Toggle ${projLabel}`}
                            >
                              <ChevronIcon expanded={projExpanded} />
                            </button>
                            <FolderIcon open={projExpanded} variant="root" />
                            <span className="tree-name gradle-node-root">{projLabel}</span>
                          </div>
                          <div className={`tree-children-wrap ${projExpanded ? "expanded" : ""}`}>
                            <div className="tree-children-inner" role="group">
                              {groups.map(([groupName, groupTasks]) => {
                                const grpKey = `grp:${projPath}:${groupName}`;
                                const grpExpanded = filter.trim().length > 0 || (expandedNodes[grpKey] ?? false);
                                return (
                                  <div key={grpKey} className="tree-node-wrap">
                                    <div className="tree-row" onClick={() => toggleNode(grpKey)} role="treeitem" aria-expanded={grpExpanded}>
                                      <TreeGuides depth={3} />
                                      <button
                                        type="button"
                                        className="tree-chevron-btn"
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          toggleNode(grpKey);
                                        }}
                                        tabIndex={-1}
                                        aria-label={`Toggle ${groupName}`}
                                      >
                                        <ChevronIcon expanded={grpExpanded} />
                                      </button>
                                      <FolderIcon open={grpExpanded} variant="group" />
                                      <span className="tree-name gradle-node-group">
                                        {groupName}{countSuffix(groupTasks.length)}
                                      </span>
                                    </div>
                                    <div className={`tree-children-wrap ${grpExpanded ? "expanded" : ""}`}>
                                      <div className="tree-children-inner" role="group">
                                        {groupTasks.map((task) => renderTaskRow(task, 4, "task"))}
                                      </div>
                                    </div>
                                  </div>
                                );
                              })}
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              </div>

              {/* 2. Dependencies */}
              <div className="tree-node-wrap">
                <div className="tree-row" onClick={() => toggleNode("sec:deps")} role="treeitem" aria-expanded={!!expandedNodes["sec:deps"]}>
                  <TreeGuides depth={1} />
                  <button
                    type="button"
                    className="tree-chevron-btn"
                    onClick={(e) => {
                      e.stopPropagation();
                      toggleNode("sec:deps");
                    }}
                    tabIndex={-1}
                    aria-label="Toggle Dependencies"
                  >
                    <ChevronIcon expanded={!!expandedNodes["sec:deps"]} />
                  </button>
                  <FolderIcon open={!!expandedNodes["sec:deps"]} variant="deps" />
                  <span className="tree-name gradle-node-section">
                    Dependencies
                    {countSuffix(
                      model?.dependencies && model.dependencies.length > 0
                        ? model.dependencies.reduce((acc, c) => acc + c.dependencies.length, 0)
                        : jars.length
                    )}
                  </span>
                  {loading && <LoadingSpinner />}
                </div>
                <div className={`tree-children-wrap ${expandedNodes["sec:deps"] ? "expanded" : ""}`}>
                  <div className="tree-children-inner" role="group">
                    {model?.dependencies && model.dependencies.length > 0 ? (
                      model.dependencies.map((cfg) => {
                        const cfgKey = `depcfg:${cfg.name}`;
                        const cfgExpanded = expandedNodes[cfgKey] ?? false;
                        return (
                          <div key={cfgKey} className="tree-node-wrap">
                            <div className="tree-row" onClick={() => toggleNode(cfgKey)} role="treeitem" aria-expanded={cfgExpanded}>
                              <TreeGuides depth={2} />
                              <button
                                type="button"
                                className="tree-chevron-btn"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  toggleNode(cfgKey);
                                }}
                                tabIndex={-1}
                                aria-label={`Toggle ${cfg.name}`}
                              >
                                <ChevronIcon expanded={cfgExpanded} />
                              </button>
                              <FolderIcon open={cfgExpanded} variant="depcfg" />
                              <span className="tree-name gradle-node-depcfg">
                                {cfg.name}{countSuffix(cfg.dependencies.length)}
                              </span>
                            </div>
                            <div className={`tree-children-wrap ${cfgExpanded ? "expanded" : ""}`}>
                              <div className="tree-children-inner" role="group">
                                {cfg.dependencies.map((dep, idx) => {
                                  const fullLabel = dep.group
                                    ? `${dep.group}:${dep.name}${dep.version ? `:${dep.version}` : ""}`
                                    : dep.name;
                                  return (
                                    <div key={`${cfg.name}-${dep.path || fullLabel}-${idx}`} className="tree-row" title={dep.path || fullLabel}>
                                      <TreeGuides depth={3} />
                                      <span className="tree-chevron-spacer" aria-hidden="true" />
                                      <DepIcon />
                                      <span className="tree-name gradle-node-dep">
                                        {dep.group ? (
                                          <>
                                            <span className="gradle-dep-group">{dep.group}:</span>
                                            <span className="gradle-dep-name">{dep.name}</span>
                                            {dep.version && (
                                              <span className="gradle-dep-version">:{dep.version}</span>
                                            )}
                                          </>
                                        ) : (
                                          <span className="gradle-dep-name">{dep.name}</span>
                                        )}
                                      </span>
                                    </div>
                                  );
                                })}
                              </div>
                            </div>
                          </div>
                        );
                      })
                    ) : jars.length === 0 ? (
                      <div className="tree-row" title="Configure Build Path">
                        <TreeGuides depth={2} />
                        <span className="tree-chevron-spacer" aria-hidden="true" />
                        <span className="tree-name empty-hint">No dependencies resolved</span>
                      </div>
                    ) : (
                      jars.map((jar) => {
                        const shortName = jar.split(/[\\/]/).pop() ?? jar;
                        return (
                          <div
                            key={jar}
                            className="tree-row"
                            title={jar}
                            onDoubleClick={() => onOpenProjectSettings?.("buildpath")}
                          >
                            <TreeGuides depth={2} />
                            <span className="tree-chevron-spacer" aria-hidden="true" />
                            <DepIcon />
                            <span className="tree-name gradle-node-dep gradle-dep-name">{shortName}</span>
                          </div>
                        );
                      })
                    )}
                  </div>
                </div>
              </div>

              {/* 3. Run Configurations (task name only) */}
              <div className="tree-node-wrap">
                <div className="tree-row" onClick={() => toggleNode("sec:configs")} role="treeitem" aria-expanded={!!expandedNodes["sec:configs"]}>
                  <TreeGuides depth={1} />
                  <button
                    type="button"
                    className="tree-chevron-btn"
                    onClick={(e) => {
                      e.stopPropagation();
                      toggleNode("sec:configs");
                    }}
                    tabIndex={-1}
                    aria-label="Toggle Run Configurations"
                  >
                    <ChevronIcon expanded={!!expandedNodes["sec:configs"]} />
                  </button>
                  <FolderIcon open={!!expandedNodes["sec:configs"]} variant="runs" />
                  <span className="tree-name gradle-node-section">
                    Run Configurations{countSuffix(gradleRunConfigs.length)}
                  </span>
                  {loading && <LoadingSpinner />}
                </div>
                <div className={`tree-children-wrap ${expandedNodes["sec:configs"] ? "expanded" : ""}`}>
                  <div className="tree-children-inner" role="group">
                    {gradleRunConfigs.map((cfg) => {
                      const taskLabel =
                        cfg.kind.type === "GradleTask" && cfg.kind.tasks.length > 0
                          ? cfg.kind.tasks.map((t) => t.split(":").pop() || t).join(" ")
                          : cfg.name;
                      return (
                        <div
                          key={cfg.id}
                          className="tree-row gradle-task-row"
                          onClick={() => {
                            if (prefs.singleClickRun)
                              onRunConfig(cfg.id);
                          }}
                          onDoubleClick={() => {
                            if (!prefs.singleClickRun)
                              onRunConfig(cfg.id);
                          }}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" || e.key === " ") {
                              e.preventDefault();
                              onRunConfig(cfg.id);
                            }
                          }}
                          role="treeitem"
                          tabIndex={0}
                          title={cfg.name}
                        >
                          <TreeGuides depth={2} />
                          <span className="tree-chevron-spacer" aria-hidden="true" />
                          <RunConfigIcon />
                          <span className="tree-name gradle-node-run">{taskLabel}</span>
                          <span className="gradle-row-actions" onClick={(e) => e.stopPropagation()}>
                            <Tooltip content="Run Configuration" side="top">
                              <button
                                type="button"
                                className="kava-icon-btn xs"
                                onClick={() => onRunConfig(cfg.id)}
                                aria-label="Run Configuration"
                              >
                                <Icon name="run.play" size="xs" tone="run" />
                              </button>
                            </Tooltip>
                            <Tooltip content="Debug Configuration" side="top">
                              <button
                                type="button"
                                className="kava-icon-btn xs"
                                onClick={() => onDebugConfig(cfg.id)}
                                aria-label="Debug Configuration"
                              >
                                <Icon name="run.debug" size="xs" tone="debug" />
                              </button>
                            </Tooltip>
                          </span>
                        </div>
                      );
                    })}
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>

        {!loading && filteredTasks.length === 0 && (
          <div className="empty-hint" style={{ padding: "8px 10px" }}>
            No Gradle tasks match filter.
          </div>
        )}
      </div>

      {prefs.showCustomRunner && (
        <form
          className="gradle-custom-form"
          onSubmit={(e) => {
            e.preventDefault();
            const trimmed = customTask.trim();
            if (trimmed) {
              void onRunBuildTask(trimmed);
              setCustomTask("");
            }
          }}
        >
          <input
            ref={customInputRef}
            type="text"
            className="panel-select"
            style={{ flex: 1, minWidth: 0 }}
            placeholder="Task / args (e.g. runClient --info)"
            value={customTask}
            onChange={(e) => setCustomTask(e.target.value)}
          />
          <Tooltip content="Ejecutar tarea Gradle" side="top">
            <button
              type="submit"
              className="kava-icon-btn sm"
              disabled={!customTask.trim()}
              aria-label="Ejecutar tarea"
            >
              <Icon name="run.play" size="sm" tone="run" />
            </button>
          </Tooltip>
        </form>
      )}
    </div>
  );
}
