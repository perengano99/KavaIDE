import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import {
  applyUserEdit,
  AstSymbol,
  AuthorLineMark,
  BreakpointSpec,
  CodeActionItem,
  CompletionItem,
  formatJsonDocument,
  getJavaOutline,
  getViewport,
  InlayHintItem,
  lspCodeActions,
  lspCompletion,
  lspDiagnostics,
  lspFindReferences,
  lspGotoDefinition,
  lspHover,
  lspInlayHints,
  lspOrganizeImports,
  lspResolveCompletion,
  LspDiagnostic,
  LspLocation,
  PendingAgentEdit,
  redoDocument,
  saveFile,
  undoDocument,
  ViewportLine,
  ViewportResponse,
} from "../api/tauri";
import { t } from "../i18n";
import {
  computeAutoIndentEnter,
  computeRainbowBracketDepths,
  duplicateLines,
  expandSmartSelection,
  findMatchingBracket,
  findWordOccurrences,
  formatCodeTextOrSelection,
  moveLines,
  SelectionRange,
  TextMutationResult,
  toggleBlockComment,
  toggleLineComments,
  tokenizeLineInstant,
  tryAutoPairKey,
  tryBackspaceEmptyPair,
  tryBackspaceIndent,
  tryExpandPostfix,
  tryGenerateJavadoc,
  unindentSelection,
} from "../utils/editorHelpers";
import { IdePreferences } from "../utils/preferences";
import {
  buildFoldProjection,
  computeDefaultCollapsed,
  computeFoldRegions,
  displayOffsetToOrigOffset,
  findFoldTargetForLine,
  origOffsetToDisplayOffset,
  reconstructFullText,
} from "../utils/codeFolding";
import { Icon } from "../icons/Icon";
import { resolveFileIcon } from "../icons/fileIcons";
import { Tooltip } from "./Tooltip";
import { EditorMinimap } from "./EditorMinimap";
import { MediaViewer } from "./MediaViewer";
import { getMediaKind } from "../utils/media";

const VIEWPORT_LINES = 150;
const FULL_LOAD_THRESHOLD = 1500;

export interface EditorTab {
  docId: number;
  path: string;
  name: string;
  language: string | null;
  dirty: boolean;
  pinned: boolean;
  readOnly?: boolean;
}

export interface SheetOrigin {
  key: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

interface CodeEditorProps {
  docId: number | null;
  filePath: string | null;
  tabs: EditorTab[];
  activeDocId: number | null;
  sheetOrigin: SheetOrigin | null;
  targetLine: number | null;
  refreshSignal: number;
  pendingEdits: PendingAgentEdit[];
  authorMarks?: AuthorLineMark[];
  onDismissAuthorMarks?: (docId: number) => void;
  breakpoints: BreakpointSpec[];
  pausedLine: number | null;
  preferences: IdePreferences;
  paneId?: "primary" | "secondary";
  isFocusedPane?: boolean;
  isSplitOpen?: boolean;
  onFocusPane?: () => void;
  onSplitEditor?: () => void;
  onCloseSplit?: () => void;
  onDocumentMutated?: (docId: number) => void;
  onSelectTab: (docId: number) => void;
  onCloseTab: (docId: number) => void;
  onTogglePinTab: (docId: number) => void;
  onToggleBreakpoint: (line: number) => void;
  onEditBreakpointCondition: (line: number) => void;
  onCursorChange: (line: number, col: number) => void;
  onStatusSync: (version: number, dirty: boolean, language: string | null) => void;
  onApprovePending: (pendingId: number) => void;
  onRejectPending: (pendingId: number) => void;
  onDiagnosticsUpdate: (diags: LspDiagnostic[]) => void;
  onNavigateLocation: (path: string, line: number) => void;
  onShowReferences: (refs: LspLocation[]) => void;
}

function TabFileIcon({ name }: { name: string }) {
  const { name: iconName, tone } = resolveFileIcon(name);
  return <Icon name={iconName} size="xs" tone={tone} className="editor-tab-icon" />;
}

function PinIcon({ pinned }: { pinned: boolean }) {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M5.5 2.5H10.5L9.8 6.5L12 8.5V9.5H8.5V13.8L8 14.5L7.5 13.8V9.5H4V8.5L6.2 6.5L5.5 2.5Z"
        fill={pinned ? "currentColor" : "none"}
        stroke="currentColor"
        strokeWidth="1.25"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function CloseIcon() {
  return (
    <svg width="11" height="11" viewBox="0 0 14 14" fill="none" aria-hidden="true">
      <path
        d="M3.5 3.5L10.5 10.5M10.5 3.5L3.5 10.5"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  );
}

function shortParentHint(fullPath: string): string {
  const parts = fullPath.replace(/\\/g, "/").split("/");
  if (parts.length <= 2)
    return parts.slice(0, -1).join("/");
  return parts.slice(-3, -1).join("/");
}

function offsetToLineCol(text: string, offset: number): { line: number; col: number } {
  let line = 0;
  let lastBreak = -1;
  const clamped = Math.min(offset, text.length);
  for (let i = 0; i < clamped; i++)
    if (text.charCodeAt(i) === 10) {
      line++;
      lastBreak = i;
    }
  return { line, col: clamped - lastBreak - 1 };
}

function lineColToOffset(text: string, line: number, col: number): number {
  const lines = text.split("\n");
  let offset = 0;
  for (let i = 0; i < Math.min(line, lines.length); i++)
    offset += lines[i].length + 1;
  const targetLine = lines[Math.min(line, lines.length - 1)] ?? "";
  return offset + Math.min(col, targetLine.length);
}

function computeMinimalEdit(prev: string, next: string) {
  let start = 0;
  const minLen = Math.min(prev.length, next.length);
  while (start < minLen && prev.charCodeAt(start) === next.charCodeAt(start))
    start++;

  let prevEnd = prev.length;
  let nextEnd = next.length;
  while (
    prevEnd > start &&
    nextEnd > start &&
    prev.charCodeAt(prevEnd - 1) === next.charCodeAt(nextEnd - 1)
  ) {
    prevEnd--;
    nextEnd--;
  }

  const startPos = offsetToLineCol(prev, start);
  const endPos = offsetToLineCol(prev, prevEnd);
  return {
    startLine: startPos.line,
    startCol: startPos.col,
    endLine: endPos.line,
    endCol: endPos.col,
    replacement: next.slice(start, nextEnd),
  };
}

interface DecorationContext {
  rainbowLineMap?: Map<number, number>;
  bracketCols: Set<number>;
  occRanges: Array<{ startCol: number; endCol: number }>;
  diagRanges: Array<{ startCol: number; endCol: number; severity: LspDiagnostic["severity"] }>;
}

function renderHighlightedLine(
  line: ViewportLine,
  dec: DecorationContext
): React.ReactNode {
  const { text, spans } = line;
  const chars = Array.from(text);
  if (chars.length === 0)
    return " ";

  const tokenAt = new Array<string | null>(chars.length).fill(null);
  for (const span of spans) {
    const end = Math.min(span.end_col, chars.length);
    for (let c = Math.max(0, span.start_col); c < end; c++)
      tokenAt[c] = span.token;
  }

  const extraAt = new Array<string>(chars.length).fill("");
  for (const r of dec.occRanges) {
    const end = Math.min(r.endCol, chars.length);
    for (let c = Math.max(0, r.startCol); c < end; c++)
      extraAt[c] += " tok-occ";
  }
  for (const d of dec.diagRanges) {
    const end = Math.min(Math.max(d.startCol + 1, d.endCol), chars.length);
    const cls = d.severity === "error" ? " tok-diag-err" : d.severity === "warning" ? " tok-diag-warn" : "";
    if (cls)
      for (let c = Math.max(0, d.startCol); c < end; c++)
        extraAt[c] += cls;
  }
  if (dec.rainbowLineMap)
    dec.rainbowLineMap.forEach((depth, col) => {
      if (col >= 0 && col < chars.length)
        extraAt[col] += ` tok-rb-${depth}`;
    });
  dec.bracketCols.forEach((col) => {
    if (col >= 0 && col < chars.length)
      extraAt[col] += " tok-bracket-match";
  });

  const nodes: React.ReactNode[] = [];
  let runStart = 0;
  let runCls = `${tokenAt[0] ? `tok-${tokenAt[0]}` : ""}${extraAt[0]}`.trim();

  for (let i = 1; i <= chars.length; i++) {
    const nextCls =
      i < chars.length
        ? `${tokenAt[i] ? `tok-${tokenAt[i]}` : ""}${extraAt[i]}`.trim()
        : "__END__";
    if (nextCls !== runCls) {
      const slice = chars.slice(runStart, i).join("");
      nodes.push(
        runCls ? (
          <span key={runStart} className={runCls}>
            {slice}
          </span>
        ) : (
          slice
        )
      );
      runStart = i;
      runCls = nextCls;
    }
  }
  return nodes.length > 0 ? nodes : " ";
}

function updateScrollbarHot(e: React.MouseEvent<HTMLDivElement>, edgePx = 16) {
  const el = e.currentTarget;
  const rect = el.getBoundingClientRect();
  const hasV = el.scrollHeight > el.clientHeight + 1;
  const hasH = el.scrollWidth > el.clientWidth + 1;
  const nearRight = hasV && rect.right - e.clientX <= edgePx;
  const nearBottom = hasH && rect.bottom - e.clientY <= edgePx;
  el.classList.toggle("scrollbar-hot", nearRight || nearBottom);
}

function clearScrollbarHot(e: React.MouseEvent<HTMLDivElement>) {
  e.currentTarget.classList.remove("scrollbar-hot");
}

let consoleMeasureCtx: CanvasRenderingContext2D | null | undefined;

function measureConsoleCharWidth(fontSize: number, fontFamily?: string): number {
  if (typeof document === "undefined")
    return fontSize * 0.6;
  if (consoleMeasureCtx === undefined) {
    const canvas = document.createElement("canvas");
    consoleMeasureCtx = canvas.getContext("2d");
  }
  if (!consoleMeasureCtx)
    return fontSize * 0.6;
  const family = fontFamily?.trim() || "'Monaspace Neon', 'Cascadia Code', Consolas, monospace";
  consoleMeasureCtx.font = `${fontSize}px ${family}`;
  const width = consoleMeasureCtx.measureText("MMMMMMMMMM").width;
  return width > 0 ? width / 10 : fontSize * 0.6;
}

interface CompletionKindMeta {
  badge: string;
  label: string;
  tone: "fn" | "type" | "prop" | "var" | "const" | "kw" | "op";
}

function getCompletionKindMeta(kind: number | null | undefined): CompletionKindMeta {
  switch (kind) {
    case 2:
      return { badge: "M", label: "Method", tone: "fn" };
    case 3:
      return { badge: "F", label: "Function", tone: "fn" };
    case 4:
      return { badge: "C", label: "Constructor", tone: "fn" };
    case 5:
      return { badge: "F", label: "Field", tone: "prop" };
    case 6:
      return { badge: "V", label: "Variable", tone: "var" };
    case 7:
      return { badge: "C", label: "Class", tone: "type" };
    case 8:
      return { badge: "I", label: "Interface", tone: "type" };
    case 9:
      return { badge: "P", label: "Package", tone: "op" };
    case 10:
      return { badge: "P", label: "Property", tone: "prop" };
    case 13:
      return { badge: "E", label: "Enum", tone: "const" };
    case 14:
      return { badge: "K", label: "Keyword", tone: "kw" };
    case 15:
      return { badge: "S", label: "Snippet", tone: "const" };
    case 20:
      return { badge: "e", label: "Enum Member", tone: "const" };
    case 21:
      return { badge: "k", label: "Constant", tone: "const" };
    case 22:
      return { badge: "S", label: "Struct", tone: "type" };
    case 24:
      return { badge: "O", label: "Operator", tone: "op" };
    case 25:
      return { badge: "T", label: "Type", tone: "type" };
    default:
      return { badge: "·", label: "Symbol", tone: "var" };
  }
}

function renderInlineDocText(text: string): React.ReactNode[] {
  const parts = text.split(/(`[^`]+`|\*\*[^*]+\*\*|\*\[[^\]]+\]\([^)]+\)\*|\[[^\]]+\]\([^)]+\)|\*[^*\n]+\*)/g);
  return parts.map((part, idx) => {
    if (part.startsWith("`") && part.endsWith("`") && part.length >= 2)
      return <code key={idx} className="editor-docs-inline-code">{part.slice(1, -1)}</code>;
    if (part.startsWith("**") && part.endsWith("**") && part.length >= 4)
      return <strong key={idx}>{part.slice(2, -2)}</strong>;
    const emLinkMatch = part.match(/^\*\[([^\]]+)\]\([^)]+\)\*$/);
    if (emLinkMatch)
      return <em key={idx} className="editor-completion-docs-muted">{emLinkMatch[1]}</em>;
    const linkMatch = part.match(/^\[([^\]]+)\]\([^)]+\)$/);
    if (linkMatch)
      return <span key={idx} className="editor-completion-docs-muted">{linkMatch[1]}</span>;
    if (part.startsWith("*") && part.endsWith("*") && part.length >= 2)
      return <em key={idx}>{part.slice(1, -1)}</em>;
    return <React.Fragment key={idx}>{part}</React.Fragment>;
  });
}

function renderDocContent(raw: string): React.ReactNode {
  const normalized = raw.replace(/\r\n/g, "\n").trim();
  if (!normalized)
    return null;
  const segments = normalized.split(/(```[\s\S]*?```)/g);
  const nodes: React.ReactNode[] = [];
  segments.forEach((seg, segIdx) => {
    const trimmed = seg.trim();
    if (!trimmed)
      return;
    if (trimmed.startsWith("```") && trimmed.endsWith("```")) {
      const inner = trimmed.slice(3, -3).replace(/^[a-zA-Z0-9_-]+\n/, "").trim();
      if (inner)
        nodes.push(
          <pre key={`code-${segIdx}`} className="editor-docs-code">
            {inner}
          </pre>
        );
      return;
    }
    const paragraphs = trimmed.split(/\n{2,}/);
    paragraphs.forEach((para, pIdx) => {
      const lines = para.split("\n").map((l) => l.trim()).filter(Boolean);
      if (lines.length === 0)
        return;
      const isList = lines.every((l) => /^[-*]\s+/.test(l));
      if (isList)
        nodes.push(
          <ul key={`list-${segIdx}-${pIdx}`} className="editor-docs-list">
            {lines.map((l, lIdx) => (
              <li key={lIdx}>{renderInlineDocText(l.replace(/^[-*]\s+/, ""))}</li>
            ))}
          </ul>
        );
      else
        nodes.push(
          <p key={`p-${segIdx}-${pIdx}`} className="editor-docs-para">
            {lines.map((l, lIdx) => (
              <React.Fragment key={lIdx}>
                {lIdx > 0 && " "}
                {renderInlineDocText(l)}
              </React.Fragment>
            ))}
          </p>
        );
    });
  });
  return nodes;
}

export function CodeEditor({
  docId,
  filePath,
  tabs,
  activeDocId,
  sheetOrigin,
  targetLine,
  refreshSignal,
  pendingEdits,
  authorMarks = [],
  onDismissAuthorMarks,
  breakpoints,
  pausedLine,
  preferences,
  paneId = "primary",
  isFocusedPane = true,
  isSplitOpen = false,
  onFocusPane,
  onSplitEditor,
  onCloseSplit,
  onDocumentMutated,
  onSelectTab,
  onCloseTab,
  onTogglePinTab,
  onToggleBreakpoint,
  onEditBreakpointCondition,
  onCursorChange,
  onStatusSync,
  onApprovePending,
  onRejectPending,
  onDiagnosticsUpdate,
  onNavigateLocation,
  onShowReferences,
}: CodeEditorProps) {
  const lineHeight = Math.round(preferences.fontSize * 1.54);
  const tabUnit = preferences.insertSpaces ? " ".repeat(preferences.tabSize) : "\t";

  const [viewport, setViewport] = useState<ViewportResponse | null>(null);
  const [localText, setLocalText] = useState("");
  const [startLine, setStartLine] = useState(0);
  const [caretPos, setCaretPos] = useState<{ line: number; col: number; offset: number }>({
    line: 0,
    col: 0,
    offset: 0,
  });
  const [outline, setOutline] = useState<AstSymbol[]>([]);
  const [showOutline, setShowOutline] = useState(false);
  const [showTabMenu, setShowTabMenu] = useState(false);
  const [diagnostics, setDiagnostics] = useState<LspDiagnostic[]>([]);
  const [diagSignal, setDiagSignal] = useState(0);
  const [completions, setCompletions] = useState<CompletionItem[]>([]);
  const [compIndex, setCompIndex] = useState(0);
  const [resolvedCompByIdx, setResolvedCompByIdx] = useState<Record<number, CompletionItem>>({});
  const [resolvingCompIdx, setResolvingCompIdx] = useState<number | null>(null);
  const [hoverText, setHoverText] = useState<string | null>(null);
  const [hoverPos, setHoverPos] = useState<{ x: number; y: number } | null>(null);
  const [codeActions, setCodeActions] = useState<CodeActionItem[]>([]);
  const [inlayHints, setInlayHints] = useState<InlayHintItem[]>([]);
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number; line: number; col: number } | null>(null);
  const [collapsedStarts, setCollapsedStarts] = useState<Set<number>>(() => new Set());
  const foldInitializedDocRef = useRef<number | null>(null);
  const prevFoldPrefsKeyRef = useRef<string>("");
  const [scrollMetrics, setScrollMetrics] = useState({
    scrollTop: 0,
    scrollLeft: 0,
    clientHeight: 400,
    clientWidth: 800,
    scrollHeight: 400,
  });

  const scrollRef = useRef<HTMLDivElement>(null);
  const sheetWrapRef = useRef<HTMLDivElement>(null);
  const gutterRef = useRef<HTMLDivElement>(null);
  const lastAnimKeyRef = useRef<number>(0);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const tabsScrollRef = useRef<HTMLDivElement>(null);
  const activeTabRef = useRef<HTMLDivElement>(null);
  const tabMenuRef = useRef<HTMLDivElement>(null);
  const ctxMenuRef = useRef<HTMLDivElement>(null);
  const completionMenuRef = useRef<HTMLDivElement>(null);
  const completionDocsRef = useRef<HTMLDivElement>(null);
  const activeCompItemRef = useRef<HTMLDivElement>(null);
  const completionSessionRef = useRef(0);
  const scrollRafRef = useRef<number | null>(null);
  const autoCompTimerRef = useRef<number | null>(null);
  const hoverTimerRef = useRef<number | null>(null);
  const lastHoverKeyRef = useRef<string | null>(null);
  const smartSelHistoryRef = useRef<SelectionRange[]>([]);

  const clearCompletions = useCallback(() => {
    completionSessionRef.current += 1;
    setCompletions([]);
    setResolvedCompByIdx({});
    setResolvingCompIdx(null);
  }, []);

  const activeDocRef = useRef<number | null>(docId);
  const queuedTextRef = useRef("");
  const versionRef = useRef(0);
  const startLineRef = useRef(0);
  const inFlightCountRef = useRef(0);
  const editQueueRef = useRef<Promise<void>>(Promise.resolve());
  const pendingSelRef = useRef<{ start: number; end: number } | null>(null);
  const pendingHistoryCaretRef = useRef<{ line: number; col: number } | null>(null);

  const loadViewport = useCallback(
    async (id: number, line: number, forceSyncText = false) => {
      let vp = await getViewport(id, line, VIEWPORT_LINES);
      if (
        vp.total_lines <= FULL_LOAD_THRESHOLD &&
        (vp.start_line !== 0 || vp.lines.length < vp.total_lines)
      )
        vp = await getViewport(id, 0, Math.max(vp.total_lines, VIEWPORT_LINES));

      if (activeDocRef.current !== id)
        return;

      setViewport(vp);
      versionRef.current = vp.version;
      startLineRef.current = vp.start_line;
      if (forceSyncText || inFlightCountRef.current === 0) {
        const text = vp.lines.map((l) => l.text).join("\n");
        const prevText = queuedTextRef.current;
        const histCaret = pendingHistoryCaretRef.current;
        if (histCaret) {
          pendingHistoryCaretRef.current = null;
          const localLine = Math.max(0, histCaret.line - vp.start_line);
          const offset = lineColToOffset(text, localLine, histCaret.col);
          pendingSelRef.current = { start: offset, end: offset };
          const scroller = scrollRef.current;
          if (scroller) {
            const targetY = localLine * lineHeight;
            if (targetY < scroller.scrollTop || targetY > scroller.scrollTop + scroller.clientHeight - lineHeight * 2)
              scroller.scrollTop = Math.max(0, targetY - scroller.clientHeight * 0.35);
          }
        }
        if (text !== prevText || histCaret) {
          queuedTextRef.current = text;
          setLocalText(text);
        }
      }
      onStatusSync(vp.version, vp.dirty, vp.language);
    },
    [onStatusSync]
  );

  useEffect(() => {
    activeDocRef.current = docId;
    setStartLine(0);
    startLineRef.current = 0;
    inFlightCountRef.current = 0;
    editQueueRef.current = Promise.resolve();
    pendingSelRef.current = null;
    pendingHistoryCaretRef.current = null;
    queuedTextRef.current = "";
    smartSelHistoryRef.current = [];
    setLocalText("");
    clearCompletions();
    setHoverText(null);
    setCodeActions([]);
    setInlayHints([]);
    setShowTabMenu(false);
    setCtxMenu(null);
    setCollapsedStarts(new Set());
    foldInitializedDocRef.current = null;
    if (scrollRef.current)
      scrollRef.current.scrollTop = 0;
  }, [docId]);

  const renderLines = useMemo<ViewportLine[]>(() => {
    const split = localText.split("\n");
    const serverLines = viewport?.lines ?? [];
    const lang = viewport?.language ?? null;
    return split.map((text, idx) => {
      const serverLine = serverLines[idx];
      if (serverLine && serverLine.text === text)
        return serverLine;
      return { text, spans: tokenizeLineInstant(text, lang) };
    });
  }, [localText, viewport?.lines, viewport?.language]);

  const rawLinesText = useMemo(() => renderLines.map((l) => l.text), [renderLines]);

  const foldRegions = useMemo(
    () =>
      preferences.codeFolding
        ? computeFoldRegions(rawLinesText, viewport?.language ?? null, filePath)
        : [],
    [preferences.codeFolding, rawLinesText, viewport?.language, filePath]
  );

  const foldProjection = useMemo(
    () => buildFoldProjection(renderLines, foldRegions, collapsedStarts, preferences.codeFolding),
    [renderLines, foldRegions, collapsedStarts, preferences.codeFolding]
  );
  const { visibleRows, displayLines, displayText, origToDisplay } = foldProjection;

  const foldPrefsKey = `${preferences.codeFolding}:${preferences.foldImportsByDefault}:${preferences.foldCommentsByDefault}`;
  const mediaKind = useMemo(() => getMediaKind(filePath), [filePath]);
  const isMedia = mediaKind !== null;
  const isViewportReady = isMedia ? docId !== null : viewport !== null && viewport.doc_id === docId;

  useEffect(() => {
    if (!isViewportReady || docId === null)
      return;
    if (foldInitializedDocRef.current === docId && prevFoldPrefsKeyRef.current === foldPrefsKey)
      return;
    foldInitializedDocRef.current = docId;
    prevFoldPrefsKeyRef.current = foldPrefsKey;
    setCollapsedStarts(computeDefaultCollapsed(foldRegions, preferences));
  }, [isViewportReady, docId, foldPrefsKey, foldRegions, preferences]);

  const toggleFoldAt = useCallback((startLineZero: number) => {
    setCollapsedStarts((prev) => {
      const next = new Set(prev);
      if (next.has(startLineZero))
        next.delete(startLineZero);
      else
        next.add(startLineZero);
      return next;
    });
  }, []);

  const ensureLineUnfolded = useCallback(
    (zeroLine: number) => {
      if (collapsedStarts.size === 0)
        return;
      const toOpen: number[] = [];
      for (const r of foldRegions)
        if (collapsedStarts.has(r.start) && zeroLine > r.start && zeroLine <= r.end)
          toOpen.push(r.start);
      if (toOpen.length === 0)
        return;
      setCollapsedStarts((prev) => {
        const next = new Set(prev);
        for (const s of toOpen)
          next.delete(s);
        return next;
      });
    },
    [collapsedStarts, foldRegions]
  );

  useEffect(() => {
    if (activeTabRef.current)
      activeTabRef.current.scrollIntoView({ inline: "nearest", block: "nearest" });
  }, [activeDocId, tabs.length]);

  useEffect(() => {
    const hasCompletions = completions.length > 0;
    if (!showTabMenu && !ctxMenu && !hasCompletions)
      return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (showTabMenu && tabMenuRef.current && !tabMenuRef.current.contains(target))
        setShowTabMenu(false);
      if (ctxMenu && ctxMenuRef.current && !ctxMenuRef.current.contains(target))
        setCtxMenu(null);
      if (
        hasCompletions &&
        !completionMenuRef.current?.contains(target) &&
        !completionDocsRef.current?.contains(target)
      )
        clearCompletions();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setShowTabMenu(false);
        setCtxMenu(null);
        clearCompletions();
      }
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [showTabMenu, ctxMenu, completions.length, clearCompletions]);

  useEffect(() => {
    if (completions.length > 0 && activeCompItemRef.current)
      activeCompItemRef.current.scrollIntoView({ block: "nearest" });
  }, [completions.length, compIndex]);

  useEffect(() => {
    if (completions.length === 0)
      return;
    const item = completions[compIndex];
    if (!item || item.documentation || item.data == null || compIndex in resolvedCompByIdx)
      return;
    const sessionId = completionSessionRef.current;
    const targetIdx = compIndex;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      setResolvingCompIdx(targetIdx);
      lspResolveCompletion(item)
        .then((resolved) => {
          if (cancelled || completionSessionRef.current !== sessionId)
            return;
          setResolvedCompByIdx((prev) => ({ ...prev, [targetIdx]: resolved }));
        })
        .catch(() => {
          if (cancelled || completionSessionRef.current !== sessionId)
            return;
          setResolvedCompByIdx((prev) => ({ ...prev, [targetIdx]: item }));
        })
        .finally(() => {
          if (!cancelled && completionSessionRef.current === sessionId)
            setResolvingCompIdx((cur) => (cur === targetIdx ? null : cur));
        });
    }, 45);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [completions, compIndex, resolvedCompByIdx]);

  const syncScrollMetrics = useCallback(() => {
    const el = scrollRef.current;
    if (!el)
      return;
    setScrollMetrics((prev) =>
      prev.scrollTop === el.scrollTop &&
      prev.scrollLeft === el.scrollLeft &&
      prev.clientHeight === el.clientHeight &&
      prev.clientWidth === el.clientWidth &&
      prev.scrollHeight === el.scrollHeight
        ? prev
        : {
            scrollTop: el.scrollTop,
            scrollLeft: el.scrollLeft,
            clientHeight: el.clientHeight,
            clientWidth: el.clientWidth,
            scrollHeight: el.scrollHeight,
          }
    );
  }, []);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el)
      return;
    syncScrollMetrics();
    const ro = new ResizeObserver(syncScrollMetrics);
    ro.observe(el);
    return () => ro.disconnect();
  }, [docId, viewport?.total_lines, syncScrollMetrics]);

  useEffect(() => {
    return () => {
      if (scrollRafRef.current !== null)
        cancelAnimationFrame(scrollRafRef.current);
      if (autoCompTimerRef.current !== null)
        window.clearTimeout(autoCompTimerRef.current);
    };
  }, []);

  useLayoutEffect(() => {
    if (
      !sheetOrigin ||
      sheetOrigin.key === 0 ||
      sheetOrigin.key === lastAnimKeyRef.current ||
      !isViewportReady
    )
      return;
    const el = sheetWrapRef.current;
    if (!el)
      return;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0)
      return;
    lastAnimKeyRef.current = sheetOrigin.key;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches)
      return;
    const dx = sheetOrigin.x - rect.left;
    const dy = sheetOrigin.y - rect.top;
    const timing: KeyframeAnimationOptions = {
      duration: 320,
      easing: "cubic-bezier(0.22, 1, 0.36, 1)",
      fill: "none",
    };
    const sheetAnim = el.animate(
      [
        {
          transform: `translate(${Math.max(-140, dx * 0.45)}px, ${dy}px) scale(0.22, 0.10)`,
          opacity: 0.15,
        },
        { transform: "translate(0px, 0px) scale(1, 1)", opacity: 1 },
      ],
      timing
    );
    const tabEl = activeTabRef.current;
    const tabAnim = tabEl
      ? tabEl.animate(
          [
            { transform: "translateX(-16px) scale(0.9)", opacity: 0 },
            { transform: "translateX(0px) scale(1)", opacity: 1 },
          ],
          timing
        )
      : null;
    return () => {
      sheetAnim.cancel();
      if (tabAnim)
        tabAnim.cancel();
    };
  }, [sheetOrigin, isViewportReady]);

  useEffect(() => {
    if (docId === null || isMedia) {
      setViewport(null);
      setOutline([]);
      return;
    }
    loadViewport(docId, startLine).catch(() => {});
  }, [docId, isMedia, startLine, refreshSignal, loadViewport]);

  useEffect(() => {
    if (docId === null || targetLine === null)
      return;
    const zeroLine = Math.max(0, targetLine - 1);
    const total = viewport?.total_lines ?? 0;
    const nextStart =
      total > 0 && total <= FULL_LOAD_THRESHOLD ? 0 : Math.max(0, zeroLine - 8);
    setStartLine(nextStart);
    ensureLineUnfolded(zeroLine);
    const displayIdx = origToDisplay.get(zeroLine) ?? zeroLine;
    if (scrollRef.current)
      scrollRef.current.scrollTop = displayIdx * lineHeight;
    onCursorChange(zeroLine + 1, 1);
  }, [docId, targetLine, viewport?.total_lines, lineHeight, onCursorChange, ensureLineUnfolded, origToDisplay]);

  useEffect(() => {
    if (docId === null || viewport?.language !== "java") {
      setOutline([]);
      return;
    }
    getJavaOutline(docId).then(setOutline).catch(() => setOutline([]));
  }, [docId, viewport?.language, viewport?.version]);

  useEffect(() => {
    let active = true;
    const normActive = filePath ? filePath.replace(/\\/g, "/").toLowerCase() : null;
    const unlistenDiag = listen<string>("lsp:diagnostics-updated", (ev) => {
      if (!active || !normActive)
        return;
      const incoming = ev.payload.replace(/\\/g, "/").toLowerCase();
      if (incoming === normActive)
        setDiagSignal((s) => s + 1);
    });
    const unlistenLsp = listen<{ state: string }>("lsp:status-changed", (ev) => {
      if (!active)
        return;
      if (ev.payload?.state === "Running")
        setDiagSignal((s) => s + 1);
    });
    return () => {
      active = false;
      unlistenDiag.then((fn) => fn()).catch(() => {});
      unlistenLsp.then((fn) => fn()).catch(() => {});
    };
  }, [filePath]);

  useEffect(() => {
    if (!filePath || viewport?.language !== "java") {
      setDiagnostics([]);
      onDiagnosticsUpdate([]);
      setInlayHints([]);
      return;
    }
    let cancelled = false;
    lspDiagnostics(filePath)
      .then((diags) => {
        if (!cancelled) {
          setDiagnostics(diags);
          onDiagnosticsUpdate(diags);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setDiagnostics([]);
          onDiagnosticsUpdate([]);
        }
      });

    let hintTimer: number | null = null;
    if (preferences.inlayHints) {
      const sLine = viewport?.start_line ?? 0;
      const eLine = sLine + Math.max(120, viewport?.lines.length ?? 120);
      hintTimer = window.setTimeout(() => {
        lspInlayHints(filePath, sLine, eLine)
          .then((hints) => {
            if (!cancelled)
              setInlayHints(hints);
          })
          .catch(() => {
            if (!cancelled)
              setInlayHints([]);
          });
      }, 450);
    } else
      setInlayHints([]);

    return () => {
      cancelled = true;
      if (hintTimer !== null)
        window.clearTimeout(hintTimer);
    };
  }, [filePath, viewport?.language, viewport?.version, viewport?.start_line, refreshSignal, diagSignal, preferences.inlayHints, onDiagnosticsUpdate]);

  useLayoutEffect(() => {
    const sel = pendingSelRef.current;
    const el = textareaRef.current;
    if (!sel || !el)
      return;
    pendingSelRef.current = null;
    const maxPos = el.value.length;
    const dStart = Math.min(origOffsetToDisplayOffset(localText, sel.start, foldProjection), maxPos);
    const dEnd = Math.min(origOffsetToDisplayOffset(localText, sel.end, foldProjection), maxPos);
    el.setSelectionRange(dStart, dEnd);
    const origPos = offsetToLineCol(localText, Math.min(sel.start, localText.length));
    setCaretPos({ line: origPos.line, col: origPos.col, offset: Math.min(sel.start, localText.length) });
  }, [localText, displayText, foldProjection]);

  const enqueueEdit = useCallback(
    (id: number, task: () => Promise<void>) => {
      inFlightCountRef.current += 1;
      editQueueRef.current = editQueueRef.current
        .then(async () => {
          if (activeDocRef.current !== id)
            return;
          await task();
        })
        .catch(async () => {
          if (activeDocRef.current === id)
            await loadViewport(id, startLineRef.current, true).catch(() => {});
        })
        .finally(() => {
          inFlightCountRef.current = Math.max(0, inFlightCountRef.current - 1);
          if (inFlightCountRef.current === 0 && activeDocRef.current === id) {
            loadViewport(id, startLineRef.current, pendingHistoryCaretRef.current !== null).catch(() => {});
            onDocumentMutated?.(id);
          }
        });
    },
    [loadViewport, onDocumentMutated]
  );

  const queueTextReplacement = useCallback(
    (id: number, nextText: string, selStart: number, selEnd: number, forceBarrier = false) => {
      const prevText = queuedTextRef.current;
      if (prevText === nextText) {
        pendingSelRef.current = { start: selStart, end: selEnd };
        const pos = offsetToLineCol(nextText, selStart);
        setCaretPos({ line: pos.line, col: pos.col, offset: selStart });
        return;
      }
      const delta = computeMinimalEdit(prevText, nextText);
      const baseLine = startLineRef.current;
      queuedTextRef.current = nextText;
      pendingSelRef.current = { start: selStart, end: selEnd };
      setLocalText(nextText);

      enqueueEdit(id, async () => {
        const nextVer = await applyUserEdit({
          docId: id,
          startLine: baseLine + delta.startLine,
          startCol: delta.startCol,
          endLine: baseLine + delta.endLine,
          endCol: delta.endCol,
          replacement: delta.replacement,
          expectedVersion: versionRef.current,
          forceBarrier,
        });
        versionRef.current = nextVer;
      });
    },
    [enqueueEdit]
  );

  const handleUndo = useCallback(() => {
    if (docId === null)
      return;
    enqueueEdit(docId, async () => {
      const res = await undoDocument(docId).catch(() => null);
      if (!res)
        return;
      versionRef.current = res.version;
      pendingHistoryCaretRef.current = { line: res.caret_line, col: res.caret_col };
    });
  }, [docId, enqueueEdit]);

  const handleRedo = useCallback(() => {
    if (docId === null)
      return;
    enqueueEdit(docId, async () => {
      const res = await redoDocument(docId).catch(() => null);
      if (!res)
        return;
      versionRef.current = res.version;
      pendingHistoryCaretRef.current = { line: res.caret_line, col: res.caret_col };
    });
  }, [docId, enqueueEdit]);

  const applyMutation = useCallback(
    (mut: TextMutationResult | null) => {
      if (!mut || docId === null)
        return false;
      queueTextReplacement(docId, mut.text, mut.selStart, mut.selEnd, true);
      return true;
    },
    [docId, queueTextReplacement]
  );

  const applyLspEditsList = useCallback(
    async (id: number, edits: Array<{ range: { start: { line: number; character: number }; end: { line: number; character: number } }; new_text: string }>) => {
      if (edits.length === 0)
        return;
      const sorted = [...edits].sort((a, b) =>
        a.range.start.line !== b.range.start.line
          ? b.range.start.line - a.range.start.line
          : b.range.start.character - a.range.start.character
      );
      for (const ed of sorted)
        await applyUserEdit({
          docId: id,
          startLine: ed.range.start.line,
          startCol: ed.range.start.character,
          endLine: ed.range.end.line,
          endCol: ed.range.end.character,
          replacement: ed.new_text,
        });
    },
    []
  );

  const handleOrganizeImports = useCallback(async () => {
    if (docId === null || !filePath || viewport?.language !== "java")
      return;
    await editQueueRef.current;
    const we = await lspOrganizeImports(filePath).catch(() => null);
    if (!we)
      return;
    for (const [, edits] of we.changes)
      await applyLspEditsList(docId, edits);
    await loadViewport(docId, startLineRef.current, true);
    onDocumentMutated?.(docId);
  }, [docId, filePath, viewport?.language, applyLspEditsList, loadViewport, onDocumentMutated]);

  const handleFormatJson = useCallback(async () => {
    if (docId === null || !viewport)
      return;
    await editQueueRef.current;
    await formatJsonDocument(docId);
    await loadViewport(docId, startLineRef.current, true);
    onDocumentMutated?.(docId);
  }, [docId, viewport, loadViewport, onDocumentMutated]);

  const handleFormatDocument = useCallback(() => {
    if (docId === null || !viewport || !textareaRef.current)
      return;
    const el = textareaRef.current;
    const formatted = formatCodeTextOrSelection(
      localText,
      el.selectionStart,
      el.selectionEnd,
      viewport.language,
      tabUnit,
      preferences.tabSize
    );
    applyMutation(formatted);
  }, [docId, viewport, localText, tabUnit, preferences.tabSize, applyMutation]);

  const handleSaveDocument = useCallback(async () => {
    if (docId === null || !viewport)
      return;
    await editQueueRef.current;
    if (filePath && viewport.language === "java" && preferences.organizeImportsOnSave) {
      const we = await lspOrganizeImports(filePath).catch(() => null);
      if (we)
        for (const [, edits] of we.changes)
          await applyLspEditsList(docId, edits);
    }
    if (preferences.formatOnSave) {
      if (viewport.language === "json")
        await formatJsonDocument(docId).catch(() => {});
      else {
        const formatted = formatCodeTextOrSelection(
          queuedTextRef.current,
          0,
          0,
          viewport.language,
          tabUnit,
          preferences.tabSize
        );
        if (formatted.text !== queuedTextRef.current)
          await queueTextReplacement(docId, formatted.text, 0, 0);
        await editQueueRef.current;
      }
    }
    await saveFile(docId).catch(() => {});
    await loadViewport(docId, startLineRef.current, true);
    onDocumentMutated?.(docId);
  }, [docId, viewport, filePath, preferences.organizeImportsOnSave, preferences.formatOnSave, applyLspEditsList, loadViewport, onDocumentMutated]);

  const triggerCompletionAt = useCallback(
    async (lineZero: number, colZero: number) => {
      if (!filePath || !viewport)
        return;
      await editQueueRef.current;
      const items = await lspCompletion(filePath, lineZero, colZero).catch(() => []);
      const snapshot = queuedTextRef.current;
      const localLine = Math.max(0, lineZero - viewport.start_line);
      const caretOff = lineColToOffset(snapshot, localLine, colZero);
      const before = snapshot.slice(Math.max(0, caretOff - 48), caretOff);
      const isDot = /\.\s*$/.test(before);
      const prefix = isDot ? "" : (before.match(/[A-Za-z_$][\w$]*$/)?.[0] ?? "");
      let filtered = items;
      if (prefix) {
        const lower = prefix.toLowerCase();
        const starts: CompletionItem[] = [];
        const contains: CompletionItem[] = [];
        for (const it of items) {
          const cand = (it.filter_text || it.label).toLowerCase();
          if (cand.startsWith(lower))
            starts.push(it);
          else if (cand.includes(lower))
            contains.push(it);
        }
        filtered = [...starts, ...contains];
      }
      completionSessionRef.current += 1;
      setCompletions(filtered.slice(0, 20));
      setCompIndex(0);
      setResolvedCompByIdx({});
      setResolvingCompIdx(null);
    },
    [filePath, viewport]
  );

  const handleInsertCompletion = useCallback(
    async (item: CompletionItem) => {
      if (docId === null || !viewport || !textareaRef.current)
        return;

      const el = textareaRef.current;
      const curStart = el.selectionStart;
      const curEnd = el.selectionEnd;

      let nextText = localText;
      let nextPos = curStart;

      if (item.text_edit) {
        const teStart = lineColToOffset(
          localText,
          Math.max(0, item.text_edit.range.start.line - viewport.start_line),
          item.text_edit.range.start.character
        );
        const teEnd = lineColToOffset(
          localText,
          Math.max(0, item.text_edit.range.end.line - viewport.start_line),
          item.text_edit.range.end.character
        );
        nextText = `${localText.slice(0, teStart)}${item.text_edit.new_text}${localText.slice(teEnd)}`;
        nextPos = teStart + item.text_edit.new_text.length;
      } else {
        const insertText = item.insert_text ?? item.label;
        nextText = `${localText.slice(0, curStart)}${insertText}${localText.slice(curEnd)}`;
        nextPos = curStart + insertText.length;
      }

      clearCompletions();
      queueTextReplacement(docId, nextText, nextPos, nextPos, true);

      if (preferences.autoImportOnCompletion && item.additional_text_edits?.length) {
        let importShift = 0;
        for (const ed of item.additional_text_edits) {
          const edStart = lineColToOffset(
            nextText,
            Math.max(0, ed.range.start.line - viewport.start_line),
            ed.range.start.character
          );
          const edEnd = lineColToOffset(
            nextText,
            Math.max(0, ed.range.end.line - viewport.start_line),
            ed.range.end.character
          );
          if (edEnd <= nextPos)
            importShift += ed.new_text.length - (edEnd - edStart);
        }
        await editQueueRef.current;
        await applyLspEditsList(docId, item.additional_text_edits);
        const shiftedPos = Math.max(0, nextPos + importShift);
        pendingSelRef.current = { start: shiftedPos, end: shiftedPos };
        await loadViewport(docId, startLineRef.current, true);
        onDocumentMutated?.(docId);
      }

      textareaRef.current?.focus();
    },
    [docId, viewport, localText, preferences.autoImportOnCompletion, clearCompletions, queueTextReplacement, applyLspEditsList, loadViewport, onDocumentMutated]
  );

  const handleScroll = (e: React.UIEvent<HTMLDivElement>) => {
    if (scrollRafRef.current === null)
      scrollRafRef.current = requestAnimationFrame(() => {
        scrollRafRef.current = null;
        syncScrollMetrics();
      });
    if (viewport && viewport.total_lines <= FULL_LOAD_THRESHOLD)
      return;
    const top = e.currentTarget.scrollTop;
    const nextStart = Math.max(0, Math.floor(top / lineHeight));
    if (nextStart !== startLine)
      setStartLine(nextStart);
  };

  const handleTabsWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
      e.currentTarget.scrollLeft += e.deltaY;
      e.preventDefault();
    }
  };

  const handleChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    if (docId === null || !viewport || viewport.read_only)
      return;
    const nextDisplayText = e.target.value;
    const dSelStart = e.target.selectionStart ?? nextDisplayText.length;
    const dSelEnd = e.target.selectionEnd ?? dSelStart;
    let nextText = nextDisplayText;
    let selStart = dSelStart;
    let selEnd = dSelEnd;
    if (collapsedStarts.size > 0 && visibleRows.length !== rawLinesText.length) {
      const recon = reconstructFullText(nextDisplayText, visibleRows, rawLinesText);
      nextText = recon.text;
      selStart = displayOffsetToOrigOffset(nextDisplayText, dSelStart, recon.displayToOrigLine, nextText);
      selEnd = displayOffsetToOrigOffset(nextDisplayText, dSelEnd, recon.displayToOrigLine, nextText);
    }
    smartSelHistoryRef.current = [];
    queueTextReplacement(docId, nextText, selStart, selEnd);

    if (autoCompTimerRef.current !== null)
      window.clearTimeout(autoCompTimerRef.current);

    if (preferences.autoComplete && viewport.language === "java" && filePath) {
      const charBefore = nextText[selStart - 1] ?? "";
      const identMatch = nextText.slice(Math.max(0, selStart - 24), selStart).match(/[A-Za-z_$][\w$]*$/);
      if (charBefore === "." || (identMatch && identMatch[0].length >= 2)) {
        const pos = offsetToLineCol(nextText, selStart);
        autoCompTimerRef.current = window.setTimeout(() => {
          triggerCompletionAt(viewport.start_line + pos.line, pos.col).catch(() => {});
        }, preferences.autoCompleteDelayMs);
      } else if (completions.length > 0 && (!identMatch || identMatch[0].length === 0))
        clearCompletions();
    }
  };

  const handleKeyDown = async (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (docId === null || !viewport)
      return;

    const el = e.currentTarget;
    const dSelStart = el.selectionStart;
    const dSelEnd = el.selectionEnd;
    const dispToOrigLines = visibleRows.map((r) => r.origIdx);
    const selStart =
      collapsedStarts.size > 0
        ? displayOffsetToOrigOffset(displayText, dSelStart, dispToOrigLines, localText)
        : dSelStart;
    const selEnd =
      collapsedStarts.size > 0
        ? displayOffsetToOrigOffset(displayText, dSelEnd, dispToOrigLines, localText)
        : dSelEnd;

    if (preferences.codeFolding && e.ctrlKey && e.shiftKey && (e.key === "[" || e.key === "{")) {
      e.preventDefault();
      const target = findFoldTargetForLine(foldRegions, caretPos.line, collapsedStarts, true);
      if (target !== null)
        toggleFoldAt(target);
      return;
    }

    if (preferences.codeFolding && e.ctrlKey && e.shiftKey && (e.key === "]" || e.key === "}")) {
      e.preventDefault();
      const target = findFoldTargetForLine(foldRegions, caretPos.line, collapsedStarts, false);
      if (target !== null)
        toggleFoldAt(target);
      return;
    }

    if (completions.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setCompIndex((i) => (i + 1) % completions.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setCompIndex((i) => (i - 1 + completions.length) % completions.length);
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        const chosen = resolvedCompByIdx[compIndex] ?? completions[compIndex] ?? completions[0];
        if (chosen)
          await handleInsertCompletion(chosen);
        return;
      }
    }

    if (e.ctrlKey && e.key.toLowerCase() === "s") {
      e.preventDefault();
      if (!viewport.read_only)
        await handleSaveDocument();
      return;
    }

    if (e.ctrlKey && e.key.toLowerCase() === "z" && !e.shiftKey) {
      e.preventDefault();
      if (!viewport.read_only)
        handleUndo();
      return;
    }

    if (
      (e.ctrlKey && e.key.toLowerCase() === "y") ||
      (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === "z")
    ) {
      e.preventDefault();
      if (!viewport.read_only)
        handleRedo();
      return;
    }

    if (e.key === "Escape") {
      clearCompletions();
      setHoverText(null);
      setCodeActions([]);
      setCtxMenu(null);
      return;
    }

    if (e.ctrlKey && e.key === " " && filePath) {
      if (viewport.read_only)
        return;
      e.preventDefault();
      const pos = offsetToLineCol(localText, selStart);
      await triggerCompletionAt(viewport.start_line + pos.line, pos.col);
      return;
    }

    if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === "o" && filePath) {
      e.preventDefault();
      if (!viewport.read_only)
        await handleOrganizeImports();
      return;
    }

    if (e.ctrlKey && e.key.toLowerCase() === "k" && filePath) {
      e.preventDefault();
      await editQueueRef.current;
      const pos = offsetToLineCol(localText, selStart);
      const info = await lspHover(filePath, viewport.start_line + pos.line, pos.col).catch(
        () => null
      );
      setHoverText(info?.contents ?? "No type info (ensure JDT.LS is running).");
      return;
    }

    if (e.key === "F12" && !e.shiftKey && filePath) {
      e.preventDefault();
      await editQueueRef.current;
      const pos = offsetToLineCol(localText, selStart);
      const loc = await lspGotoDefinition(
        filePath,
        viewport.start_line + pos.line,
        pos.col
      ).catch(() => null);
      if (loc)
        onNavigateLocation(loc.path, loc.range.start.line + 1);
      return;
    }

    if (e.key === "F12" && e.shiftKey && filePath) {
      e.preventDefault();
      await editQueueRef.current;
      const pos = offsetToLineCol(localText, selStart);
      const refs = await lspFindReferences(
        filePath,
        viewport.start_line + pos.line,
        pos.col
      ).catch(() => []);
      onShowReferences(refs);
      return;
    }

    if (e.ctrlKey && e.key === "." && filePath) {
      e.preventDefault();
      if (viewport.read_only)
        return;
      await editQueueRef.current;
      const pos = offsetToLineCol(localText, selStart);
      const line = viewport.start_line + pos.line;
      const actions = await lspCodeActions(filePath, {
        start: { line, character: pos.col },
        end: { line, character: pos.col },
      }).catch(() => []);
      setCodeActions(actions.slice(0, 10));
      return;
    }

    if (e.shiftKey && e.altKey && e.key.toLowerCase() === "f") {
      e.preventDefault();
      if (!viewport.read_only)
        handleFormatDocument();
      return;
    }

    // Multi-line Ctrl+Arrow selection/navigation across line breaks
    if (e.ctrlKey && !e.altKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
      e.preventDefault();
      const anchor = el.selectionDirection === "backward" ? dSelEnd : dSelStart;
      const focus = el.selectionDirection === "backward" ? dSelStart : dSelEnd;
      const curPos = offsetToLineCol(displayText, focus);
      const targetLineIdx = e.key === "ArrowUp"
        ? Math.max(0, curPos.line - 1)
        : Math.min(displayLines.length - 1, curPos.line + 1);
      const nextOffset = lineColToOffset(displayText, targetLineIdx, curPos.col);
      if (e.shiftKey) {
        const s = Math.min(anchor, nextOffset);
        const end = Math.max(anchor, nextOffset);
        el.setSelectionRange(s, end, nextOffset < anchor ? "backward" : "forward");
      } else
        el.setSelectionRange(nextOffset, nextOffset);
      const nextDispPos = offsetToLineCol(displayText, nextOffset);
      const origLine = visibleRows[nextDispPos.line]?.origIdx ?? nextDispPos.line;
      const origOff = lineColToOffset(localText, origLine, nextDispPos.col);
      setCaretPos({ line: origLine, col: nextDispPos.col, offset: origOff });
      onCursorChange(viewport.start_line + origLine + 1, nextDispPos.col + 1);
      return;
    }

    // QoL: Smart Selection (Ctrl+W / Ctrl+Shift+W) works in read-only too
    if (e.ctrlKey && e.key.toLowerCase() === "w") {
      e.preventDefault();
      if (e.shiftKey) {
        const prev = smartSelHistoryRef.current.pop();
        if (prev)
          el.setSelectionRange(
            origOffsetToDisplayOffset(localText, prev.start, foldProjection),
            origOffsetToDisplayOffset(localText, prev.end, foldProjection)
          );
      } else {
        smartSelHistoryRef.current.push({ start: selStart, end: selEnd });
        const next = expandSmartSelection(localText, selStart, selEnd);
        el.setSelectionRange(
          origOffsetToDisplayOffset(localText, next.start, foldProjection),
          origOffsetToDisplayOffset(localText, next.end, foldProjection)
        );
      }
      return;
    }

    if (viewport.read_only)
      return;

    // QoL: Toggle line comment (Ctrl+/)
    if (e.ctrlKey && !e.shiftKey && (e.key === "/" || e.code === "Slash")) {
      e.preventDefault();
      applyMutation(toggleLineComments(localText, selStart, selEnd));
      return;
    }

    // QoL: Toggle block comment (Ctrl+Shift+/ or Alt+Shift+A)
    if (
      (e.ctrlKey && e.shiftKey && (e.key === "/" || e.key === "?" || e.code === "Slash")) ||
      (e.altKey && e.shiftKey && e.key.toLowerCase() === "a")
    ) {
      e.preventDefault();
      applyMutation(toggleBlockComment(localText, selStart, selEnd));
      return;
    }

    // QoL: Quick Javadoc (Ctrl+Shift+D)
    if (preferences.autoJavadoc && e.ctrlKey && e.shiftKey && e.key.toLowerCase() === "d") {
      e.preventDefault();
      applyMutation(tryGenerateJavadoc(localText, selStart, false));
      return;
    }

    // QoL: Duplicate line/selection (Ctrl+D)
    if (e.ctrlKey && !e.shiftKey && e.key.toLowerCase() === "d") {
      e.preventDefault();
      applyMutation(duplicateLines(localText, selStart, selEnd));
      return;
    }

    // QoL: Move line up/down (Alt+ArrowUp / Alt+ArrowDown)
    if (e.altKey && !e.ctrlKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
      e.preventDefault();
      applyMutation(moveLines(localText, selStart, selEnd, e.key === "ArrowUp" ? -1 : 1));
      return;
    }

    // QoL: Smart Selection (Ctrl+W / Ctrl+Shift+W)
    if (e.ctrlKey && e.key.toLowerCase() === "w") {
      e.preventDefault();
      if (e.shiftKey) {
        const prev = smartSelHistoryRef.current.pop();
        if (prev)
          el.setSelectionRange(
            origOffsetToDisplayOffset(localText, prev.start, foldProjection),
            origOffsetToDisplayOffset(localText, prev.end, foldProjection)
          );
      } else {
        smartSelHistoryRef.current.push({ start: selStart, end: selEnd });
        const next = expandSmartSelection(localText, selStart, selEnd);
        el.setSelectionRange(
          origOffsetToDisplayOffset(localText, next.start, foldProjection),
          origOffsetToDisplayOffset(localText, next.end, foldProjection)
        );
      }
      return;
    }

    // QoL: Shift+Tab unindent
    if (e.key === "Tab" && e.shiftKey) {
      e.preventDefault();
      applyMutation(unindentSelection(localText, selStart, selEnd, preferences.tabSize));
      return;
    }

    // QoL: Postfix completion + Tab indent
    if (e.key === "Tab" && !e.shiftKey) {
      e.preventDefault();
      if (preferences.postfixCompletion && viewport.language === "java" && selStart === selEnd)
        if (applyMutation(tryExpandPostfix(localText, selStart, tabUnit)))
          return;
      const nextText = `${localText.slice(0, selStart)}${tabUnit}${localText.slice(selEnd)}`;
      queueTextReplacement(docId, nextText, selStart + tabUnit.length, selStart + tabUnit.length);
      return;
    }

    // QoL: Enter -> Javadoc on /** or Smart Auto-Indent
    if (e.key === "Enter" && !e.ctrlKey && !e.altKey) {
      if (preferences.autoJavadoc && viewport.language === "java" && selStart === selEnd)
        if (applyMutation(tryGenerateJavadoc(localText, selStart, true))) {
          e.preventDefault();
          return;
        }
      if (preferences.autoIndent) {
        e.preventDefault();
        applyMutation(computeAutoIndentEnter(localText, selStart, selEnd, tabUnit));
        return;
      }
    }

    // QoL: Backspace empty pair
    if (preferences.autoClosePairs && e.key === "Backspace")
      if (applyMutation(tryBackspaceEmptyPair(localText, selStart, selEnd))) {
        e.preventDefault();
        return;
      }

    // QoL: Smart Backspace for leading indentation spaces
    if (e.key === "Backspace" && !e.ctrlKey && !e.altKey && !e.metaKey)
      if (applyMutation(tryBackspaceIndent(localText, selStart, selEnd, preferences.tabSize))) {
        e.preventDefault();
        return;
      }

    // QoL: Auto-close pairs
    if (preferences.autoClosePairs && !e.ctrlKey && !e.altKey && !e.metaKey && e.key.length === 1)
      if (applyMutation(tryAutoPairKey(e.key, localText, selStart, selEnd)))
        e.preventDefault();
  };

  const updateCursor = (e: React.SyntheticEvent<HTMLTextAreaElement>) => {
    if (!viewport)
      return;
    const dOffset = e.currentTarget.selectionStart;
    const dPos = offsetToLineCol(displayText, dOffset);
    const origLine = visibleRows[dPos.line]?.origIdx ?? dPos.line;
    const origOffset = lineColToOffset(localText, origLine, dPos.col);
    setCaretPos({ line: origLine, col: dPos.col, offset: origOffset });
    onCursorChange(viewport.start_line + origLine + 1, dPos.col + 1);
  };

  const handleApplyCodeAction = async (action: CodeActionItem) => {
    if (docId === null || !viewport || !action.edit) {
      setCodeActions([]);
      return;
    }
    await editQueueRef.current;
    for (const [, edits] of action.edit.changes)
      await applyLspEditsList(docId, edits);
    setCodeActions([]);
    await loadViewport(docId, startLineRef.current, true);
    onDocumentMutated?.(docId);
  };

  const indentColsPerLine = useMemo(() => {
    if (!preferences.indentGuides)
      return [];
    const tabW = preferences.tabSize;
    const rawIndents = rawLinesText.map((line) => {
      if (line.trim().length === 0)
        return -1;
      let cols = 0;
      for (let i = 0; i < line.length; i++) {
        if (line[i] === " ")
          cols++;
        else if (line[i] === "\t")
          cols += tabW;
        else
          break;
      }
      return cols;
    });

    const nextNonEmpty = new Array<number>(rawIndents.length).fill(0);
    let last = 0;
    for (let i = rawIndents.length - 1; i >= 0; i--) {
      if (rawIndents[i] >= 0)
        last = rawIndents[i];
      nextNonEmpty[i] = last;
    }

    let prev = 0;
    return rawIndents.map((val, i) => {
      if (val >= 0) {
        prev = val;
        return val;
      }
      return Math.min(prev, nextNonEmpty[i]);
    });
  }, [preferences.indentGuides, preferences.tabSize, rawLinesText]);

  const rainbowDepths = useMemo(
    () => (preferences.rainbowBrackets ? computeRainbowBracketDepths(rawLinesText) : new Map()),
    [preferences.rainbowBrackets, rawLinesText]
  );

  const matchingBracketCoords = useMemo(() => {
    const map = new Map<number, Set<number>>();
    if (!preferences.highlightMatchingBrackets)
      return map;
    const pair = findMatchingBracket(localText, caretPos.offset);
    if (!pair)
      return map;
    for (const off of [pair.open, pair.close]) {
      const pos = offsetToLineCol(localText, off);
      if (!map.has(pos.line))
        map.set(pos.line, new Set());
      map.get(pos.line)!.add(pos.col);
    }
    return map;
  }, [preferences.highlightMatchingBrackets, localText, caretPos.offset]);

  const occMap = useMemo(() => {
    const map = new Map<number, Array<{ startCol: number; endCol: number }>>();
    if (!preferences.highlightOccurrences)
      return map;
    const occ = findWordOccurrences(rawLinesText, caretPos.line, caretPos.col);
    if (!occ)
      return map;
    for (const r of occ.ranges) {
      if (!map.has(r.line))
        map.set(r.line, []);
      map.get(r.line)!.push({ startCol: r.startCol, endCol: r.endCol });
    }
    return map;
  }, [preferences.highlightOccurrences, rawLinesText, caretPos.line, caretPos.col]);

  const diagByLine = useMemo(() => {
    const map = new Map<number, LspDiagnostic[]>();
    for (const d of diagnostics) {
      const ln = d.range.start.line;
      if (!map.has(ln))
        map.set(ln, []);
      map.get(ln)!.push(d);
    }
    return map;
  }, [diagnostics]);

  const inlayByLine = useMemo(() => {
    const map = new Map<number, InlayHintItem[]>();
    for (const h of inlayHints) {
      const ln = h.position.line;
      if (!map.has(ln))
        map.set(ln, []);
      map.get(ln)!.push(h);
    }
    return map;
  }, [inlayHints]);

  // Sticky Scroll & Breadcrumbs context from outline + scroll/caret
  const topDisplayIdx = Math.min(
    Math.max(0, visibleRows.length - 1),
    Math.floor(scrollMetrics.scrollTop / lineHeight)
  );
  const topOrigIdx = visibleRows[topDisplayIdx]?.origIdx ?? topDisplayIdx;
  const topVisibleOneBased = (viewport?.start_line ?? 0) + topOrigIdx + 1;
  const stickySymbols = useMemo(() => {
    if (!preferences.stickyScroll || outline.length === 0)
      return [];
    const list: AstSymbol[] = [];
    for (const cls of outline) {
      if (cls.start_line <= topVisibleOneBased && cls.end_line >= topVisibleOneBased) {
        list.push(cls);
        for (const ch of cls.children)
          if (ch.start_line <= topVisibleOneBased && ch.end_line >= topVisibleOneBased) {
            list.push(ch);
            break;
          }
        break;
      }
    }
    return list;
  }, [preferences.stickyScroll, outline, topVisibleOneBased]);

  const breadcrumbSymbols = useMemo(() => {
    if (!preferences.breadcrumbs || outline.length === 0)
      return [];
    const curOneBased = (viewport?.start_line ?? 0) + caretPos.line + 1;
    const list: AstSymbol[] = [];
    for (const cls of outline)
      if (cls.start_line <= curOneBased && cls.end_line >= curOneBased) {
        list.push(cls);
        for (const ch of cls.children)
          if (ch.start_line <= curOneBased && ch.end_line >= curOneBased) {
            list.push(ch);
            break;
          }
        break;
      }
    return list;
  }, [preferences.breadcrumbs, outline, viewport?.start_line, caretPos.line]);

  const pinnedTabs = useMemo(() => tabs.filter((tab) => tab.pinned), [tabs]);
  const unpinnedTabs = useMemo(() => tabs.filter((tab) => !tab.pinned), [tabs]);

  const handleMinimapScrollTo = useCallback((top: number) => {
    if (scrollRef.current)
      scrollRef.current.scrollTop = top;
  }, []);

  const jumpToLine = useCallback(
    (lineOneBased: number) => {
      if (!viewport)
        return;
      const zeroLine = Math.max(0, lineOneBased - 1);
      const nextStart =
        viewport.total_lines <= FULL_LOAD_THRESHOLD ? 0 : Math.max(0, zeroLine - 4);
      setStartLine(nextStart);
      ensureLineUnfolded(zeroLine);
      const dispLine = origToDisplay.get(zeroLine) ?? zeroLine;
      if (scrollRef.current)
        scrollRef.current.scrollTop = dispLine * lineHeight;
    },
    [viewport, lineHeight, ensureLineUnfolded, origToDisplay]
  );

  const completionLayout = useMemo(() => {
    if (completions.length === 0 || !viewport)
      return null;
    const containerW = Math.max(260, scrollMetrics.clientWidth);
    const containerH = Math.max(180, scrollMetrics.clientHeight);
    const minimapGuard = preferences.showMinimap ? 96 : 12;
    const usableRight = Math.max(230, containerW - minimapGuard);
    const menuWidth = Math.round(Math.max(210, Math.min(288, containerW * 0.34, usableRight - 16)));
    const menuMaxHeight = Math.round(Math.max(116, Math.min(228, containerH * 0.42)));
    const docsWidth = Math.round(Math.max(220, Math.min(324, containerW * 0.36, usableRight - 16)));
    const gutterW = gutterRef.current?.offsetWidth ?? 52;
    const consoleFont = textareaRef.current ? getComputedStyle(textareaRef.current).fontFamily : undefined;
    const charW = measureConsoleCharWidth(preferences.fontSize, consoleFont);

    const displayCaretLine = origToDisplay.get(caretPos.line) ?? caretPos.line;
    const caretTopY = (viewport.start_line + displayCaretLine) * lineHeight - scrollMetrics.scrollTop;
    const caretBottomY = caretTopY + lineHeight;
    const caretLeftX = gutterW + 12 + caretPos.col * charW - scrollMetrics.scrollLeft;

    const menuLeft = Math.round(Math.max(10, Math.min(caretLeftX, usableRight - menuWidth)));
    const estMenuH = Math.min(menuMaxHeight, completions.length * 26 + 8);
    const spaceBelow = containerH - caretBottomY - 8;
    const spaceAbove = caretTopY - 8;
    const placeAbove = spaceBelow < estMenuH && spaceAbove > spaceBelow;
    const menuTop = placeAbove
      ? Math.round(Math.max(6, caretTopY - 4 - Math.min(estMenuH, spaceAbove)))
      : Math.round(Math.max(6, Math.min(caretBottomY + 4, containerH - 64)));

    const gap = 8;
    const canPlaceRight = menuLeft + menuWidth + gap + docsWidth <= usableRight;
    const canPlaceLeft = menuLeft - gap - docsWidth >= 10;

    let docsLeft = menuLeft;
    let docsTop = menuTop;
    let docsW = docsWidth;
    let docsMaxH = Math.round(Math.max(110, Math.min(260, containerH - menuTop - 8)));

    if (canPlaceRight)
      docsLeft = menuLeft + menuWidth + gap;
    else if (canPlaceLeft)
      docsLeft = menuLeft - gap - docsWidth;
    else {
      docsW = menuWidth;
      if (!placeAbove && containerH - (menuTop + estMenuH + gap) >= 90) {
        docsTop = menuTop + estMenuH + gap;
        docsMaxH = Math.round(Math.min(180, containerH - docsTop - 8));
      } else {
        const availAbove = Math.max(76, menuTop - gap - 6);
        docsMaxH = Math.round(Math.min(180, availAbove));
        docsTop = Math.max(6, menuTop - gap - docsMaxH);
      }
    }

    return {
      menuTop,
      menuLeft,
      menuWidth,
      menuMaxHeight,
      docsTop,
      docsLeft,
      docsWidth: docsW,
      docsMaxHeight: docsMaxH,
    };
  }, [
    completions.length,
    viewport,
    scrollMetrics,
    preferences.showMinimap,
    preferences.fontSize,
    caretPos.line,
    caretPos.col,
    lineHeight,
  ]);

  const agentLineSet = useMemo(() => {
    const set = new Set<number>();
    for (const m of authorMarks) {
      if (m.author !== "Agent")
        continue;
      for (let ln = m.start_line; ln <= m.end_line; ln++)
        set.add(ln);
    }
    return set;
  }, [authorMarks]);

  if (docId === null || (!isMedia && !viewport))
    return (
      <div className="editor-empty" onClick={onFocusPane}>
        Select a Java or config file from the project tree.
      </div>
    );

  const visibleLineCount = viewport
    ? viewport.total_lines <= FULL_LOAD_THRESHOLD
      ? visibleRows.length
      : Math.max(viewport.total_lines - (renderLines.length - visibleRows.length), visibleRows.length)
    : 0;
  const totalHeight = Math.max(visibleLineCount * lineHeight, 300);
  const topOffset = (viewport?.start_line ?? 0) * lineHeight;

  const docPending = pendingEdits.filter((p) => p.doc_id === docId);

  const editorFontStyle = {
    "--editor-font-size": `${preferences.fontSize}px`,
    "--editor-line-height": `${lineHeight}px`,
    "--editor-tab-size": String(preferences.tabSize),
  } as React.CSSProperties;

  const activeCompletion =
    completions.length > 0 ? resolvedCompByIdx[compIndex] ?? completions[compIndex] ?? null : null;
  const activeCompletionKind = activeCompletion ? getCompletionKindMeta(activeCompletion.kind) : null;
  const isResolvingDocs =
    completions.length > 0 && resolvingCompIdx === compIndex && !activeCompletion?.documentation;

  const renderTabItem = (tab: EditorTab, isPinnedRow: boolean) => {
    const isActive = tab.docId === activeDocId;
    return (
      <div
        key={tab.docId}
        ref={isActive ? activeTabRef : undefined}
        className={`editor-tab ${isActive ? "active" : ""} ${isPinnedRow ? "pinned" : ""}`}
        onClick={() => onSelectTab(tab.docId)}
        onMouseDown={(e) => {
          if (e.button === 1 && !tab.pinned) {
            e.preventDefault();
            onCloseTab(tab.docId);
          }
        }}
        title={tab.path}
        role="tab"
        aria-selected={isActive}
      >
        <TabFileIcon name={tab.name} />
        <span className="editor-tab-name">{tab.name}</span>
        {tab.readOnly && (
          <svg
            className="editor-tab-lock"
            width="10"
            height="10"
            viewBox="0 0 16 16"
            fill="none"
            aria-hidden="true"
          >
            <rect x="3" y="7.5" width="10" height="6.5" rx="1.5" stroke="currentColor" strokeWidth="1.4" />
            <path d="M5 7.5V5.2C5 3.4 6.3 2 8 2C9.7 2 11 3.4 11 5.2V7.5" stroke="currentColor" strokeWidth="1.4" />
          </svg>
        )}
        {tab.dirty && <span className="editor-tab-dirty" title="Unsaved changes" />}
        <button
          type="button"
          className={`editor-tab-pin ${tab.pinned ? "is-pinned" : ""}`}
          onClick={(e) => {
            e.stopPropagation();
            onTogglePinTab(tab.docId);
          }}
          title={tab.pinned ? "Unpin tab" : "Pin tab"}
          aria-label={tab.pinned ? "Unpin tab" : "Pin tab"}
        >
          <PinIcon pinned={tab.pinned} />
        </button>
        {!tab.pinned && (
          <button
            type="button"
            className="editor-tab-close"
            onClick={(e) => {
              e.stopPropagation();
              onCloseTab(tab.docId);
            }}
            title="Close tab"
            aria-label="Close tab"
          >
            <CloseIcon />
          </button>
        )}
      </div>
    );
  };

  const hasPinned = pinnedTabs.length > 0;
  const hasUnpinned = unpinnedTabs.length > 0;
  const isSolePinnedRow = hasPinned && !hasUnpinned;
  const isActivePinned = pinnedTabs.some((tab) => tab.docId === activeDocId);

  const renderTabControls = () => (
    <div className="editor-tabs-controls">
      {tabs.length > 0 && (
        <div className="editor-tabs-overflow-wrap" ref={tabMenuRef}>
          <button
            type="button"
            className={`editor-tabs-overflow-btn ${showTabMenu ? "active" : ""}`}
            onClick={() => setShowTabMenu((v) => !v)}
            title="Open tabs list"
            aria-label="Open tabs list"
            aria-expanded={showTabMenu}
          >
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path
                d="M4 6L8 10L12 6"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
            {tabs.length > 1 && <span className="editor-tabs-count">{tabs.length}</span>}
          </button>
          {showTabMenu && (
            <div className="editor-tabs-popover" role="menu">
              <div className="editor-tabs-popover-header">Open tabs ({tabs.length})</div>
              <div
                className="editor-tabs-popover-list"
                onMouseMove={(e) => updateScrollbarHot(e, 14)}
                onMouseLeave={clearScrollbarHot}
              >
                {[...pinnedTabs, ...unpinnedTabs].map((tab) => {
                  const isActive = tab.docId === activeDocId;
                  return (
                    <div
                      key={tab.docId}
                      className={`editor-tabs-popover-item ${isActive ? "active" : ""}`}
                      onClick={() => {
                        onSelectTab(tab.docId);
                        setShowTabMenu(false);
                      }}
                    >
                      <TabFileIcon name={tab.name} />
                      <div className="editor-tabs-popover-meta">
                        <span className="editor-tabs-popover-name">
                          {tab.name}
                          {tab.dirty && <span className="editor-tab-dirty inline" />}
                        </span>
                        <span className="editor-tabs-popover-path">
                          {shortParentHint(tab.path)}
                        </span>
                      </div>
                      <button
                        type="button"
                        className={`editor-tab-pin ${tab.pinned ? "is-pinned" : ""}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          onTogglePinTab(tab.docId);
                        }}
                        title={tab.pinned ? "Unpin tab" : "Pin tab"}
                      >
                        <PinIcon pinned={tab.pinned} />
                      </button>
                      {!tab.pinned && (
                        <button
                          type="button"
                          className="editor-tab-close"
                          onClick={(e) => {
                            e.stopPropagation();
                            onCloseTab(tab.docId);
                          }}
                          title="Close tab"
                        >
                          <CloseIcon />
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}
      <div className="editor-actions">
        {viewport && !viewport.read_only && (
          <div className="editor-history-group">
            <Tooltip content={t("editor.undo")} shortcut="Ctrl+Z" side="bottom">
              <button
                type="button"
                className="kava-icon-btn sm"
                disabled={!viewport.can_undo}
                onMouseDown={(e) => e.preventDefault()}
                onClick={handleUndo}
                aria-label={t("editor.undo")}
              >
                <Icon name="action.undo" size="sm" />
              </button>
            </Tooltip>
            <Tooltip content={t("editor.redo")} shortcut="Ctrl+Y" side="bottom">
              <button
                type="button"
                className="kava-icon-btn sm"
                disabled={!viewport.can_redo}
                onMouseDown={(e) => e.preventDefault()}
                onClick={handleRedo}
                aria-label={t("editor.redo")}
              >
                <Icon name="action.redo" size="sm" />
              </button>
            </Tooltip>
          </div>
        )}
        {viewport?.language === "java" && (
          <>
            {!viewport.read_only && (
              <>
                <Tooltip content={t("editor.organizeImports")} shortcut="Ctrl+Shift+O" side="bottom">
                  <button
                    type="button"
                    className="kava-icon-btn sm"
                    onClick={handleOrganizeImports}
                    aria-label={t("editor.organizeImports")}
                  >
                    <Icon name="editor.organize-imports" size="sm" />
                  </button>
                </Tooltip>
                <Tooltip content={t("editor.format")} shortcut="Shift+Alt+F" side="bottom">
                  <button
                    type="button"
                    className="kava-icon-btn sm"
                    onClick={handleFormatDocument}
                    aria-label={t("editor.format")}
                  >
                    <Icon name="editor.format-code" size="sm" />
                  </button>
                </Tooltip>
              </>
            )}
            <Tooltip content={showOutline ? "Ocultar Outline" : "Mostrar Outline"} side="bottom">
              <button
                type="button"
                className={`kava-icon-btn sm ${showOutline ? "is-active" : ""}`}
                onClick={() => setShowOutline((v) => !v)}
                aria-label="Outline"
              >
                <Icon name="nav.outline" size="sm" />
              </button>
            </Tooltip>
          </>
        )}
        {viewport?.language === "json" && !viewport.read_only && (
          <Tooltip content="Formatear JSON" side="bottom">
            <button
              type="button"
              className="kava-icon-btn sm"
              onClick={handleFormatJson}
              aria-label="Formatear JSON"
            >
              <Icon name="editor.format-code" size="sm" />
            </button>
          </Tooltip>
        )}
        {paneId === "primary" && onSplitEditor && (
          <Tooltip content={t("editor.split")} side="bottom">
            <button
              type="button"
              className={`kava-icon-btn sm ${isSplitOpen ? "is-active" : ""}`}
              onClick={onSplitEditor}
              aria-label={t("editor.split")}
            >
              <Icon name="nav.split-horizontal" size="sm" />
            </button>
          </Tooltip>
        )}
        {paneId === "secondary" && onCloseSplit && (
          <Tooltip content={t("editor.closeSplit")} side="bottom">
            <button
              type="button"
              className="kava-icon-btn sm"
              onClick={onCloseSplit}
              aria-label={t("editor.closeSplit")}
            >
              <Icon name="action.close" size="sm" />
            </button>
          </Tooltip>
        )}
        {viewport && !viewport.read_only && (
          <Tooltip content="Guardar" shortcut="Ctrl+S" side="bottom">
            <button
              type="button"
              className="kava-icon-btn sm"
              onClick={handleSaveDocument}
              aria-label="Guardar"
            >
              <Icon name="action.save" size="sm" />
            </button>
          </Tooltip>
        )}
      </div>
    </div>
  );

  return (
    <div
      className={`editor-container ${isSplitOpen ? (isFocusedPane ? "pane-focused" : "pane-unfocused") : ""}`}
      onMouseDown={onFocusPane}
      style={editorFontStyle}
    >
      <div className={`editor-tabs-shell ${isActivePinned ? "has-active-pinned" : ""}`}>
        {hasPinned && (
          <div className={`editor-tabs-pinned-row ${isSolePinnedRow ? "is-sole-row" : ""}`}>
            <div
              className="editor-tabs-pinned-scroll"
              onWheel={handleTabsWheel}
              onMouseMove={(e) => updateScrollbarHot(e, 10)}
              onMouseLeave={clearScrollbarHot}
              role="tablist"
              aria-label="Pinned files"
            >
              {pinnedTabs.map((tab) => renderTabItem(tab, true))}
            </div>
            {isSolePinnedRow && renderTabControls()}
          </div>
        )}
        {(hasUnpinned || !hasPinned) && (
          <div className="editor-tabs-row">
            <div
              ref={tabsScrollRef}
              className="editor-tabs-scroll"
              onWheel={handleTabsWheel}
              onMouseMove={(e) => updateScrollbarHot(e, 10)}
              onMouseLeave={clearScrollbarHot}
              role="tablist"
              aria-label="Open files"
            >
              {unpinnedTabs.map((tab) => renderTabItem(tab, false))}
            </div>
            {renderTabControls()}
          </div>
        )}
      </div>

      {viewport?.read_only && (
        <div className="editor-readonly-banner">
          <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <rect x="3" y="7.5" width="10" height="6.5" rx="1.5" stroke="currentColor" strokeWidth="1.4" />
            <path d="M5 7.5V5.2C5 3.4 6.3 2 8 2C9.7 2 11 3.4 11 5.2V7.5" stroke="currentColor" strokeWidth="1.4" />
          </svg>
          <span>{t("editor.readOnlyBanner")}</span>
        </div>
      )}

      {preferences.breadcrumbs && filePath && (
        <div className="editor-breadcrumbs">
          <span className="breadcrumb-seg">{shortParentHint(filePath) || "/"}</span>
          <span className="breadcrumb-sep">›</span>
          <span className="breadcrumb-seg is-file">{filePath.split(/[\\/]/).pop()}</span>
          {breadcrumbSymbols.map((sym, i) => (
            <React.Fragment key={i}>
              <span className="breadcrumb-sep">›</span>
              <button
                type="button"
                className="breadcrumb-sym-btn"
                onClick={() => jumpToLine(sym.start_line)}
              >
                {sym.name}
              </button>
            </React.Fragment>
          ))}
        </div>
      )}

      {docPending.length === 0 && agentLineSet.size > 0 && docId !== null && (
        <div className="cowork-banner">
          <span>
            AI edits: {agentLineSet.size} {agentLineSet.size === 1 ? "line" : "lines"}
          </span>
          <div className="review-actions">
            <button type="button" className="btn-reject" onClick={handleUndo}>
              Undo
            </button>
            <button
              type="button"
              className="btn-approve"
              onClick={() => onDismissAuthorMarks?.(docId)}
            >
              Dismiss
            </button>
          </div>
        </div>
      )}

      {docPending.length > 0 && (
        <div className="review-banner">
          {docPending.map((edit) => (
            <div key={edit.id} className="review-item">
              <span>
                Agent Review #{edit.id}: {edit.description ?? "staged edit"} (
                <code>{edit.original_snippet.slice(0, 40)}</code> →{" "}
                <code>{edit.replacement.slice(0, 40)}</code>)
              </span>
              <div className="review-actions">
                <button className="btn-approve" onClick={() => onApprovePending(edit.id)}>
                  Approve
                </button>
                <button className="btn-reject" onClick={() => onRejectPending(edit.id)}>
                  Reject
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {stickySymbols.length > 0 && scrollMetrics.scrollTop > 4 && (
        <div className="editor-sticky-scroll">
          {stickySymbols.map((sym, i) => (
            <React.Fragment key={i}>
              {i > 0 && <span className="sticky-scroll-sep">›</span>}
              <button
                type="button"
                className="sticky-scroll-line"
                onClick={() => jumpToLine(sym.start_line)}
              >
                <span className="sticky-scroll-ln">:{sym.start_line}</span>
                <span className="outline-kind">{sym.kind}</span>
                <span>{sym.name}</span>
              </button>
            </React.Fragment>
          ))}
        </div>
      )}

      <div className="editor-body">
        {isMedia && filePath && mediaKind ? (
          <div ref={sheetWrapRef} className="editor-sheet-wrap">
            <MediaViewer filePath={filePath} kind={mediaKind} />
          </div>
        ) : viewport ? (
          <div ref={sheetWrapRef} className="editor-sheet-wrap">

          <div
            className="editor-scroll"
            ref={scrollRef}
            onScroll={handleScroll}
            onMouseMove={(e) => updateScrollbarHot(e, 16)}
            onMouseLeave={clearScrollbarHot}
          >
            <div className="editor-spacer" style={{ height: `${totalHeight}px` }}>
              <div className="editor-viewport" style={{ top: `${topOffset}px` }}>
                <div className="editor-gutter" ref={gutterRef}>
                  {visibleRows.map((row) => {
                    const idx = row.origIdx;
                    const lineNum = viewport.start_line + idx + 1;
                    const isTarget = targetLine === lineNum;
                    const isPaused = pausedLine === lineNum;
                    const isCaretLine = preferences.highlightActiveLine && caretPos.line === idx;
                    const bp = breakpoints.find((b) => b.line === lineNum);
                    const hasError = diagnostics.some(
                      (d) => d.severity === "error" && d.range.start.line + 1 === lineNum
                    );
                    const isAgentLine = agentLineSet.has(viewport.start_line + idx);
                    const canFold = preferences.codeFolding && Boolean(row.region);
                    return (
                      <div
                        key={lineNum}
                        className={`gutter-line ${isTarget ? "highlight-line" : ""} ${
                          isPaused ? "debug-paused-line" : ""
                        } ${hasError ? "gutter-error" : ""} ${isCaretLine ? "is-active-line" : ""} ${
                          isAgentLine ? "is-agent-line" : ""
                        } ${row.isCollapsed ? "is-folded" : ""}`}
                        onClick={() => onToggleBreakpoint(lineNum)}
                        onContextMenu={(e) => {
                          e.preventDefault();
                          onEditBreakpointCondition(lineNum);
                        }}
                        title={
                          bp?.condition
                            ? `Breakpoint (if ${bp.condition})`
                            : "Click to toggle breakpoint, right-click for condition"
                        }
                      >
                        <span
                          className={`bp-dot ${
                            bp ? (bp.condition ? "bp-cond" : "bp-active") : ""
                          }`}
                        >
                          {bp ? (
                            <Icon
                              name={bp.condition ? "debug.bp-conditional" : "debug.bp-active"}
                              size="xs"
                              tone={bp.condition ? "warn" : "err"}
                            />
                          ) : null}
                        </span>
                        <span className="gutter-line-num">{lineNum}</span>
                        {canFold ? (
                          <button
                            type="button"
                            className={`gutter-fold-btn ${row.isCollapsed ? "is-collapsed" : "is-expanded"}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              toggleFoldAt(idx);
                            }}
                            title={row.isCollapsed ? "Desplegar bloque" : "Colapsar bloque"}
                            aria-label={row.isCollapsed ? "Desplegar bloque" : "Colapsar bloque"}
                          >
                            <Icon
                              name="action.chevron-right"
                              size="xs"
                              className={`gutter-fold-icon ${row.isCollapsed ? "" : "expanded"}`}
                            />
                          </button>
                        ) : (
                          <span className="gutter-fold-spacer" aria-hidden="true" />
                        )}
                      </div>
                    );
                  })}
                </div>
                <div
                  className={`editor-surface ${preferences.indentGuides ? "has-indent-guides" : ""}`}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    let line = caretPos.line;
                    let col = caretPos.col;
                    const ta = textareaRef.current;
                    if (ta) {
                      const rect = ta.getBoundingClientRect();
                      const style = window.getComputedStyle(ta);
                      const padLeft = parseFloat(style.paddingLeft) || 0;
                      const padTop = parseFloat(style.paddingTop) || 0;
                      const charW = measureConsoleCharWidth(preferences.fontSize, style.fontFamily);
                      const relY = e.clientY - rect.top + ta.scrollTop - padTop;
                      const relX = e.clientX - rect.left + ta.scrollLeft - padLeft;
                      const dLine = Math.max(0, Math.min(visibleRows.length - 1, Math.floor(relY / lineHeight)));
                      line = visibleRows[dLine]?.origIdx ?? dLine;
                      const lineText = rawLinesText[line] ?? "";
                      col = Math.max(0, Math.min(lineText.length, Math.round(relX / charW)));
                      if (ta.selectionStart === ta.selectionEnd) {
                        const dOffset = lineColToOffset(displayText, dLine, col);
                        const origOff = lineColToOffset(localText, line, col);
                        ta.focus();
                        ta.setSelectionRange(dOffset, dOffset);
                        setCaretPos({ line, col, offset: origOff });
                        if (viewport)
                          onCursorChange(viewport.start_line + line + 1, col + 1);
                      }
                    }
                    setCtxMenu({ x: e.clientX, y: e.clientY, line, col });
                  }}
                >
                  <pre className="editor-highlight" aria-hidden="true">
                    {visibleRows.map((row) => {
                      const idx = row.origIdx;
                      const line = row.line;
                      const zeroLine = viewport.start_line + idx;
                      const lineDiags = diagByLine.get(zeroLine) ?? [];
                      const lineHints = inlayByLine.get(zeroLine) ?? [];
                      const isCaretLine = preferences.highlightActiveLine && caretPos.line === idx;
                      const isAgentLine = agentLineSet.has(zeroLine);
                      const firstErr = lineDiags.find((d) => d.severity === "error") ?? lineDiags[0];
                      const indentCols = indentColsPerLine[idx] ?? 0;
                      return (
                        <div
                          key={idx}
                          style={
                            preferences.indentGuides
                              ? ({ "--indent-cols": String(indentCols) } as React.CSSProperties)
                              : undefined
                          }
                          className={`code-line ${isCaretLine ? "is-active-line" : ""} ${
                            isAgentLine ? "is-agent-line" : ""
                          } ${
                            firstErr
                              ? firstErr.severity === "error"
                                ? "is-error-line"
                                : firstErr.severity === "warning"
                                ? "is-warn-line"
                                : ""
                              : ""
                          }`}
                        >
                          {renderHighlightedLine(line, {
                            rainbowLineMap: rainbowDepths.get(idx),
                            bracketCols: matchingBracketCoords.get(idx) ?? new Set(),
                            occRanges: occMap.get(idx) ?? [],
                            diagRanges: lineDiags.map((d) => ({
                              startCol: d.range.start.character,
                              endCol: d.range.end.character,
                              severity: d.severity,
                            })),
                          })}
                          {row.isCollapsed && row.region && (
                            <button
                              type="button"
                              className="fold-placeholder"
                              onClick={(e) => {
                                e.stopPropagation();
                                toggleFoldAt(idx);
                              }}
                              title="Desplegar líneas colapsadas"
                            >
                              {row.region.label}
                            </button>
                          )}
                          {preferences.inlayHints && lineHints.length > 0 && (
                            <span className="editor-inlay-hint">
                              {lineHints.map((h) => h.label).join("  ")}
                            </span>
                          )}
                          {preferences.inlineDiagnostics && firstErr && (
                            <span
                              className={`editor-error-lens is-${firstErr.severity}`}
                            >
                              {firstErr.severity === "error" ? (
                                <svg width="11" height="11" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                                  <circle cx="8" cy="8" r="6.5" stroke="currentColor" strokeWidth="1.4" />
                                  <path d="M5.5 5.5L10.5 10.5M10.5 5.5L5.5 10.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
                                </svg>
                              ) : (
                                <svg width="11" height="11" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                                  <path d="M8 2.2L14.2 13.4H1.8L8 2.2Z" stroke="currentColor" strokeWidth="1.35" strokeLinejoin="round" />
                                  <path d="M8 6.4V9.4M8 11.2V11.4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
                                </svg>
                              )}
                              <span>{firstErr.message}</span>
                            </span>
                          )}
                        </div>
                      );
                    })}
                  </pre>
                  <textarea
                    ref={textareaRef}
                    className="editor-textarea"
                    value={displayText}
                    readOnly={viewport.read_only}
                    onChange={handleChange}
                    onKeyDown={handleKeyDown}
                    onClick={(e) => {
                      updateCursor(e);
                      if (e.ctrlKey && filePath && viewport.language === "java") {
                        const ta = textareaRef.current;
                        if (ta) {
                          const rect = ta.getBoundingClientRect();
                          const style = window.getComputedStyle(ta);
                          const padLeft = parseFloat(style.paddingLeft) || 0;
                          const padTop = parseFloat(style.paddingTop) || 0;
                          const charW = measureConsoleCharWidth(preferences.fontSize, style.fontFamily);
                          const relY = e.clientY - rect.top + ta.scrollTop - padTop;
                          const relX = e.clientX - rect.left + ta.scrollLeft - padLeft;
                          const dLine = Math.max(0, Math.min(visibleRows.length - 1, Math.floor(relY / lineHeight)));
                          const line = visibleRows[dLine]?.origIdx ?? dLine;
                          const lineText = rawLinesText[line] ?? "";
                          const col = Math.max(0, Math.min(lineText.length, Math.round(relX / charW)));
                          void (async () => {
                            await editQueueRef.current;
                            const loc = await lspGotoDefinition(filePath, viewport.start_line + line, col).catch(() => null);
                            if (loc)
                              onNavigateLocation(loc.path, loc.range.start.line + 1);
                          })();
                        }
                      }
                    }}
                    onMouseMove={(e) => {
                      if (!filePath || viewport.language !== "java" || ctxMenu)
                        return;
                      const ta = textareaRef.current;
                      if (!ta)
                        return;
                      const rect = ta.getBoundingClientRect();
                      const style = window.getComputedStyle(ta);
                      const padLeft = parseFloat(style.paddingLeft) || 0;
                      const padTop = parseFloat(style.paddingTop) || 0;
                      const charW = measureConsoleCharWidth(preferences.fontSize, style.fontFamily);
                      const relY = e.clientY - rect.top + ta.scrollTop - padTop;
                      const relX = e.clientX - rect.left + ta.scrollLeft - padLeft;
                      const dLine = Math.max(0, Math.min(visibleRows.length - 1, Math.floor(relY / lineHeight)));
                      const line = visibleRows[dLine]?.origIdx ?? dLine;
                      const lineText = rawLinesText[line] ?? "";
                      const col = Math.max(0, Math.min(lineText.length, Math.floor(relX / charW)));
                      const ch = lineText[col] ?? "";
                      if (!/[A-Za-z0-9_$]/.test(ch)) {
                        if (hoverTimerRef.current !== null) {
                          window.clearTimeout(hoverTimerRef.current);
                          hoverTimerRef.current = null;
                        }
                        lastHoverKeyRef.current = null;
                        if (hoverText && hoverPos) {
                          setHoverText(null);
                          setHoverPos(null);
                        }
                        return;
                      }
                      let start = col;
                      while (start > 0 && /[A-Za-z0-9_$]/.test(lineText[start - 1] ?? ""))
                        start--;
                      let end = col;
                      while (end < lineText.length && /[A-Za-z0-9_$]/.test(lineText[end] ?? ""))
                        end++;
                      const key = `${viewport.start_line + line}:${start}:${end}`;
                      if (lastHoverKeyRef.current === key)
                        return;
                      lastHoverKeyRef.current = key;
                      if (hoverTimerRef.current !== null)
                        window.clearTimeout(hoverTimerRef.current);
                      const clientX = e.clientX;
                      const clientY = e.clientY;
                      hoverTimerRef.current = window.setTimeout(async () => {
                        hoverTimerRef.current = null;
                        const info = await lspHover(filePath, viewport.start_line + line, col).catch(() => null);
                        if (lastHoverKeyRef.current !== key)
                          return;
                        if (info?.contents?.trim()) {
                          setHoverPos({ x: clientX, y: clientY });
                          setHoverText(info.contents);
                        } else {
                          setHoverText(null);
                          setHoverPos(null);
                        }
                      }, 350);
                    }}
                    onMouseLeave={() => {
                      if (hoverTimerRef.current !== null) {
                        window.clearTimeout(hoverTimerRef.current);
                        hoverTimerRef.current = null;
                      }
                    }}
                    onKeyUp={updateCursor}
                    spellCheck={false}
                    autoCapitalize="off"
                    autoComplete="off"
                    autoCorrect="off"
                    wrap="off"
                  />
                  {hoverText && (() => {
                    const trimmed = hoverText.replace(/\r\n/g, "\n").trim();
                    const fenceMatch = trimmed.match(/^```[^\n]*\n([\s\S]*?)```(?:\s*\n([\s\S]*))?$/);
                    let sig = "";
                    let body = "";
                    if (fenceMatch) {
                      sig = fenceMatch[1].trim();
                      body = (fenceMatch[2] ?? "").trim();
                    } else {
                      const nl = trimmed.indexOf("\n");
                      if (nl > 0) {
                        sig = trimmed.slice(0, nl).trim();
                        body = trimmed.slice(nl + 1).trim();
                      } else
                        body = trimmed;
                    }
                    return (
                      <div
                        role="tooltip"
                        className="editor-completion-docs"
                        style={{
                          position: "fixed",
                          left: `${Math.max(16, Math.min((hoverPos?.x ?? 24) + 12, window.innerWidth - 580))}px`,
                          top: `${Math.min((hoverPos?.y ?? 64) + 18, window.innerHeight - 260)}px`,
                          width: "max-content",
                          minWidth: "280px",
                          maxWidth: "min(560px, calc(100vw - 32px))",
                          maxHeight: "280px",
                          zIndex: 130,
                        }}
                        onMouseDown={(e) => e.preventDefault()}
                        onMouseMove={(e) => updateScrollbarHot(e, 12)}
                        onMouseLeave={clearScrollbarHot}
                      >
                        {sig && (
                          <div className="editor-completion-docs-head">
                            <span className="editor-completion-docs-sig">{sig}</span>
                          </div>
                        )}
                        {body && (
                          <div className="editor-completion-docs-body">
                            {renderDocContent(body)}
                          </div>
                        )}
                      </div>
                    );
                  })()}
                  {codeActions.length > 0 && (
                    <div className="lsp-popup">
                      <div className="lsp-popup-header">
                        <span>Quick Fixes</span>
                        <Tooltip content="Cerrar" side="left">
                          <button
                            type="button"
                            className="kava-icon-btn xs"
                            onClick={() => setCodeActions([])}
                            aria-label="Cerrar"
                          >
                            <Icon name="action.close" size="xs" />
                          </button>
                        </Tooltip>
                      </div>
                      {codeActions.map((act, idx) => (
                        <div
                          key={idx}
                          className="lsp-popup-item"
                          onClick={() => handleApplyCodeAction(act)}
                        >
                          {act.title}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </div>
          </div>
          {completions.length > 0 && completionLayout && (
            <>
              <div
                ref={completionMenuRef}
                role="listbox"
                aria-label={t("editor.completion.menuAria")}
                className="editor-completion-menu"
                style={{
                  top: `${completionLayout.menuTop}px`,
                  left: `${completionLayout.menuLeft}px`,
                  width: `${completionLayout.menuWidth}px`,
                  maxHeight: `${completionLayout.menuMaxHeight}px`,
                }}
                onMouseDown={(e) => e.preventDefault()}
                onMouseMove={(e) => updateScrollbarHot(e, 12)}
                onMouseLeave={clearScrollbarHot}
              >
                {completions.map((item, idx) => {
                  const kindMeta = getCompletionKindMeta(item.kind);
                  const dashIdx = item.label.indexOf(" - ");
                  const primaryLabel = dashIdx > 0 ? item.label.slice(0, dashIdx) : item.label;
                  const qualifierLabel = dashIdx > 0 ? item.label.slice(dashIdx + 3) : null;
                  const isActive = idx === compIndex;
                  return (
                    <div
                      key={`${item.label}-${idx}`}
                      ref={isActive ? activeCompItemRef : undefined}
                      role="option"
                      aria-selected={isActive}
                      className={`editor-completion-item ${isActive ? "active" : ""}`}
                      onMouseMove={() => {
                        if (compIndex !== idx)
                          setCompIndex(idx);
                      }}
                      onClick={() => handleInsertCompletion(resolvedCompByIdx[idx] ?? item)}
                    >
                      <span className={`editor-completion-kind tone-${kindMeta.tone}`} aria-hidden="true">
                        {kindMeta.badge}
                      </span>
                      <span className="editor-completion-label">
                        <span className="editor-completion-primary">{primaryLabel}</span>
                        {qualifierLabel && (
                          <span className="editor-completion-qualifier">{qualifierLabel}</span>
                        )}
                      </span>
                    </div>
                  );
                })}
              </div>
              {activeCompletion && activeCompletionKind && (
                <div
                  ref={completionDocsRef}
                  role="tooltip"
                  aria-label={t("editor.completion.docsAria")}
                  className="editor-completion-docs"
                  style={{
                    top: `${completionLayout.docsTop}px`,
                    left: `${completionLayout.docsLeft}px`,
                    width: `${completionLayout.docsWidth}px`,
                    maxHeight: `${completionLayout.docsMaxHeight}px`,
                  }}
                  onMouseDown={(e) => e.preventDefault()}
                  onMouseMove={(e) => updateScrollbarHot(e, 12)}
                  onMouseLeave={clearScrollbarHot}
                >
                  <div className="editor-completion-docs-head">
                    <span className={`editor-completion-kind tone-${activeCompletionKind.tone}`} aria-hidden="true">
                      {activeCompletionKind.badge}
                    </span>
                    <span className="editor-completion-docs-kind">{activeCompletionKind.label}</span>
                    <span className="editor-completion-docs-sig">
                      {activeCompletion.detail || activeCompletion.label}
                    </span>
                  </div>
                  <div className="editor-completion-docs-body">
                    {isResolvingDocs ? (
                      <span className="editor-completion-docs-muted">{t("editor.completion.loadingDocs")}</span>
                    ) : activeCompletion.documentation ? (
                      renderDocContent(activeCompletion.documentation)
                    ) : (
                      <span className="editor-completion-docs-muted">{t("editor.completion.noDocs")}</span>
                    )}
                  </div>
                </div>
              )}
            </>
          )}
          {preferences.showMinimap && (
            <EditorMinimap
              lines={visibleRows.map((r) => r.line)}
              totalLines={visibleLineCount}
              startLine={viewport.start_line}
              scrollTop={scrollMetrics.scrollTop}
              clientHeight={scrollMetrics.clientHeight}
              scrollHeight={scrollMetrics.scrollHeight}
              contentHeight={totalHeight}
              onScrollTo={handleMinimapScrollTo}
            />
          )}
        </div>
        ) : null}

        {showOutline && (
          <div
            className="outline-pane"
            onMouseMove={(e) => updateScrollbarHot(e, 14)}
            onMouseLeave={clearScrollbarHot}
          >
            <div className="outline-title">Java Structure</div>
            {outline.map((sym, idx) => (
              <div key={idx} className="outline-group">
                <div
                  className="outline-item"
                  onClick={() => jumpToLine(sym.start_line)}
                >
                  <span className="outline-kind">{sym.kind}</span> {sym.name}
                </div>
                {sym.children.map((ch, cIdx) => (
                  <div
                    key={cIdx}
                    className="outline-item child"
                    onClick={() => jumpToLine(ch.start_line)}
                  >
                    <span className="outline-kind">{ch.kind}</span> {ch.name}
                  </div>
                ))}
              </div>
            ))}
          </div>
        )}
      </div>

      {ctxMenu && viewport && (
        <div
          ref={ctxMenuRef}
          className="editor-context-menu"
          style={{ left: `${Math.min(ctxMenu.x, window.innerWidth - 230)}px`, top: `${Math.min(ctxMenu.y, window.innerHeight - 280)}px` }}
          onClick={() => setCtxMenu(null)}
        >
          {viewport.language === "java" && (
            <>
              <button
                type="button"
                className="editor-ctx-item"
                onClick={async () => {
                  if (!filePath)
                    return;
                  await editQueueRef.current;
                  const loc = await lspGotoDefinition(filePath, viewport.start_line + ctxMenu.line, ctxMenu.col).catch(() => null);
                  if (loc)
                    onNavigateLocation(loc.path, loc.range.start.line + 1);
                }}
              >
                <Icon name="action.locate-file" size="xs" />
                <span>{t("editor.ctx.gotoDef")}</span>
              </button>
              <button
                type="button"
                className="editor-ctx-item"
                onClick={async () => {
                  if (!filePath)
                    return;
                  await editQueueRef.current;
                  const refs = await lspFindReferences(filePath, viewport.start_line + ctxMenu.line, ctxMenu.col).catch(() => []);
                  onShowReferences(refs);
                }}
              >
                <Icon name="nav.references" size="xs" />
                <span>{t("editor.ctx.findRefs")}</span>
              </button>
              <button
                type="button"
                className="editor-ctx-item"
                onClick={async () => {
                  if (!filePath)
                    return;
                  await editQueueRef.current;
                  const line = viewport.start_line + ctxMenu.line;
                  const actions = await lspCodeActions(filePath, {
                    start: { line, character: ctxMenu.col },
                    end: { line, character: ctxMenu.col },
                  }).catch(() => []);
                  setCodeActions(actions.slice(0, 10));
                }}
              >
                <Icon name="editor.quick-fix" size="xs" tone="warn" />
                <span>{t("editor.ctx.codeActions")}</span>
              </button>
              <button type="button" className="editor-ctx-item" onClick={handleOrganizeImports}>
                <Icon name="editor.organize-imports" size="xs" />
                <span>{t("editor.ctx.organizeImports")}</span>
              </button>
              <button type="button" className="editor-ctx-item" onClick={handleFormatDocument}>
                <Icon name="editor.format-code" size="xs" />
                <span>{t("editor.ctx.format")}</span>
              </button>
              <div className="tree-options-sep" />
            </>
          )}
          {!viewport.read_only && (
            <>
              <button
                type="button"
                className="editor-ctx-item"
                disabled={!viewport.can_undo}
                onClick={handleUndo}
              >
                <Icon name="action.undo" size="xs" />
                <span>{t("editor.undoTooltip")}</span>
              </button>
              <button
                type="button"
                className="editor-ctx-item"
                disabled={!viewport.can_redo}
                onClick={handleRedo}
              >
                <Icon name="action.redo" size="xs" />
                <span>{t("editor.redoTooltip")}</span>
              </button>
              <div className="tree-options-sep" />
              <button
                type="button"
                onClick={() => {
                  const el = textareaRef.current;
                  if (el)
                    applyMutation(toggleLineComments(localText, el.selectionStart, el.selectionEnd));
                }}
              >
                {t("editor.ctx.toggleLineComment")}
              </button>
              <button
                type="button"
                onClick={() => {
                  const el = textareaRef.current;
                  if (el)
                    applyMutation(toggleBlockComment(localText, el.selectionStart, el.selectionEnd));
                }}
              >
                {t("editor.ctx.toggleBlockComment")}
              </button>
              {viewport.language === "java" && (
                <button
                  type="button"
                  onClick={() => {
                    const el = textareaRef.current;
                    if (el)
                      applyMutation(tryGenerateJavadoc(localText, el.selectionStart, false));
                  }}
                >
                  {t("editor.ctx.javadoc")}
                </button>
              )}
            </>
          )}
          {(onSplitEditor || onCloseSplit) && <div className="tree-options-sep" />}
          {paneId === "primary" && onSplitEditor && (
            <button type="button" onClick={onSplitEditor}>
              {t("editor.ctx.split")}
            </button>
          )}
          {paneId === "secondary" && onCloseSplit && (
            <button type="button" onClick={onCloseSplit}>
              {t("editor.ctx.closeSplit")}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
