export interface IdePreferences {
  // General
  defaultBasePackage: string;
  language: "es";
  // Appearance
  fontSize: number;
  showMinimap: boolean;
  // Editor
  tabSize: number;
  insertSpaces: boolean;
  highlightActiveLine: boolean;
  highlightOccurrences: boolean;
  highlightMatchingBrackets: boolean;
  rainbowBrackets: boolean;
  inlineDiagnostics: boolean;
  stickyScroll: boolean;
  breadcrumbs: boolean;
  indentGuides: boolean;
  codeFolding: boolean;
  foldImportsByDefault: boolean;
  foldCommentsByDefault: boolean;
  autoClosePairs: boolean;
  autoIndent: boolean;
  autoJavadoc: boolean;
  postfixCompletion: boolean;
  // Java & LSP
  autoComplete: boolean;
  autoCompleteDelayMs: number;
  autoImportOnCompletion: boolean;
  organizeImportsOnSave: boolean;
  formatOnSave: boolean;
  inlayHints: boolean;
}

const PREFS_KEY = "kavaide.preferences";

export const DEFAULT_PREFERENCES: IdePreferences = {
  defaultBasePackage: "com.example",
  language: "es",
  fontSize: 13,
  showMinimap: true,
  tabSize: 4,
  insertSpaces: true,
  highlightActiveLine: true,
  highlightOccurrences: true,
  highlightMatchingBrackets: true,
  rainbowBrackets: true,
  inlineDiagnostics: true,
  stickyScroll: true,
  breadcrumbs: true,
  indentGuides: true,
  codeFolding: true,
  foldImportsByDefault: true,
  foldCommentsByDefault: false,
  autoClosePairs: true,
  autoIndent: true,
  autoJavadoc: true,
  postfixCompletion: true,
  autoComplete: true,
  autoCompleteDelayMs: 180,
  autoImportOnCompletion: true,
  organizeImportsOnSave: false,
  formatOnSave: false,
  inlayHints: true,
};

export function sanitizePackageSegment(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (!cleaned)
    return "untitled";
  if (/^[0-9]/.test(cleaned))
    return `_${cleaned}`;
  return cleaned;
}

export function normalizeBasePackage(raw: string): string {
  const segments = raw
    .split(".")
    .map((s) => s.trim().toLowerCase().replace(/[^a-z0-9_]/g, ""))
    .filter(Boolean);
  return segments.length > 0 ? segments.join(".") : "com.example";
}

export function deriveDefaultNamespace(basePackage: string, projectName: string): string {
  const base = normalizeBasePackage(basePackage);
  const tail = sanitizePackageSegment(projectName);
  return `${base}.${tail}`;
}

function clampInt(val: unknown, fallback: number, min: number, max: number): number {
  if (typeof val !== "number" || !Number.isFinite(val))
    return fallback;
  return Math.min(max, Math.max(min, Math.round(val)));
}

function pickBool(val: unknown, fallback: boolean): boolean {
  return typeof val === "boolean" ? val : fallback;
}

export function normalizePreferences(raw: Partial<IdePreferences>): IdePreferences {
  return {
    defaultBasePackage: normalizeBasePackage(raw.defaultBasePackage ?? DEFAULT_PREFERENCES.defaultBasePackage),
    language: "es",
    fontSize: clampInt(raw.fontSize, DEFAULT_PREFERENCES.fontSize, 10, 24),
    showMinimap: pickBool(raw.showMinimap, DEFAULT_PREFERENCES.showMinimap),
    tabSize: clampInt(raw.tabSize, DEFAULT_PREFERENCES.tabSize, 2, 8),
    insertSpaces: pickBool(raw.insertSpaces, DEFAULT_PREFERENCES.insertSpaces),
    highlightActiveLine: pickBool(raw.highlightActiveLine, DEFAULT_PREFERENCES.highlightActiveLine),
    highlightOccurrences: pickBool(raw.highlightOccurrences, DEFAULT_PREFERENCES.highlightOccurrences),
    highlightMatchingBrackets: pickBool(
      raw.highlightMatchingBrackets,
      DEFAULT_PREFERENCES.highlightMatchingBrackets
    ),
    rainbowBrackets: pickBool(raw.rainbowBrackets, DEFAULT_PREFERENCES.rainbowBrackets),
    inlineDiagnostics: pickBool(raw.inlineDiagnostics, DEFAULT_PREFERENCES.inlineDiagnostics),
    stickyScroll: pickBool(raw.stickyScroll, DEFAULT_PREFERENCES.stickyScroll),
    breadcrumbs: pickBool(raw.breadcrumbs, DEFAULT_PREFERENCES.breadcrumbs),
    indentGuides: pickBool(raw.indentGuides, DEFAULT_PREFERENCES.indentGuides),
    codeFolding: pickBool(raw.codeFolding, DEFAULT_PREFERENCES.codeFolding),
    foldImportsByDefault: pickBool(
      raw.foldImportsByDefault,
      DEFAULT_PREFERENCES.foldImportsByDefault
    ),
    foldCommentsByDefault: pickBool(
      raw.foldCommentsByDefault,
      DEFAULT_PREFERENCES.foldCommentsByDefault
    ),
    autoClosePairs: pickBool(raw.autoClosePairs, DEFAULT_PREFERENCES.autoClosePairs),
    autoIndent: pickBool(raw.autoIndent, DEFAULT_PREFERENCES.autoIndent),
    autoJavadoc: pickBool(raw.autoJavadoc, DEFAULT_PREFERENCES.autoJavadoc),
    postfixCompletion: pickBool(raw.postfixCompletion, DEFAULT_PREFERENCES.postfixCompletion),
    autoComplete: pickBool(raw.autoComplete, DEFAULT_PREFERENCES.autoComplete),
    autoCompleteDelayMs: clampInt(
      raw.autoCompleteDelayMs,
      DEFAULT_PREFERENCES.autoCompleteDelayMs,
      60,
      800
    ),
    autoImportOnCompletion: pickBool(
      raw.autoImportOnCompletion,
      DEFAULT_PREFERENCES.autoImportOnCompletion
    ),
    organizeImportsOnSave: pickBool(
      raw.organizeImportsOnSave,
      DEFAULT_PREFERENCES.organizeImportsOnSave
    ),
    formatOnSave: pickBool(raw.formatOnSave, DEFAULT_PREFERENCES.formatOnSave),
    inlayHints: pickBool(raw.inlayHints, DEFAULT_PREFERENCES.inlayHints),
  };
}

export function loadPreferences(): IdePreferences {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    if (!raw)
      return { ...DEFAULT_PREFERENCES };
    const parsed = JSON.parse(raw) as Partial<IdePreferences>;
    return normalizePreferences(parsed);
  } catch {
    return { ...DEFAULT_PREFERENCES };
  }
}

export function savePreferences(prefs: Partial<IdePreferences>): IdePreferences {
  const merged = normalizePreferences({ ...loadPreferences(), ...prefs });
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(merged));
  } catch {
    // ignore storage errors
  }
  return merged;
}
