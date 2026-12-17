import { Icon } from "../icons/Icon";
import { resolveFileIcon } from "../icons/fileIcons";
import { Tooltip } from "./Tooltip";
import {
  KeyboardEvent,
  MouseEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import {
  AstSymbol,
  closeFile,
  DirEntry,
  FileGitState,
  getJavaOutline,
  gitStatus,
  JarEntryInfo,
  JdkInstallation,
  listDirectory,
  listJarEntries,
  listJdks,
  listProjectJars,
  LspDiagnostic,
  openFile,
} from "../api/tauri";

export interface TreeSelectOrigin {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface FileTreeProps {
  projectName: string;
  projectRoot: string;
  entries: DirEntry[];
  activePath: string | null;
  diagnostics?: LspDiagnostic[];
  projectJdkPath?: string | null;
  depsRefreshToken?: number;
  tabBarOrientation?: "horizontal" | "vertical";
  onChangeTabBarOrientation?: (mode: "horizontal" | "vertical") => void;
  onSelectFile: (path: string, line?: number | null, origin?: TreeSelectOrigin | null) => void;
  onSelectJarClass?: (jarPath: string, internalPath: string, origin?: TreeSelectOrigin | null) => void;
  onOpenBuildPath?: () => void;
  onRefreshRoot?: () => Promise<void> | void;
}

type SortMode = "folders-first" | "alphabetical" | "extension";

interface TreeViewPrefs {
  compactEmptyPackages: boolean;
  showHiddenAndBuild: boolean;
  showJavaMembers: boolean;
  sortMode: SortMode;
  autoRevealActive: boolean;
  openOnSingleClick: boolean;
  showGitStatus: boolean;
}

interface ResolvedNode {
  displayName: string;
  target: DirEntry;
  chainPaths: string[];
  isPackage: boolean;
}

type ProjectFlavor = "java" | "neoforge";

interface TreeNodeProps {
  entry: DirEntry;
  depth: number;
  projectFlavor: ProjectFlavor;
  normalizedActivePath: string | null;
  focusedPath: string | null;
  diagCounts: { errors: number; warnings: number };
  expandedPaths: Set<string>;
  childrenCache: Record<string, DirEntry[]>;
  outlineCache: Record<string, AstSymbol[]>;
  gitMap: Record<string, FileGitState>;
  prefs: TreeViewPrefs;
  onToggleNode: (target: DirEntry, chainPaths: string[], currentlyExpanded: boolean) => void;
  onFocusPath: (pathKey: string) => void;
  onSelectFile: (path: string, line?: number | null, origin?: TreeSelectOrigin | null) => void;
}

const TREE_PREFS_KEY = "kava.treePrefs";
const BUILD_DIRS = new Set(["target", "build", "out", "node_modules"]);
const NON_COMPACT_DIRS = new Set(["src", "main", "test", "java", "resources", "templates"]);
const DEFAULT_TREE_PREFS: TreeViewPrefs = {
  compactEmptyPackages: true,
  showHiddenAndBuild: true,
  showJavaMembers: false,
  sortMode: "folders-first",
  autoRevealActive: false,
  openOnSingleClick: true,
  showGitStatus: true,
};

function normalizePath(path: string): string {
  return path.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

function expandedStorageKey(root: string): string {
  return `kava.treeExpanded::${normalizePath(root)}`;
}

function rootExpandedStorageKey(root: string): string {
  return `kava.treeRootExpanded::${normalizePath(root)}`;
}

function extDepsStorageKey(root: string): string {
  return `kava.treeExtDepsExpanded::${normalizePath(root)}`;
}

function loadExtDepsExpanded(root: string): boolean {
  try {
    return localStorage.getItem(extDepsStorageKey(root)) === "1";
  } catch {
    return false;
  }
}

function jarExpandedKey(jarPath: string): string {
  return `ext::jar::${normalizePath(jarPath)}`;
}

function baseName(filePath: string): string {
  const parts = filePath.replace(/\\/g, "/").split("/");
  return parts[parts.length - 1] || filePath;
}

function loadTreePrefs(): TreeViewPrefs {
  try {
    const raw = localStorage.getItem(TREE_PREFS_KEY);
    if (!raw)
      return DEFAULT_TREE_PREFS;
    const p = JSON.parse(raw) as Partial<TreeViewPrefs>;
    const sortMode: SortMode =
      p.sortMode === "alphabetical" || p.sortMode === "extension" || p.sortMode === "folders-first"
        ? p.sortMode
        : DEFAULT_TREE_PREFS.sortMode;
    return {
      compactEmptyPackages:
        typeof p.compactEmptyPackages === "boolean"
          ? p.compactEmptyPackages
          : DEFAULT_TREE_PREFS.compactEmptyPackages,
      showHiddenAndBuild:
        typeof p.showHiddenAndBuild === "boolean"
          ? p.showHiddenAndBuild
          : DEFAULT_TREE_PREFS.showHiddenAndBuild,
      showJavaMembers:
        typeof p.showJavaMembers === "boolean"
          ? p.showJavaMembers
          : DEFAULT_TREE_PREFS.showJavaMembers,
      sortMode,
      autoRevealActive:
        typeof p.autoRevealActive === "boolean"
          ? p.autoRevealActive
          : DEFAULT_TREE_PREFS.autoRevealActive,
      openOnSingleClick:
        typeof p.openOnSingleClick === "boolean"
          ? p.openOnSingleClick
          : DEFAULT_TREE_PREFS.openOnSingleClick,
      showGitStatus:
        typeof p.showGitStatus === "boolean"
          ? p.showGitStatus
          : DEFAULT_TREE_PREFS.showGitStatus,
    };
  } catch {
    return DEFAULT_TREE_PREFS;
  }
}

function loadExpandedPaths(root: string): Set<string> {
  try {
    const raw = localStorage.getItem(expandedStorageKey(root));
    if (!raw)
      return new Set();
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr))
      return new Set();
    return new Set(arr.filter((v): v is string => typeof v === "string"));
  } catch {
    return new Set();
  }
}

function loadRootExpanded(root: string): boolean {
  try {
    const raw = localStorage.getItem(rootExpandedStorageKey(root));
    return raw === null ? true : raw === "1";
  } catch {
    return true;
  }
}

function getExtension(name: string): string {
  const idx = name.lastIndexOf(".");
  return idx > 0 ? name.slice(idx + 1).toLowerCase() : "";
}

function filterEntries(items: DirEntry[], showHiddenAndBuild: boolean): DirEntry[] {
  if (showHiddenAndBuild)
    return items;
  return items.filter((item) => {
    const lower = item.name.toLowerCase();
    if (item.name.startsWith("."))
      return false;
    if (item.is_dir && BUILD_DIRS.has(lower))
      return false;
    if (!item.is_dir && lower.endsWith(".class"))
      return false;
    return true;
  });
}

function sortEntries(items: DirEntry[], mode: SortMode): DirEntry[] {
  return [...items].sort((a, b) => {
    if (mode !== "alphabetical" && a.is_dir !== b.is_dir)
      return a.is_dir ? -1 : 1;
    if (mode === "extension" && !a.is_dir && !b.is_dir) {
      const extCmp = getExtension(a.name).localeCompare(getExtension(b.name));
      if (extCmp !== 0)
        return extCmp;
    }
    return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
  });
}

function isUnderJavaSourceRoot(dirPath: string, entryName: string): boolean {
  const norm = normalizePath(dirPath);
  const lower = entryName.toLowerCase();
  if (NON_COMPACT_DIRS.has(lower))
    return false;
  return /\/src\/(?:main|test)\/java\/.+/.test(norm) || /\/java\/.+/.test(norm);
}

function resolveCompactNode(
  entry: DirEntry,
  childrenCache: Record<string, DirEntry[]>,
  compact: boolean,
  showHiddenAndBuild: boolean
): ResolvedNode {
  const entryLower = entry.name.toLowerCase();
  const isPackage = entry.is_dir && isUnderJavaSourceRoot(entry.path, entry.name);
  const chain: DirEntry[] = [entry];
  if (!compact || !entry.is_dir || NON_COMPACT_DIRS.has(entryLower))
    return {
      displayName: entry.name,
      target: entry,
      chainPaths: [normalizePath(entry.path)],
      isPackage,
    };

  let current = entry;
  const seen = new Set<string>([normalizePath(entry.path)]);
  while (true) {
    const key = normalizePath(current.path);
    const rawChildren = childrenCache[key];
    if (!rawChildren)
      break;
    const visible = filterEntries(rawChildren, showHiddenAndBuild);
    if (visible.length !== 1 || !visible[0].is_dir)
      break;
    const next = visible[0];
    if (NON_COMPACT_DIRS.has(next.name.toLowerCase()))
      break;
    const nextKey = normalizePath(next.path);
    if (seen.has(nextKey))
      break;
    seen.add(nextKey);
    chain.push(next);
    current = next;
  }

  return {
    displayName: chain.map((item) => item.name).join(isPackage ? "." : "/"),
    target: current,
    chainPaths: chain.map((item) => normalizePath(item.path)),
    isPackage,
  };
}

function gitBadgeLabel(state: FileGitState): string {
  switch (state) {
    case "Modified":
      return "M";
    case "Added":
      return "A";
    case "Deleted":
      return "D";
    case "Renamed":
      return "R";
    case "Untracked":
      return "U";
  }
}

function symbolKindTag(kind: string): { label: string; cls: string } {
  const k = kind.toLowerCase();
  if (k.includes("class") || k.includes("interface") || k.includes("enum") || k.includes("record"))
    return { label: "C", cls: "is-class" };
  if (k.includes("method") || k.includes("constructor"))
    return { label: "M", cls: "is-method" };
  return { label: "F", cls: "is-field" };
}

function ChevronIcon({ expanded }: { expanded: boolean }) {
  return (
    <svg
      className={`tree-chevron ${expanded ? "expanded" : ""}`}
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
    >
      <path
        d="M6 4L10 8L6 12"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function FolderIcon({
  open,
  name = "",
  path = "",
  isPackage = false,
  projectFlavor = "java",
}: {
  open?: boolean;
  name?: string;
  path?: string;
  isPackage?: boolean;
  projectFlavor?: ProjectFlavor;
}) {
  if (isPackage)
    return <Icon name="sym.package" size="xs" tone="warn" />;

  const lower = name.toLowerCase();
  const norm = normalizePath(path);

  if (lower === ".git" || lower === ".github")
    return <Icon name="git.github" size="xs" tone="java" />;
  if (lower === ".gradle" || lower === "gradle")
    return <Icon name="build.gradle-tool" size="xs" tone="mcp-on" />;
  if (lower === ".mvn")
    return <Icon name="build.maven-tool" size="xs" tone="java" />;
  if (
    lower === ".kava" ||
    lower === ".vscode" ||
    lower === ".idea" ||
    lower === ".eclipse" ||
    lower === ".settings" ||
    lower === "config" ||
    lower === "meta-inf"
  )
    return <Icon name="folder.config" size="xs" tone="muted" />;
  if (lower === "docs")
    return <Icon name="folder.docs" size="xs" tone="info" />;
  if (lower === "build" || lower === "target" || lower === "out" || lower === "dist" || lower === "bin")
    return <Icon name="folder.build-out" size="xs" tone="muted" />;
  if (lower === "libs" || lower === "lib" || lower === "dependencies")
    return <Icon name="folder.libs" size="xs" tone="folder-res" />;
  if (lower === "src")
    return <Icon name="folder.src-root" size="xs" tone="folder-src" />;
  if (lower === "test")
    return <Icon name="folder.test-root" size="xs" tone="folder-test" />;
  if (lower === "resources" || lower === "assets" || lower === "data" || lower === "templates")
    return <Icon name="folder.resources" size="xs" tone="folder-res" />;
  if (lower === "main" && norm.endsWith("/src/main"))
    return (
      <Icon
        name={projectFlavor === "neoforge" ? "folder.neoforge" : "file.java"}
        size="xs"
        tone="java"
      />
    );
  if (lower === "java" && (norm.endsWith("/src/main/java") || norm.endsWith("/src/test/java")))
    return <Icon name="sym.package" size="xs" tone="folder-src" />;

  return <Icon name={open ? "folder.open" : "folder.default"} size="xs" tone="folder" />;
}

function FileIcon({ name }: { name: string }) {
  const { name: iconName, tone } = resolveFileIcon(name);
  return <Icon name={iconName} size="xs" tone={tone} className="tree-type-icon" />;
}

function CollapseAllIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M4.5 5.5L8 9L11.5 5.5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M4.5 11.5L8 8L11.5 11.5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function RefreshIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M13 8A5 5 0 1 1 11.5 4.4M13 2.5V5.2H10.3"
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

function LibraryIcon() {
  return (
    <svg className="tree-type-icon is-lib" width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M3 3V13M6.5 3V13M10 3.5L13 12.8" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
  );
}

function JarIcon() {
  return (
    <svg className="tree-type-icon is-config" width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M8 2.5L13 5.2V10.8L8 13.5L3 10.8V5.2L8 2.5Z" stroke="currentColor" strokeWidth="1.25" strokeLinejoin="round" />
      <path d="M3 5.2L8 8L13 5.2M8 8V13.5" stroke="currentColor" strokeWidth="1.1" />
    </svg>
  );
}

function JdkIcon() {
  return (
    <svg className="tree-type-icon is-java" width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <rect x="3" y="3" width="10" height="10" rx="2" stroke="currentColor" strokeWidth="1.25" />
      <path d="M6 6.5H10M6 9.5H8.8" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
    </svg>
  );
}

function rectOrigin(el: HTMLElement): TreeSelectOrigin {
  const r = el.getBoundingClientRect();
  return { x: r.left, y: r.top, width: r.width, height: r.height };
}

function SymbolNode({
  symbol,
  filePath,
  depth,
  onSelectFile,
}: {
  symbol: AstSymbol;
  filePath: string;
  depth: number;
  onSelectFile: (path: string, line?: number | null, origin?: TreeSelectOrigin | null) => void;
}) {
  const { label, cls } = symbolKindTag(symbol.kind);
  return (
    <div>
      <div
        className="tree-row tree-symbol-row"
        onClick={(e) => onSelectFile(filePath, symbol.start_line + 1, rectOrigin(e.currentTarget))}
        role="treeitem"
        tabIndex={0}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            onSelectFile(filePath, symbol.start_line + 1, rectOrigin(e.currentTarget));
          }
        }}
        title={symbol.signature || symbol.name}
      >
        {Array.from({ length: depth + 1 }, (_, i) => (
          <span key={i} className="tree-guide" aria-hidden="true" />
        ))}
        <span className="tree-chevron-spacer" aria-hidden="true" />
        <span className={`tree-symbol-badge ${cls}`}>{label}</span>
        <span className="tree-name">{symbol.name}</span>
      </div>
      {symbol.children.map((child, idx) => (
        <SymbolNode
          key={`${child.name}-${child.start_line}-${idx}`}
          symbol={child}
          filePath={filePath}
          depth={depth + 1}
          onSelectFile={onSelectFile}
        />
      ))}
    </div>
  );
}

function TreeNode({
  entry,
  depth,
  projectFlavor,
  normalizedActivePath,
  focusedPath,
  diagCounts,
  expandedPaths,
  childrenCache,
  outlineCache,
  gitMap,
  prefs,
  onToggleNode,
  onFocusPath,
  onSelectFile,
}: TreeNodeProps) {
  const { displayName, target, chainPaths, isPackage } = resolveCompactNode(
    entry,
    childrenCache,
    prefs.compactEmptyPackages,
    prefs.showHiddenAndBuild
  );
  const targetKey = normalizePath(target.path);
  const isJavaExpandable =
    prefs.showJavaMembers && !target.is_dir && target.name.toLowerCase().endsWith(".java");
  const canExpand = target.is_dir || isJavaExpandable;
  const expanded = canExpand && expandedPaths.has(targetKey);

  const visibleChildren = useMemo(() => {
    if (!target.is_dir || !childrenCache[targetKey])
      return undefined;
    return sortEntries(filterEntries(childrenCache[targetKey], prefs.showHiddenAndBuild), prefs.sortMode);
  }, [target.is_dir, childrenCache, targetKey, prefs.showHiddenAndBuild, prefs.sortMode]);

  const javaSymbols = isJavaExpandable ? outlineCache[targetKey] : undefined;

  const handleRowClick = (e: MouseEvent<HTMLDivElement>) => {
    onFocusPath(targetKey);
    if (target.is_dir) {
      onToggleNode(target, chainPaths, expanded);
      return;
    }
    if (prefs.openOnSingleClick)
      onSelectFile(target.path, null, rectOrigin(e.currentTarget));
  };

  const handleRowDoubleClick = (e: MouseEvent<HTMLDivElement>) => {
    if (!target.is_dir && !prefs.openOnSingleClick)
      onSelectFile(target.path, null, rectOrigin(e.currentTarget));
  };

  const handleChevronClick = (e: MouseEvent) => {
    e.stopPropagation();
    if (canExpand)
      onToggleNode(target, chainPaths, expanded);
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      if (target.is_dir)
        onToggleNode(target, chainPaths, expanded);
      else
        onSelectFile(target.path, null, rectOrigin(e.currentTarget));
      return;
    }
    if (!canExpand)
      return;
    if (e.key === "ArrowRight" && !expanded) {
      e.preventDefault();
      onToggleNode(target, chainPaths, false);
    } else if (e.key === "ArrowLeft" && expanded) {
      e.preventDefault();
      onToggleNode(target, chainPaths, true);
    }
  };

  const isSelected = !target.is_dir && normalizedActivePath !== null && targetKey === normalizedActivePath;
  const isFocused = !isSelected && focusedPath === targetKey;
  const isHidden = entry.name.startsWith(".");
  const gitState = !target.is_dir && prefs.showGitStatus ? gitMap[targetKey] : undefined;
  const gitClass = gitState ? `git-${gitState.toLowerCase()}` : "";
  const badgeCount = isSelected
    ? diagCounts.errors > 0
      ? diagCounts.errors
      : diagCounts.warnings
    : 0;
  const badgeKind = diagCounts.errors > 0 ? "error" : "warning";

  return (
    <div>
      <div
        className={`tree-row ${isSelected ? "selected" : ""} ${isFocused ? "focused" : ""} ${
          isHidden ? "is-hidden" : ""
        }`}
        onClick={handleRowClick}
        onDoubleClick={handleRowDoubleClick}
        onKeyDown={handleKeyDown}
        role="treeitem"
        aria-expanded={canExpand ? expanded : undefined}
        aria-selected={isSelected}
        tabIndex={0}
        title={target.path}
      >
        {Array.from({ length: depth + 1 }, (_, i) => (
          <span key={i} className="tree-guide" aria-hidden="true" />
        ))}
        {canExpand ? (
          <button
            type="button"
            className="tree-chevron-btn"
            onClick={handleChevronClick}
            tabIndex={-1}
            aria-label={expanded ? `Collapse ${displayName}` : `Expand ${displayName}`}
          >
            <ChevronIcon expanded={expanded} />
          </button>
        ) : (
          <span className="tree-chevron-spacer" aria-hidden="true" />
        )}
        {target.is_dir ? (
          <FolderIcon
            open={expanded}
            name={target.name}
            path={target.path}
            isPackage={isPackage}
            projectFlavor={projectFlavor}
          />
        ) : (
          <FileIcon name={target.name} />
        )}
        <span className={`tree-name ${gitClass}`}>{displayName}</span>
        {gitState && (
          <span className={`tree-git-badge ${gitClass}`} title={`Git: ${gitState}`}>
            {gitBadgeLabel(gitState)}
          </span>
        )}
        {badgeCount > 0 && (
          <span className={`tree-diag-badge ${badgeKind}`} title={`${badgeCount} ${badgeKind}`}>
            {badgeCount}
          </span>
        )}
      </div>
      {target.is_dir && visibleChildren && (
        <div className={`tree-children-wrap ${expanded ? "expanded" : ""}`} aria-hidden={!expanded}>
          <div className="tree-children-inner" role="group">
            {visibleChildren.map((child) => (
              <TreeNode
                key={child.path}
                entry={child}
                depth={depth + 1}
                projectFlavor={projectFlavor}
                normalizedActivePath={normalizedActivePath}
                focusedPath={focusedPath}
                diagCounts={diagCounts}
                expandedPaths={expandedPaths}
                childrenCache={childrenCache}
                outlineCache={outlineCache}
                gitMap={gitMap}
                prefs={prefs}
                onToggleNode={onToggleNode}
                onFocusPath={onFocusPath}
                onSelectFile={onSelectFile}
              />
            ))}
          </div>
        </div>
      )}
      {isJavaExpandable && javaSymbols && (
        <div className={`tree-children-wrap ${expanded ? "expanded" : ""}`} aria-hidden={!expanded}>
          <div className="tree-children-inner" role="group">
            {javaSymbols.map((sym, idx) => (
              <SymbolNode
                key={`${sym.name}-${sym.start_line}-${idx}`}
                symbol={sym}
                filePath={target.path}
                depth={depth + 1}
                onSelectFile={onSelectFile}
              />
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

export function FileTree({
  projectName,
  projectRoot,
  entries,
  activePath,
  diagnostics = [],
  projectJdkPath = null,
  depsRefreshToken = 0,
  tabBarOrientation = "horizontal",
  onChangeTabBarOrientation,
  onSelectFile,
  onSelectJarClass,
  onOpenBuildPath,
  onRefreshRoot,
}: FileTreeProps) {
  const [rootExpanded, setRootExpanded] = useState(() => loadRootExpanded(projectRoot));
  const [extDepsExpanded, setExtDepsExpanded] = useState(() => loadExtDepsExpanded(projectRoot));
  const [expandedPaths, setExpandedPaths] = useState<Set<string>>(() => loadExpandedPaths(projectRoot));
  const [childrenCache, setChildrenCache] = useState<Record<string, DirEntry[]>>({});
  const [outlineCache, setOutlineCache] = useState<Record<string, AstSymbol[]>>({});
  const [projectJars, setProjectJars] = useState<string[]>([]);
  const [jdks, setJdks] = useState<JdkInstallation[]>([]);
  const [jarEntriesCache, setJarEntriesCache] = useState<Record<string, JarEntryInfo[]>>({});
  const [gitMap, setGitMap] = useState<Record<string, FileGitState>>({});
  const [projectFlavor, setProjectFlavor] = useState<ProjectFlavor>("java");
  const [focusedPath, setFocusedPath] = useState<string | null>(null);
  const [prefs, setPrefs] = useState<TreeViewPrefs>(() => loadTreePrefs());
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuPos, setMenuPos] = useState<{ top: number; left: number } | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const loadingRef = useRef<Set<string>>(new Set());
  const loadingOutlineRef = useRef<Set<string>>(new Set());
  const loadingJarRef = useRef<Set<string>>(new Set());
  const treeRef = useRef<HTMLDivElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const menuBtnRef = useRef<HTMLButtonElement>(null);

  const sortedEntries = useMemo(
    () => sortEntries(filterEntries(entries, prefs.showHiddenAndBuild), prefs.sortMode),
    [entries, prefs.showHiddenAndBuild, prefs.sortMode]
  );

  const normalizedActivePath = useMemo(
    () => (activePath ? normalizePath(activePath) : null),
    [activePath]
  );

  const diagCounts = useMemo(() => {
    let errors = 0;
    let warnings = 0;
    for (const d of diagnostics)
      if (d.severity === "error")
        errors += 1;
      else if (d.severity === "warning")
        warnings += 1;
    return { errors, warnings };
  }, [diagnostics]);

  const refreshGitMap = useCallback(async () => {
    if (!prefs.showGitStatus) {
      setGitMap({});
      return;
    }
    try {
      const status = await gitStatus();
      if (!status.is_repo) {
        setGitMap({});
        return;
      }
      const normRoot = normalizePath(projectRoot);
      const next: Record<string, FileGitState> = {};
      for (const item of status.entries) {
        const rawNorm = normalizePath(item.path);
        const isAbs = rawNorm.startsWith("/") || /^[a-z]:\//.test(rawNorm);
        const fullKey = isAbs ? rawNorm : `${normRoot}/${rawNorm.replace(/^\/+/, "")}`;
        next[fullKey] = item.state;
      }
      setGitMap(next);
    } catch {
      setGitMap({});
    }
  }, [prefs.showGitStatus, projectRoot]);

  const ensureChildrenLoaded = useCallback(async (dirPath: string) => {
    const key = normalizePath(dirPath);
    if (loadingRef.current.has(key))
      return;
    loadingRef.current.add(key);
    try {
      const loaded = await listDirectory(dirPath);
      setChildrenCache((prev) => ({ ...prev, [key]: loaded }));
    } catch {
    } finally {
      loadingRef.current.delete(key);
    }
  }, []);

  const ensureOutlineLoaded = useCallback(
    async (filePath: string) => {
      const key = normalizePath(filePath);
      if (loadingOutlineRef.current.has(key))
        return;
      loadingOutlineRef.current.add(key);
      try {
        const opened = await openFile(filePath);
        try {
          const outline = await getJavaOutline(opened.doc_id);
          setOutlineCache((prev) => ({ ...prev, [key]: outline }));
        } finally {
          if (normalizedActivePath !== key)
            await closeFile(opened.doc_id);
        }
      } catch {
      } finally {
        loadingOutlineRef.current.delete(key);
      }
    },
    [normalizedActivePath]
  );

  const ensureJarEntriesLoaded = useCallback(async (jarPath: string) => {
    const key = jarExpandedKey(jarPath);
    if (loadingJarRef.current.has(key))
      return;
    loadingJarRef.current.add(key);
    try {
      const loaded = await listJarEntries(jarPath);
      setJarEntriesCache((prev) => ({ ...prev, [key]: loaded }));
    } catch {
      setJarEntriesCache((prev) => ({ ...prev, [key]: [] }));
    } finally {
      loadingJarRef.current.delete(key);
    }
  }, []);

  const refreshExternalDeps = useCallback(async () => {
    const [loadedJars, loadedJdks] = await Promise.all([
      listProjectJars().catch(() => []),
      listJdks().catch(() => []),
    ]);
    setProjectJars(loadedJars);
    setJdks(loadedJdks);
  }, []);

  useEffect(() => {
    setRootExpanded(loadRootExpanded(projectRoot));
    setExtDepsExpanded(loadExtDepsExpanded(projectRoot));
    setExpandedPaths(loadExpandedPaths(projectRoot));
    setChildrenCache({});
    setOutlineCache({});
    setJarEntriesCache({});
    loadingRef.current.clear();
    loadingOutlineRef.current.clear();
    loadingJarRef.current.clear();
    refreshExternalDeps();
    let cancelled = false;
    const sep = projectRoot.includes("\\") ? "\\" : "/";
    const base = projectRoot.replace(/[\\/]+$/, "");
    Promise.all([
      listDirectory(`${base}${sep}src${sep}main${sep}templates${sep}META-INF`).catch(() => []),
      listDirectory(`${base}${sep}src${sep}main${sep}resources${sep}META-INF`).catch(() => []),
    ]).then(([tplMeta, resMeta]) => {
      if (cancelled)
        return;
      const isNeoForge = [...tplMeta, ...resMeta].some(
        (e) => e.name.toLowerCase() === "neoforge.mods.toml"
      );
      setProjectFlavor(isNeoForge ? "neoforge" : "java");
    });
    return () => {
      cancelled = true;
    };
  }, [projectRoot, refreshExternalDeps]);

  useEffect(() => {
    if (depsRefreshToken > 0)
      refreshExternalDeps();
  }, [depsRefreshToken, refreshExternalDeps]);

  useEffect(() => {
    refreshGitMap();
  }, [refreshGitMap]);

  useEffect(() => {
    try {
      localStorage.setItem(expandedStorageKey(projectRoot), JSON.stringify([...expandedPaths]));
    } catch {}
  }, [expandedPaths, projectRoot]);

  useEffect(() => {
    try {
      localStorage.setItem(rootExpandedStorageKey(projectRoot), rootExpanded ? "1" : "0");
    } catch {}
  }, [rootExpanded, projectRoot]);

  useEffect(() => {
    try {
      localStorage.setItem(extDepsStorageKey(projectRoot), extDepsExpanded ? "1" : "0");
    } catch {}
  }, [extDepsExpanded, projectRoot]);

  useEffect(() => {
    if (!extDepsExpanded)
      return;
    for (const jarPath of projectJars) {
      const key = jarExpandedKey(jarPath);
      if (expandedPaths.has(key) && !jarEntriesCache[key])
        ensureJarEntriesLoaded(jarPath);
    }
  }, [extDepsExpanded, projectJars, expandedPaths, jarEntriesCache, ensureJarEntriesLoaded]);

  useEffect(() => {
    try {
      localStorage.setItem(TREE_PREFS_KEY, JSON.stringify(prefs));
    } catch {}
  }, [prefs]);

  useEffect(() => {
    if (!rootExpanded)
      return;

    const dirsToLoad: string[] = [];
    const filesToOutline: string[] = [];
    const inspectList = (list: DirEntry[]) => {
      const visible = filterEntries(list, prefs.showHiddenAndBuild);
      for (const item of visible) {
        const key = normalizePath(item.path);
        const isExp = expandedPaths.has(key);
        if (!item.is_dir) {
          if (
            prefs.showJavaMembers &&
            isExp &&
            item.name.toLowerCase().endsWith(".java") &&
            !outlineCache[key]
          )
            filesToOutline.push(item.path);
          continue;
        }
        const cached = childrenCache[key];
        const canCompactDir = !NON_COMPACT_DIRS.has(item.name.toLowerCase());
        if (!cached) {
          if (isExp || (prefs.compactEmptyPackages && canCompactDir))
            dirsToLoad.push(item.path);
          continue;
        }
        if (isExp)
          inspectList(cached);
        else if (prefs.compactEmptyPackages && canCompactDir) {
          const visibleChildren = filterEntries(cached, prefs.showHiddenAndBuild);
          if (visibleChildren.length === 1 && visibleChildren[0].is_dir)
            inspectList(cached);
        }
      }
    };

    inspectList(sortedEntries);
    for (const dirPath of dirsToLoad)
      ensureChildrenLoaded(dirPath);
    for (const javaPath of filesToOutline)
      ensureOutlineLoaded(javaPath);
  }, [
    rootExpanded,
    sortedEntries,
    childrenCache,
    outlineCache,
    expandedPaths,
    prefs.compactEmptyPackages,
    prefs.showHiddenAndBuild,
    prefs.showJavaMembers,
    ensureChildrenLoaded,
    ensureOutlineLoaded,
  ]);

  useEffect(() => {
    if (!prefs.autoRevealActive || !activePath)
      return;

    const normRoot = normalizePath(projectRoot);
    const normActive = normalizePath(activePath);
    if (!normActive.startsWith(`${normRoot}/`))
      return;

    const rel = activePath
      .replace(/\\/g, "/")
      .slice(projectRoot.replace(/\\/g, "/").replace(/\/+$/, "").length + 1);
    const parts = rel.split("/").filter(Boolean);
    if (parts.length <= 1)
      return;

    const sep = projectRoot.includes("\\") ? "\\" : "/";
    const baseRoot = projectRoot.replace(/[\\/]+$/, "");
    const ancestorRawPaths: string[] = [];
    let current = baseRoot;
    for (let i = 0; i < parts.length - 1; i++) {
      current = `${current}${sep}${parts[i]}`;
      ancestorRawPaths.push(current);
    }

    setRootExpanded(true);
    setExpandedPaths((prev) => {
      const next = new Set(prev);
      let changed = false;
      for (const raw of ancestorRawPaths) {
        const key = normalizePath(raw);
        if (!next.has(key)) {
          next.add(key);
          changed = true;
        }
      }
      return changed ? next : prev;
    });

    for (const raw of ancestorRawPaths)
      if (!childrenCache[normalizePath(raw)])
        ensureChildrenLoaded(raw);

    const timer = window.setTimeout(() => {
      const selectedEl = treeRef.current?.querySelector(".tree-row.selected");
      if (selectedEl instanceof HTMLElement)
        selectedEl.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }, 90);
    return () => window.clearTimeout(timer);
  }, [prefs.autoRevealActive, activePath, projectRoot, childrenCache, ensureChildrenLoaded]);

  const updateMenuPosition = useCallback(() => {
    const sidebarEl = treeRef.current?.closest(".sidebar") ?? treeRef.current;
    const btnEl = menuBtnRef.current;
    if (!sidebarEl)
      return;
    const sidebarRect = sidebarEl.getBoundingClientRect();
    const btnRect = btnEl?.getBoundingClientRect();
    const menuWidth = 220;
    const gap = 6;
    const spaceRight = window.innerWidth - sidebarRect.right;
    const left =
      spaceRight >= menuWidth + gap + 8
        ? sidebarRect.right + gap
        : Math.max(8, sidebarRect.left - menuWidth - gap);
    const rawTop = btnRect ? btnRect.top : sidebarRect.top + 32;
    const top = Math.max(8, Math.min(rawTop, window.innerHeight - 410));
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

  const handleToggleNode = useCallback(
    (target: DirEntry, chainPaths: string[], currentlyExpanded: boolean) => {
      const targetKey = normalizePath(target.path);
      setExpandedPaths((prev) => {
        const next = new Set(prev);
        if (currentlyExpanded)
          for (const key of chainPaths)
            next.delete(key);
        else
          for (const key of chainPaths)
            next.add(key);
        return next;
      });
      if (!currentlyExpanded) {
        if (target.is_dir && !childrenCache[targetKey])
          ensureChildrenLoaded(target.path);
        else if (!target.is_dir && !outlineCache[targetKey])
          ensureOutlineLoaded(target.path);
      }
    },
    [childrenCache, outlineCache, ensureChildrenLoaded, ensureOutlineLoaded]
  );

  const handleCollapseAll = (e: MouseEvent) => {
    e.stopPropagation();
    setExpandedPaths(new Set());
    setExtDepsExpanded(false);
  };

  const handleToggleJar = useCallback(
    (jarPath: string) => {
      const key = jarExpandedKey(jarPath);
      const isExp = expandedPaths.has(key);
      setExpandedPaths((prev) => {
        const next = new Set(prev);
        if (isExp)
          next.delete(key);
        else
          next.add(key);
        return next;
      });
      if (!isExp && !jarEntriesCache[key])
        ensureJarEntriesLoaded(jarPath);
    },
    [expandedPaths, jarEntriesCache, ensureJarEntriesLoaded]
  );

  const activeJdk = useMemo(() => {
    if (projectJdkPath) {
      const normJdk = normalizePath(projectJdkPath);
      const matched = jdks.find((j) => normalizePath(j.path) === normJdk);
      if (matched)
        return matched;
    }
    return jdks[0] ?? null;
  }, [jdks, projectJdkPath]);

  const handleRefresh = async (e: MouseEvent) => {
    e.stopPropagation();
    if (refreshing)
      return;
    setRefreshing(true);
    try {
      if (onRefreshRoot)
        await onRefreshRoot();
      loadingRef.current.clear();
      loadingOutlineRef.current.clear();
      loadingJarRef.current.clear();
      setChildrenCache({});
      setOutlineCache({});
      setJarEntriesCache({});
      await Promise.all([refreshGitMap(), refreshExternalDeps()]);
    } finally {
      setRefreshing(false);
    }
  };

  const handleRootKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      setRootExpanded((v) => !v);
    } else if (e.key === "ArrowRight" && !rootExpanded) {
      e.preventDefault();
      setRootExpanded(true);
    } else if (e.key === "ArrowLeft" && rootExpanded) {
      e.preventDefault();
      setRootExpanded(false);
    }
  };

  return (
    <div className="file-tree" ref={treeRef} role="tree" aria-label={projectName}>
      <div
        className={`tree-root-header ${menuOpen ? "menu-open" : ""}`}
        onClick={() => setRootExpanded((v) => !v)}
        onKeyDown={handleRootKeyDown}
        role="treeitem"
        aria-expanded={rootExpanded}
        tabIndex={0}
        title={projectRoot}
      >
        <span className="tree-chevron-btn is-root">
          <ChevronIcon expanded={rootExpanded} />
        </span>
        <span className="tree-root-name">{projectName}</span>
        <div className="tree-root-actions">
          <Tooltip content="Colapsar todo" side="bottom">
            <button
              type="button"
              className="tree-action-btn"
              onClick={handleCollapseAll}
              aria-label="Colapsar todo"
            >
              <Icon name="action.collapse-all" size="sm" />
            </button>
          </Tooltip>
          <Tooltip content="Refrescar" side="bottom">
            <button
              type="button"
              className={`tree-action-btn ${refreshing ? "is-spinning" : ""}`}
              onClick={handleRefresh}
              aria-label="Refrescar"
              disabled={refreshing}
            >
              <Icon name="action.refresh" size="sm" spin={refreshing} />
            </button>
          </Tooltip>
          <Tooltip content="Opciones de visualización" side="bottom">
            <button
              ref={menuBtnRef}
              type="button"
              className={`tree-action-btn ${menuOpen ? "active" : ""}`}
              onClick={(e) => {
                e.stopPropagation();
                setMenuOpen((v) => !v);
              }}
              aria-label="Opciones de visualización"
              aria-expanded={menuOpen}
            >
              <Icon name="action.more" size="sm" />
            </button>
          </Tooltip>
        </div>
      </div>

      {menuOpen &&
        menuPos &&
        createPortal(
          <div
            ref={popoverRef}
            className="tree-options-popover"
            style={{ top: `${menuPos.top}px`, left: `${menuPos.left}px` }}
            role="menu"
          >
            <div className="tree-options-group-title">Estructura</div>
            <label className="tree-option-item">
              <input
                type="checkbox"
                checked={prefs.compactEmptyPackages}
                onChange={(e) =>
                  setPrefs((prev) => ({ ...prev, compactEmptyPackages: e.target.checked }))
                }
              />
              <span className="tree-option-label">Compactar paquetes</span>
            </label>
            <label className="tree-option-item">
              <input
                type="checkbox"
                checked={prefs.showHiddenAndBuild}
                onChange={(e) =>
                  setPrefs((prev) => ({ ...prev, showHiddenAndBuild: e.target.checked }))
                }
              />
              <span className="tree-option-label">Mostrar ocultos y build</span>
            </label>
            <label className="tree-option-item">
              <input
                type="checkbox"
                checked={prefs.showJavaMembers}
                onChange={(e) =>
                  setPrefs((prev) => ({ ...prev, showJavaMembers: e.target.checked }))
                }
              />
              <span className="tree-option-label">Mostrar miembros Java</span>
            </label>

            <div className="tree-options-sep" />

            <div className="tree-options-group-title">Orden</div>
            <label className="tree-option-item">
              <input
                type="radio"
                name="tree-sort-mode"
                checked={prefs.sortMode === "folders-first"}
                onChange={() => setPrefs((prev) => ({ ...prev, sortMode: "folders-first" }))}
              />
              <span className="tree-option-label">Carpetas primero</span>
            </label>
            <label className="tree-option-item">
              <input
                type="radio"
                name="tree-sort-mode"
                checked={prefs.sortMode === "alphabetical"}
                onChange={() => setPrefs((prev) => ({ ...prev, sortMode: "alphabetical" }))}
              />
              <span className="tree-option-label">Alfabético</span>
            </label>
            <label className="tree-option-item">
              <input
                type="radio"
                name="tree-sort-mode"
                checked={prefs.sortMode === "extension"}
                onChange={() => setPrefs((prev) => ({ ...prev, sortMode: "extension" }))}
              />
              <span className="tree-option-label">Por extensión</span>
            </label>

            <div className="tree-options-sep" />

            <div className="tree-options-group-title">Interacción</div>
            <label className="tree-option-item">
              <input
                type="checkbox"
                checked={prefs.autoRevealActive}
                onChange={(e) =>
                  setPrefs((prev) => ({ ...prev, autoRevealActive: e.target.checked }))
                }
              />
              <span className="tree-option-label">Seguir archivo activo</span>
            </label>
            <label className="tree-option-item">
              <input
                type="checkbox"
                checked={prefs.openOnSingleClick}
                onChange={(e) =>
                  setPrefs((prev) => ({ ...prev, openOnSingleClick: e.target.checked }))
                }
              />
              <span className="tree-option-label">Abrir con un clic</span>
            </label>
            <label className="tree-option-item">
              <input
                type="checkbox"
                checked={prefs.showGitStatus}
                onChange={(e) =>
                  setPrefs((prev) => ({ ...prev, showGitStatus: e.target.checked }))
                }
              />
              <span className="tree-option-label">Indicadores Git</span>
            </label>

            {onChangeTabBarOrientation && (
              <>
                <div className="tree-options-sep" />
                <div className="tree-options-group-title">Pestañas</div>
                <label className="tree-option-item">
                  <input
                    type="radio"
                    name="tree-tab-orientation"
                    checked={tabBarOrientation === "horizontal"}
                    onChange={() => onChangeTabBarOrientation("horizontal")}
                  />
                  <span className="tree-option-label">Horizontal superior</span>
                </label>
                <label className="tree-option-item">
                  <input
                    type="radio"
                    name="tree-tab-orientation"
                    checked={tabBarOrientation === "vertical"}
                    onChange={() => onChangeTabBarOrientation("vertical")}
                  />
                  <span className="tree-option-label">Lateral vertical</span>
                </label>
              </>
            )}
          </div>,
          document.body
        )}

      <div className={`tree-children-wrap is-root ${rootExpanded ? "expanded" : ""}`} aria-hidden={!rootExpanded}>
        <div className="tree-children-inner tree-scroll-host">
          <div className="tree-scroll" role="group">
            {sortedEntries.length === 0 ? (
              <div className="empty-hint">Open workspace folder above</div>
            ) : (
              sortedEntries.map((entry) => (
                <TreeNode
                  key={entry.path}
                  entry={entry}
                  depth={0}
                  projectFlavor={projectFlavor}
                  normalizedActivePath={normalizedActivePath}
                  focusedPath={focusedPath}
                  diagCounts={diagCounts}
                  expandedPaths={expandedPaths}
                  childrenCache={childrenCache}
                  outlineCache={outlineCache}
                  gitMap={gitMap}
                  prefs={prefs}
                  onToggleNode={handleToggleNode}
                  onFocusPath={setFocusedPath}
                  onSelectFile={onSelectFile}
                />
              ))
            )}

            <div className="tree-ext-section">
              <div
                className="tree-row tree-ext-header"
                onClick={() => setExtDepsExpanded((v) => !v)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    setExtDepsExpanded((v) => !v);
                  } else if (e.key === "ArrowRight" && !extDepsExpanded) {
                    e.preventDefault();
                    setExtDepsExpanded(true);
                  } else if (e.key === "ArrowLeft" && extDepsExpanded) {
                    e.preventDefault();
                    setExtDepsExpanded(false);
                  }
                }}
                role="treeitem"
                aria-expanded={extDepsExpanded}
                tabIndex={0}
              >
                <span className="tree-guide" aria-hidden="true" />
                <button
                  type="button"
                  className="tree-chevron-btn"
                  onClick={(e) => {
                    e.stopPropagation();
                    setExtDepsExpanded((v) => !v);
                  }}
                  tabIndex={-1}
                  aria-label="Dependencias externas"
                >
                  <ChevronIcon expanded={extDepsExpanded} />
                </button>
                <LibraryIcon />
                <span className="tree-name">Dependencias externas</span>
                {onOpenBuildPath && (
                  <Tooltip content="Configurar Build Path y librerías" side="right">
                    <button
                      type="button"
                      className="tree-ext-config-btn"
                      aria-label="Configurar Build Path y librerías"
                      onClick={(e) => {
                        e.stopPropagation();
                        onOpenBuildPath();
                      }}
                    >
                      <Icon name="nav.project-settings" size="xs" />
                    </button>
                  </Tooltip>
                )}
              </div>

              <div
                className={`tree-children-wrap ${extDepsExpanded ? "expanded" : ""}`}
                aria-hidden={!extDepsExpanded}
              >
                <div className="tree-children-inner" role="group">
                  {!activeJdk && projectJars.length === 0 ? (
                    <div className="tree-ext-empty">Sin dependencias externas</div>
                  ) : (
                    <>
                      {activeJdk && (
                        <div className="tree-row" title={activeJdk.path}>
                          <span className="tree-guide" aria-hidden="true" />
                          <span className="tree-guide" aria-hidden="true" />
                          <span className="tree-chevron-spacer" aria-hidden="true" />
                          <JdkIcon />
                          <span className="tree-name">
                            JDK {activeJdk.major_version} ({activeJdk.name})
                          </span>
                        </div>
                      )}
                      {projectJars.map((jarPath) => {
                        const jarKey = jarExpandedKey(jarPath);
                        const jarExpanded = expandedPaths.has(jarKey);
                        const jarEntries = jarEntriesCache[jarKey];
                        return (
                          <div key={jarPath}>
                            <div
                              className="tree-row"
                              onClick={() => handleToggleJar(jarPath)}
                              onKeyDown={(e) => {
                                if (e.key === "Enter" || e.key === " ") {
                                  e.preventDefault();
                                  handleToggleJar(jarPath);
                                }
                              }}
                              role="treeitem"
                              aria-expanded={jarExpanded}
                              tabIndex={0}
                              title={jarPath}
                            >
                              <span className="tree-guide" aria-hidden="true" />
                              <span className="tree-guide" aria-hidden="true" />
                              <button
                                type="button"
                                className="tree-chevron-btn"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  handleToggleJar(jarPath);
                                }}
                                tabIndex={-1}
                                aria-label={baseName(jarPath)}
                              >
                                <ChevronIcon expanded={jarExpanded} />
                              </button>
                              <JarIcon />
                              <span className="tree-name">{baseName(jarPath)}</span>
                            </div>
                            {jarEntries && (
                              <div
                                className={`tree-children-wrap ${jarExpanded ? "expanded" : ""}`}
                                aria-hidden={!jarExpanded}
                              >
                                <div className="tree-children-inner" role="group">
                                  {jarEntries.length === 0 ? (
                                    <div className="tree-ext-empty">Sin clases</div>
                                  ) : (
                                    jarEntries.slice(0, 120).map((je) => (
                                      <div
                                        key={je.internal_path}
                                        className="tree-row tree-jar-entry"
                                        title={je.internal_path}
                                        role="treeitem"
                                        tabIndex={0}
                                        onClick={(e) =>
                                          onSelectJarClass?.(jarPath, je.internal_path, rectOrigin(e.currentTarget))
                                        }
                                        onKeyDown={(e) => {
                                          if (e.key === "Enter" || e.key === " ") {
                                            e.preventDefault();
                                            onSelectJarClass?.(
                                              jarPath,
                                              je.internal_path,
                                              rectOrigin(e.currentTarget)
                                            );
                                          }
                                        }}
                                      >
                                        <span className="tree-guide" aria-hidden="true" />
                                        <span className="tree-guide" aria-hidden="true" />
                                        <span className="tree-guide" aria-hidden="true" />
                                        <span className="tree-chevron-spacer" aria-hidden="true" />
                                        <span className="tree-symbol-badge is-class">C</span>
                                        <span className="tree-name">
                                          {je.package_name
                                            ? `${je.package_name}.${je.class_name}`
                                            : je.class_name}
                                        </span>
                                      </div>
                                    ))
                                  )}
                                </div>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </>
                  )}
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
