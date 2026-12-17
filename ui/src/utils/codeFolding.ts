import { ViewportLine } from "../api/tauri";
import { IdePreferences } from "./preferences";

export type FoldKind = "imports" | "comment" | "block" | "region";

export interface FoldRegion {
  start: number;
  end: number;
  kind: FoldKind;
  label: string;
}

export interface FoldVisibleRow {
  origIdx: number;
  line: ViewportLine;
  region?: FoldRegion;
  isCollapsed: boolean;
  hiddenCount: number;
}

export interface FoldProjection {
  visibleRows: FoldVisibleRow[];
  displayLines: string[];
  displayText: string;
  origToDisplay: Map<number, number>;
}

const KIND_PRIORITY: Record<FoldKind, number> = {
  imports: 4,
  region: 3,
  comment: 2,
  block: 1,
};

function resolveFileKind(language: string | null, filePath: string | null): string {
  const ext = filePath ? filePath.split(".").pop()?.toLowerCase() ?? "" : "";
  if (language === "java" || ext === "java")
    return "java";
  if (ext === "kt" || ext === "kts" || ext === "groovy" || ext === "gradle")
    return "jvm";
  if (language === "json" || ext === "json")
    return "json";
  if (language === "xml" || ext === "xml" || ext === "html" || ext === "svg")
    return "xml";
  if (language === "yaml" || ext === "yml" || ext === "yaml")
    return "yaml";
  if (language === "markdown" || ext === "md")
    return "markdown";
  if (language === "toml" || ext === "toml")
    return "toml";
  if (language === "properties" || ext === "properties")
    return "properties";
  if (ext === "ts" || ext === "tsx" || ext === "js" || ext === "jsx" || ext === "rs" || ext === "c" || ext === "cpp")
    return "clike";
  return "generic";
}

function addRegion(map: Map<number, FoldRegion>, region: FoldRegion): void {
  if (region.end <= region.start)
    return;
  const existing = map.get(region.start);
  if (!existing || KIND_PRIORITY[region.kind] > KIND_PRIORITY[existing.kind])
    map.set(region.start, region);
}

function scanImportBlocks(lines: string[], out: Map<number, FoldRegion>): void {
  let i = 0;
  while (i < lines.length) {
    const trimmed = lines[i].trim();
    if (!/^import\s+/.test(trimmed)) {
      i++;
      continue;
    }
    const start = i;
    let lastImport = i;
    let count = 1;
    i++;
    while (i < lines.length) {
      const t = lines[i].trim();
      if (/^import\s+/.test(t)) {
        lastImport = i;
        count++;
        i++;
      } else if (t === "")
        i++;
      else
        break;
    }
    if (count >= 2 && lastImport > start)
      addRegion(out, {
        start,
        end: lastImport,
        kind: "imports",
        label: `... (${count} imports)`,
      });
  }
}

function scanBraceAndBlockComments(
  lines: string[],
  out: Map<number, FoldRegion>,
  scanRegions: boolean
): void {
  const braceStack: number[] = [];
  const regionStack: Array<{ start: number; label: string }> = [];
  let inBlockComment = false;
  let commentStart = -1;
  let commentIsJavadoc = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    if (scanRegions && !inBlockComment) {
      const regMatch = trimmed.match(/^\/\/\s*#?region\b(.*)$/i);
      if (regMatch) {
        regionStack.push({ start: i, label: regMatch[1].trim() || "region" });
        continue;
      }
      if (/^\/\/\s*#?endregion\b/i.test(trimmed)) {
        const opened = regionStack.pop();
        if (opened)
          addRegion(out, {
            start: opened.start,
            end: i,
            kind: "region",
            label: `... ${opened.label}`,
          });
        continue;
      }
    }

    let inStr: string | null = null;
    for (let c = 0; c < line.length; c++) {
      const ch = line[c];
      const next = line[c + 1] ?? "";

      if (inBlockComment) {
        if (ch === "*" && next === "/") {
          inBlockComment = false;
          if (i > commentStart)
            addRegion(out, {
              start: commentStart,
              end: i,
              kind: "comment",
              label: commentIsJavadoc ? "/** ... */" : "/* ... */",
            });
          c++;
        }
        continue;
      }

      if (inStr) {
        if (ch === "\\")
          c++;
        else if (ch === inStr)
          inStr = null;
        continue;
      }

      if (ch === "/" && next === "/")
        break;

      if (ch === "/" && next === "*") {
        inBlockComment = true;
        commentStart = i;
        commentIsJavadoc = line[c + 2] === "*";
        c++;
        continue;
      }

      if (ch === '"' || ch === "'") {
        inStr = ch;
        continue;
      }

      if (ch === "{")
        braceStack.push(i);
      else if (ch === "}") {
        const openLine = braceStack.pop();
        if (openLine !== undefined && i > openLine)
          addRegion(out, {
            start: openLine,
            end: i,
            kind: "block",
            label: "{...}",
          });
      }
    }
  }
}

function scanJsonBlocks(lines: string[], out: Map<number, FoldRegion>): void {
  const stack: Array<{ line: number; ch: "{" | "[" }> = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let inStr = false;
    for (let c = 0; c < line.length; c++) {
      const ch = line[c];
      if (inStr) {
        if (ch === "\\")
          c++;
        else if (ch === '"')
          inStr = false;
        continue;
      }
      if (ch === '"')
        inStr = true;
      else if (ch === "{" || ch === "[")
        stack.push({ line: i, ch });
      else if (ch === "}" || ch === "]") {
        const top = stack[stack.length - 1];
        if (top && ((top.ch === "{" && ch === "}") || (top.ch === "[" && ch === "]"))) {
          stack.pop();
          if (i > top.line)
            addRegion(out, {
              start: top.line,
              end: i,
              kind: "block",
              label: top.ch === "{" ? "{...}" : "[...]",
            });
        }
      }
    }
  }
}

function scanXmlBlocks(lines: string[], out: Map<number, FoldRegion>): void {
  const tagStack: Array<{ name: string; line: number }> = [];
  let inComment = false;
  let commentStart = -1;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (inComment) {
      if (line.includes("-->")) {
        inComment = false;
        if (i > commentStart)
          addRegion(out, {
            start: commentStart,
            end: i,
            kind: "comment",
            label: "<!-- ... -->",
          });
      }
      continue;
    }

    const cStart = line.indexOf("<!--");
    if (cStart >= 0 && !line.includes("-->", cStart + 4)) {
      inComment = true;
      commentStart = i;
      continue;
    }

    const tagRegex = /<\/?([A-Za-z_][\w:.-]*)([^>]*)>/g;
    let m: RegExpExecArray | null;
    while ((m = tagRegex.exec(line)) !== null) {
      const full = m[0];
      const name = m[1];
      if (full.startsWith("</")) {
        for (let k = tagStack.length - 1; k >= 0; k--)
          if (tagStack[k].name === name) {
            const popped = tagStack.splice(k, 1)[0];
            if (i > popped.line)
              addRegion(out, {
                start: popped.line,
                end: i,
                kind: "block",
                label: `<${name}>...</${name}>`,
              });
            break;
          }
      } else if (!full.endsWith("/>"))
        tagStack.push({ name, line: i });
    }
  }
}

function scanIndentBlocks(lines: string[], out: Map<number, FoldRegion>): void {
  const indentOf = (s: string) => s.search(/\S/);
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith("#"))
      continue;
    if (!trimmed.endsWith(":") && !/^-\s+/.test(trimmed))
      continue;
    const baseIndent = indentOf(lines[i]);
    let end = i;
    for (let j = i + 1; j < lines.length; j++) {
      const t = lines[j].trim();
      if (!t || t.startsWith("#"))
        continue;
      if (indentOf(lines[j]) > baseIndent)
        end = j;
      else
        break;
    }
    if (end > i)
      addRegion(out, {
        start: i,
        end,
        kind: "block",
        label: `... (${end - i} líneas)`,
      });
  }
}

function scanMarkdownBlocks(lines: string[], out: Map<number, FoldRegion>): void {
  let fenceStart = -1;
  let fenceToken = "";
  const headingStack: Array<{ level: number; start: number; title: string }> = [];

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    const fence = trimmed.match(/^(`{3,}|~{3,})/);
    if (fence) {
      if (fenceStart < 0) {
        fenceStart = i;
        fenceToken = fence[1][0];
      } else if (fence[1][0] === fenceToken) {
        if (i > fenceStart)
          addRegion(out, {
            start: fenceStart,
            end: i,
            kind: "block",
            label: "```...```",
          });
        fenceStart = -1;
      }
      continue;
    }
    if (fenceStart >= 0)
      continue;

    const h = trimmed.match(/^(#{1,6})\s+(.+)$/);
    if (h) {
      const level = h[1].length;
      while (headingStack.length > 0 && headingStack[headingStack.length - 1].level >= level) {
        const closed = headingStack.pop()!;
        if (i - 1 > closed.start)
          addRegion(out, {
            start: closed.start,
            end: i - 1,
            kind: "region",
            label: `... (${i - 1 - closed.start} líneas)`,
          });
      }
      headingStack.push({ level, start: i, title: h[2] });
    }
  }

  for (const open of headingStack)
    if (lines.length - 1 > open.start)
      addRegion(out, {
        start: open.start,
        end: lines.length - 1,
        kind: "region",
        label: `... (${lines.length - 1 - open.start} líneas)`,
      });
}

function scanSectionHeaders(lines: string[], out: Map<number, FoldRegion>, commentChar: string): void {
  let headerStart = -1;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (/^\[[^\]]+\]$/.test(trimmed)) {
      if (headerStart >= 0 && i - 1 > headerStart)
        addRegion(out, {
          start: headerStart,
          end: i - 1,
          kind: "region",
          label: `... (${i - 1 - headerStart} líneas)`,
        });
      headerStart = i;
    }
  }
  if (headerStart >= 0 && lines.length - 1 > headerStart)
    addRegion(out, {
      start: headerStart,
      end: lines.length - 1,
      kind: "region",
      label: `... (${lines.length - 1 - headerStart} líneas)`,
    });

  let cStart = -1;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (trimmed.startsWith(commentChar)) {
      if (cStart < 0)
        cStart = i;
    } else {
      if (cStart >= 0 && i - 1 - cStart >= 2)
        addRegion(out, {
          start: cStart,
          end: i - 1,
          kind: "comment",
          label: `${commentChar} ... (${i - cStart} líneas)`,
        });
      cStart = -1;
    }
  }
}

export function computeFoldRegions(
  lines: string[],
  language: string | null,
  filePath: string | null
): FoldRegion[] {
  const out = new Map<number, FoldRegion>();
  const kind = resolveFileKind(language, filePath);

  if (kind === "java" || kind === "jvm") {
    scanImportBlocks(lines, out);
    scanBraceAndBlockComments(lines, out, true);
  } else if (kind === "clike") {
    scanImportBlocks(lines, out);
    scanBraceAndBlockComments(lines, out, true);
  } else if (kind === "json")
    scanJsonBlocks(lines, out);
  else if (kind === "xml")
    scanXmlBlocks(lines, out);
  else if (kind === "yaml")
    scanIndentBlocks(lines, out);
  else if (kind === "markdown")
    scanMarkdownBlocks(lines, out);
  else if (kind === "toml")
    scanSectionHeaders(lines, out, "#");
  else if (kind === "properties")
    scanSectionHeaders(lines, out, "#");
  else
    scanBraceAndBlockComments(lines, out, false);

  return Array.from(out.values()).sort((a, b) => a.start - b.start);
}

export function computeDefaultCollapsed(
  regions: FoldRegion[],
  prefs: Pick<IdePreferences, "codeFolding" | "foldImportsByDefault" | "foldCommentsByDefault">
): Set<number> {
  const collapsed = new Set<number>();
  if (!prefs.codeFolding)
    return collapsed;
  for (const r of regions) {
    if (r.kind === "imports" && prefs.foldImportsByDefault)
      collapsed.add(r.start);
    else if (r.kind === "comment" && prefs.foldCommentsByDefault)
      collapsed.add(r.start);
  }
  return collapsed;
}

export function buildFoldProjection(
  lines: ViewportLine[],
  regions: FoldRegion[],
  collapsedStarts: Set<number>,
  codeFoldingEnabled: boolean
): FoldProjection {
  const regionByStart = new Map<number, FoldRegion>();
  for (const r of regions)
    regionByStart.set(r.start, r);

  const visibleRows: FoldVisibleRow[] = [];
  const origToDisplay = new Map<number, number>();
  const displayLines: string[] = [];

  if (!codeFoldingEnabled || collapsedStarts.size === 0) {
    for (let i = 0; i < lines.length; i++) {
      origToDisplay.set(i, i);
      displayLines.push(lines[i].text);
      visibleRows.push({
        origIdx: i,
        line: lines[i],
        region: regionByStart.get(i),
        isCollapsed: false,
        hiddenCount: 0,
      });
    }
    return {
      visibleRows,
      displayLines,
      displayText: displayLines.join("\n"),
      origToDisplay,
    };
  }

  let i = 0;
  while (i < lines.length) {
    const region = regionByStart.get(i);
    const isCollapsed = Boolean(region && collapsedStarts.has(i));
    const displayIdx = visibleRows.length;
    origToDisplay.set(i, displayIdx);
    displayLines.push(lines[i].text);

    if (isCollapsed && region) {
      const clampedEnd = Math.min(region.end, lines.length - 1);
      const hiddenCount = Math.max(0, clampedEnd - i);
      visibleRows.push({
        origIdx: i,
        line: lines[i],
        region,
        isCollapsed: hiddenCount > 0,
        hiddenCount,
      });
      for (let h = i + 1; h <= clampedEnd; h++)
        origToDisplay.set(h, displayIdx);
      i = clampedEnd + 1;
    } else {
      visibleRows.push({
        origIdx: i,
        line: lines[i],
        region,
        isCollapsed: false,
        hiddenCount: 0,
      });
      i++;
    }
  }

  return {
    visibleRows,
    displayLines,
    displayText: displayLines.join("\n"),
    origToDisplay,
  };
}

export interface ReconstructedEdit {
  text: string;
  displayToOrigLine: number[];
}

export function reconstructFullText(
  nextDisplayText: string,
  prevVisibleRows: FoldVisibleRow[],
  origLines: string[]
): ReconstructedEdit {
  if (prevVisibleRows.length === origLines.length)
    return {
      text: nextDisplayText,
      displayToOrigLine: prevVisibleRows.map((_, i) => i),
    };

  const prevDisplayLines = prevVisibleRows.map((r) => r.line.text);
  const nextDisplayLines = nextDisplayText.split("\n");

  let prefix = 0;
  const maxPrefix = Math.min(prevDisplayLines.length, nextDisplayLines.length);
  while (prefix < maxPrefix && prevDisplayLines[prefix] === nextDisplayLines[prefix])
    prefix++;

  let suffix = 0;
  const maxSuffix = Math.min(prevDisplayLines.length - prefix, nextDisplayLines.length - prefix);
  while (
    suffix < maxSuffix &&
    prevDisplayLines[prevDisplayLines.length - 1 - suffix] ===
      nextDisplayLines[nextDisplayLines.length - 1 - suffix]
  )
    suffix++;

  const out: string[] = [];
  const displayToOrigLine: number[] = [];

  for (let d = 0; d < prefix; d++) {
    const row = prevVisibleRows[d];
    displayToOrigLine.push(out.length);
    out.push(origLines[row.origIdx] ?? row.line.text);
    if (row.isCollapsed && row.hiddenCount > 0)
      for (let h = 1; h <= row.hiddenCount; h++)
        out.push(origLines[row.origIdx + h] ?? "");
  }

  const changedPrevEnd = prevDisplayLines.length - suffix;
  const changedNextEnd = nextDisplayLines.length - suffix;
  const prevSpan = changedPrevEnd - prefix;
  const nextSlice = nextDisplayLines.slice(prefix, changedNextEnd);

  if (prevSpan === 1 && prevVisibleRows[prefix]?.isCollapsed && nextSlice.length >= 1) {
    const collapsedRow = prevVisibleRows[prefix];
    displayToOrigLine.push(out.length);
    out.push(nextSlice[0]);
    for (let h = 1; h <= collapsedRow.hiddenCount; h++)
      out.push(origLines[collapsedRow.origIdx + h] ?? "");
    for (let k = 1; k < nextSlice.length; k++) {
      displayToOrigLine.push(out.length);
      out.push(nextSlice[k]);
    }
  } else
    for (const ln of nextSlice) {
      displayToOrigLine.push(out.length);
      out.push(ln);
    }

  for (let d = changedPrevEnd; d < prevVisibleRows.length; d++) {
    const row = prevVisibleRows[d];
    displayToOrigLine.push(out.length);
    out.push(origLines[row.origIdx] ?? row.line.text);
    if (row.isCollapsed && row.hiddenCount > 0)
      for (let h = 1; h <= row.hiddenCount; h++)
        out.push(origLines[row.origIdx + h] ?? "");
  }

  return { text: out.join("\n"), displayToOrigLine };
}

export function displayOffsetToOrigOffset(
  displayText: string,
  displayOffset: number,
  displayToOrigLine: number[],
  origText: string
): number {
  if (displayToOrigLine.length === 0)
    return 0;
  let dLine = 0;
  let lastBreak = -1;
  const clamped = Math.min(displayOffset, displayText.length);
  for (let i = 0; i < clamped; i++)
    if (displayText.charCodeAt(i) === 10) {
      dLine++;
      lastBreak = i;
    }
  const col = clamped - lastBreak - 1;
  const origLine = displayToOrigLine[Math.min(dLine, displayToOrigLine.length - 1)] ?? dLine;
  const origLines = origText.split("\n");
  let offset = 0;
  const maxL = Math.min(origLine, origLines.length - 1);
  for (let i = 0; i < maxL; i++)
    offset += origLines[i].length + 1;
  return offset + Math.min(col, origLines[maxL]?.length ?? 0);
}

export function origOffsetToDisplayOffset(
  origText: string,
  origOffset: number,
  projection: FoldProjection
): number {
  if (projection.visibleRows.length === 0)
    return 0;
  let oLine = 0;
  let lastBreak = -1;
  const clamped = Math.min(origOffset, origText.length);
  for (let i = 0; i < clamped; i++)
    if (origText.charCodeAt(i) === 10) {
      oLine++;
      lastBreak = i;
    }
  const col = clamped - lastBreak - 1;
  const dLine = projection.origToDisplay.get(oLine) ?? Math.min(oLine, projection.displayLines.length - 1);
  let offset = 0;
  const maxL = Math.min(dLine, projection.displayLines.length - 1);
  for (let i = 0; i < maxL; i++)
    offset += projection.displayLines[i].length + 1;
  return offset + Math.min(col, projection.displayLines[maxL]?.length ?? 0);
}

export function findFoldTargetForLine(
  regions: FoldRegion[],
  origLine: number,
  collapsedStarts: Set<number>,
  collapse: boolean
): number | null {
  let candidate: FoldRegion | null = null;
  for (const r of regions) {
    if (origLine < r.start || origLine > r.end)
      continue;
    const isCollapsed = collapsedStarts.has(r.start);
    if (collapse && !isCollapsed) {
      if (!candidate || r.start > candidate.start)
        candidate = r;
    } else if (!collapse && isCollapsed)
      if (!candidate || r.start > candidate.start)
        candidate = r;
  }
  return candidate ? candidate.start : null;
}
