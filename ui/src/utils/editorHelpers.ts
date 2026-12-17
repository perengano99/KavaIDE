import { HighlightSpan } from "../api/tauri";

export interface TextMutationResult {
  text: string;
  selStart: number;
  selEnd: number;
}

export interface LineColRange {
  line: number;
  startCol: number;
  endCol: number;
}

export interface SelectionRange {
  start: number;
  end: number;
}

const OPEN_TO_CLOSE: Record<string, string> = {
  "(": ")",
  "[": "]",
  "{": "}",
};

const CLOSE_TO_OPEN: Record<string, string> = {
  ")": "(",
  "]": "[",
  "}": "{",
};

const AUTO_PAIRS: Record<string, string> = {
  "(": ")",
  "[": "]",
  "{": "}",
  "\"": "\"",
  "'": "'",
};

export function lineStartOffset(text: string, offset: number): number {
  const idx = text.lastIndexOf("\n", Math.max(0, offset - 1));
  return idx === -1 ? 0 : idx + 1;
}

export function lineEndOffset(text: string, offset: number): number {
  const idx = text.indexOf("\n", offset);
  return idx === -1 ? text.length : idx;
}

export function findMatchingBracket(
  text: string,
  caretOffset: number
): { open: number; close: number } | null {
  const check = (idx: number): { open: number; close: number } | null => {
    if (idx < 0 || idx >= text.length)
      return null;
    const ch = text[idx];
    if (OPEN_TO_CLOSE[ch]) {
      const target = OPEN_TO_CLOSE[ch];
      let depth = 0;
      for (let i = idx; i < text.length; i++) {
        if (text[i] === ch)
          depth++;
        else if (text[i] === target) {
          depth--;
          if (depth === 0)
            return { open: idx, close: i };
        }
      }
      return null;
    }
    if (CLOSE_TO_OPEN[ch]) {
      const target = CLOSE_TO_OPEN[ch];
      let depth = 0;
      for (let i = idx; i >= 0; i--) {
        if (text[i] === ch)
          depth++;
        else if (text[i] === target) {
          depth--;
          if (depth === 0)
            return { open: i, close: idx };
        }
      }
    }
    return null;
  };

  return check(caretOffset) ?? check(caretOffset - 1);
}

export function computeRainbowBracketDepths(
  lines: string[]
): Map<number, Map<number, number>> {
  const result = new Map<number, Map<number, number>>();
  const stack: string[] = [];

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const line = lines[lineIdx];
    let inString: string | null = null;
    let lineMap: Map<number, number> | null = null;

    for (let col = 0; col < line.length; col++) {
      const ch = line[col];
      const next = line[col + 1];

      if (!inString && ch === "/" && next === "/")
        break;
      if (!inString && (ch === "\"" || ch === "'")) {
        inString = ch;
        continue;
      }
      if (inString) {
        if (ch === "\\" && col + 1 < line.length) {
          col++;
          continue;
        }
        if (ch === inString)
          inString = null;
        continue;
      }

      if (OPEN_TO_CLOSE[ch]) {
        const depth = stack.length % 4;
        stack.push(OPEN_TO_CLOSE[ch]);
        if (!lineMap)
          lineMap = new Map();
        lineMap.set(col, depth);
      } else if (CLOSE_TO_OPEN[ch]) {
        if (stack.length > 0)
          stack.pop();
        const depth = stack.length % 4;
        if (!lineMap)
          lineMap = new Map();
        lineMap.set(col, depth);
      }
    }

    if (lineMap)
      result.set(lineIdx, lineMap);
  }
  return result;
}

export function findWordOccurrences(
  lines: string[],
  caretLine: number,
  caretCol: number
): { word: string; ranges: LineColRange[] } | null {
  const line = lines[caretLine];
  if (line === undefined)
    return null;

  const isIdent = (c: string | undefined) => !!c && /[A-Za-z0-9_$]/.test(c);
  let probe = caretCol;
  if (!isIdent(line[probe]) && isIdent(line[probe - 1]))
    probe--;
  if (!isIdent(line[probe]))
    return null;

  let start = probe;
  while (start > 0 && isIdent(line[start - 1]))
    start--;
  let end = probe + 1;
  while (end < line.length && isIdent(line[end]))
    end++;

  const word = line.slice(start, end);
  if (word.length < 2 || /^[0-9]+$/.test(word))
    return null;

  const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const rx = new RegExp(`\\b${escaped}\\b`, "g");
  const ranges: LineColRange[] = [];

  for (let i = 0; i < lines.length; i++) {
    let m: RegExpExecArray | null;
    rx.lastIndex = 0;
    while ((m = rx.exec(lines[i])) !== null)
      ranges.push({ line: i, startCol: m.index, endCol: m.index + word.length });
  }

  return ranges.length > 1 ? { word, ranges } : null;
}

export function toggleLineComments(
  text: string,
  selStart: number,
  selEnd: number
): TextMutationResult {
  const blockStart = lineStartOffset(text, selStart);
  const effectiveEnd = selEnd > selStart && text[selEnd - 1] === "\n" ? selEnd - 1 : selEnd;
  const blockEnd = lineEndOffset(text, effectiveEnd);
  const chunk = text.slice(blockStart, blockEnd);
  const lines = chunk.split("\n");

  const nonEmpty = lines.filter((l) => l.trim().length > 0);
  const allCommented = nonEmpty.length > 0 && nonEmpty.every((l) => /^\s*\/\//.test(l));

  let minIndent = Infinity;
  for (const l of nonEmpty) {
    const indentLen = l.match(/^\s*/)?.[0].length ?? 0;
    if (indentLen < minIndent)
      minIndent = indentLen;
  }
  if (!Number.isFinite(minIndent))
    minIndent = 0;

  const updatedLines = lines.map((l) => {
    if (allCommented)
      return l.replace(/^(\s*)\/\/\s?/, "$1");
    if (l.trim().length === 0)
      return l;
    return `${l.slice(0, minIndent)}// ${l.slice(minIndent)}`;
  });

  const nextChunk = updatedLines.join("\n");
  const delta = nextChunk.length - chunk.length;
  return {
    text: `${text.slice(0, blockStart)}${nextChunk}${text.slice(blockEnd)}`,
    selStart: selStart === selEnd ? Math.max(blockStart, selStart + delta) : blockStart,
    selEnd: selStart === selEnd ? Math.max(blockStart, selStart + delta) : blockStart + nextChunk.length,
  };
}

export function toggleBlockComment(
  text: string,
  selStart: number,
  selEnd: number
): TextMutationResult {
  let start = selStart;
  let end = selEnd;
  if (start === end) {
    start = lineStartOffset(text, selStart);
    end = lineEndOffset(text, selStart);
  }
  const selected = text.slice(start, end);
  const trimmed = selected.trim();

  if (trimmed.startsWith("/*") && trimmed.endsWith("*/") && trimmed.length >= 4) {
    const leadWs = selected.match(/^\s*/)?.[0] ?? "";
    const trailWs = selected.match(/\s*$/)?.[0] ?? "";
    const inner = trimmed.slice(2, -2).replace(/^\s|\s$/g, "");
    const unwrapped = `${leadWs}${inner}${trailWs}`;
    return {
      text: `${text.slice(0, start)}${unwrapped}${text.slice(end)}`,
      selStart: start,
      selEnd: start + unwrapped.length,
    };
  }

  const wrapped = selected.includes("\n")
    ? `/*\n${selected}\n*/`
    : `/* ${selected} */`;
  return {
    text: `${text.slice(0, start)}${wrapped}${text.slice(end)}`,
    selStart: start,
    selEnd: start + wrapped.length,
  };
}

export function duplicateLines(
  text: string,
  selStart: number,
  selEnd: number
): TextMutationResult {
  if (selStart !== selEnd && !text.slice(selStart, selEnd).includes("\n")) {
    const snippet = text.slice(selStart, selEnd);
    return {
      text: `${text.slice(0, selEnd)}${snippet}${text.slice(selEnd)}`,
      selStart: selEnd,
      selEnd: selEnd + snippet.length,
    };
  }
  const blockStart = lineStartOffset(text, selStart);
  const effectiveEnd = selEnd > selStart && text[selEnd - 1] === "\n" ? selEnd - 1 : selEnd;
  const blockEnd = lineEndOffset(text, effectiveEnd);
  const chunk = text.slice(blockStart, blockEnd);
  return {
    text: `${text.slice(0, blockEnd)}\n${chunk}${text.slice(blockEnd)}`,
    selStart: selStart + chunk.length + 1,
    selEnd: selEnd + chunk.length + 1,
  };
}

export function moveLines(
  text: string,
  selStart: number,
  selEnd: number,
  direction: -1 | 1
): TextMutationResult | null {
  const blockStart = lineStartOffset(text, selStart);
  const effectiveEnd = selEnd > selStart && text[selEnd - 1] === "\n" ? selEnd - 1 : selEnd;
  const blockEnd = lineEndOffset(text, effectiveEnd);
  const block = text.slice(blockStart, blockEnd);

  if (direction === -1) {
    if (blockStart === 0)
      return null;
    const prevEnd = blockStart - 1;
    const prevStart = lineStartOffset(text, prevEnd);
    const prevLine = text.slice(prevStart, prevEnd);
    const nextText = `${text.slice(0, prevStart)}${block}\n${prevLine}${text.slice(blockEnd)}`;
    const shift = -(prevLine.length + 1);
    return {
      text: nextText,
      selStart: selStart + shift,
      selEnd: selEnd + shift,
    };
  }

  if (blockEnd >= text.length)
    return null;
  const nextStart = blockEnd + 1;
  const nextEnd = lineEndOffset(text, nextStart);
  const nextLine = text.slice(nextStart, nextEnd);
  const nextText = `${text.slice(0, blockStart)}${nextLine}\n${block}${text.slice(nextEnd)}`;
  const shift = nextLine.length + 1;
  return {
    text: nextText,
    selStart: selStart + shift,
    selEnd: selEnd + shift,
  };
}

export function unindentSelection(
  text: string,
  selStart: number,
  selEnd: number,
  tabSize: number
): TextMutationResult {
  const blockStart = lineStartOffset(text, selStart);
  const effectiveEnd = selEnd > selStart && text[selEnd - 1] === "\n" ? selEnd - 1 : selEnd;
  const blockEnd = lineEndOffset(text, effectiveEnd);
  const chunk = text.slice(blockStart, blockEnd);
  const lines = chunk.split("\n");
  const rx = new RegExp(`^(?:\\t| {1,${tabSize}})`);
  let firstDelta = 0;
  let totalDelta = 0;

  const updated = lines.map((line, i) => {
    const m = line.match(rx);
    if (!m)
      return line;
    const removed = m[0].length;
    if (i === 0)
      firstDelta = -removed;
    totalDelta -= removed;
    return line.slice(removed);
  });

  return {
    text: `${text.slice(0, blockStart)}${updated.join("\n")}${text.slice(blockEnd)}`,
    selStart: Math.max(blockStart, selStart + firstDelta),
    selEnd: Math.max(blockStart, selEnd + totalDelta),
  };
}

export function tryBackspaceIndent(
  text: string,
  selStart: number,
  selEnd: number,
  tabSize: number
): TextMutationResult | null {
  if (selStart !== selEnd || selStart <= 0 || tabSize <= 1)
    return null;
  const ls = lineStartOffset(text, selStart);
  const before = text.slice(ls, selStart);
  if (before.length === 0 || !/^ +$/.test(before))
    return null;
  const removeCount = ((before.length - 1) % tabSize) + 1;
  const nextPos = selStart - removeCount;
  return {
    text: `${text.slice(0, nextPos)}${text.slice(selEnd)}`,
    selStart: nextPos,
    selEnd: nextPos,
  };
}

export function computeAutoIndentEnter(
  text: string,
  selStart: number,
  selEnd: number,
  tabUnit: string
): TextMutationResult {
  const ls = lineStartOffset(text, selStart);
  const lineBefore = text.slice(ls, selStart);
  const indent = lineBefore.match(/^\s*/)?.[0] ?? "";
  const prevChar = text[selStart - 1];
  const nextChar = text[selEnd];

  if (prevChar === "{" && nextChar === "}") {
    const inner = `${indent}${tabUnit}`;
    const insert = `\n${inner}\n${indent}`;
    const caret = selStart + 1 + inner.length;
    return {
      text: `${text.slice(0, selStart)}${insert}${text.slice(selEnd)}`,
      selStart: caret,
      selEnd: caret,
    };
  }

  const extra = /[{([]\s*$/.test(lineBefore) ? tabUnit : "";
  const insert = `\n${indent}${extra}`;
  const caret = selStart + insert.length;
  return {
    text: `${text.slice(0, selStart)}${insert}${text.slice(selEnd)}`,
    selStart: caret,
    selEnd: caret,
  };
}

export function tryGenerateJavadoc(
  text: string,
  caretOffset: number,
  triggeredByEnter: boolean
): TextMutationResult | null {
  const ls = lineStartOffset(text, caretOffset);
  const le = lineEndOffset(text, caretOffset);
  const currentLine = text.slice(ls, le);
  const indent = currentLine.match(/^\s*/)?.[0] ?? "";

  if (triggeredByEnter && text.slice(ls, caretOffset).trim() !== "/**")
    return null;

  const afterLineStart = le < text.length ? le + 1 : text.length;
  const upcomingChunk = text.slice(afterLineStart, afterLineStart + 400);
  const lines = upcomingChunk.split("\n");
  let sig = "";
  for (const l of lines) {
    const trimmed = l.trim();
    if (!trimmed || trimmed.startsWith("@"))
      continue;
    sig += (sig ? " " : "") + trimmed;
    if (trimmed.includes("{") || trimmed.includes(";") || trimmed.includes(")"))
      break;
  }

  const docLines: string[] = [];
  if (!triggeredByEnter)
    docLines.push(`${indent}/**`);
  else
    docLines.push(`${indent}/**`);

  docLines.push(`${indent} * TODO: describe.`);

  const methodMatch = sig.match(
    /(?:public|protected|private|static|final|synchronized|abstract|default|\s)+([\w<>\[\],.?]+)\s+([a-zA-Z_$][\w$]*)\s*\(([^)]*)\)/
  );
  if (methodMatch) {
    const returnType = methodMatch[1];
    const paramsRaw = methodMatch[3].trim();
    if (paramsRaw.length > 0) {
      for (const param of paramsRaw.split(",")) {
        const cleanParts = param.trim().split(/\s+/);
        const paramName = cleanParts[cleanParts.length - 1]?.replace(/[^a-zA-Z0-9_$]/g, "");
        if (paramName)
          docLines.push(`${indent} * @param ${paramName}`);
      }
    }
    if (returnType && returnType !== "void")
      docLines.push(`${indent} * @return `);
  }
  docLines.push(`${indent} */`);

  const docBlock = docLines.join("\n");
  const descCursor = ls + docBlock.indexOf("TODO: describe.");

  if (triggeredByEnter)
    return {
      text: `${text.slice(0, ls)}${docBlock}${text.slice(caretOffset)}`,
      selStart: descCursor,
      selEnd: descCursor + "TODO: describe.".length,
    };

  return {
    text: `${text.slice(0, ls)}${docBlock}\n${text.slice(ls)}`,
    selStart: descCursor,
    selEnd: descCursor + "TODO: describe.".length,
  };
}

export function tryExpandPostfix(
  text: string,
  caretOffset: number,
  tabUnit: string
): TextMutationResult | null {
  const ls = lineStartOffset(text, caretOffset);
  const before = text.slice(ls, caretOffset);
  const match = before.match(/^(\s*)(.+?)\.(sout|var|null|notnull|if|fori)$/);
  if (!match)
    return null;

  const indent = match[1];
  const expr = match[2].trim();
  const key = match[3];
  if (!expr)
    return null;

  let expanded = "";
  let cursorOffsetInExpanded = 0;

  switch (key) {
    case "sout":
      expanded = `${indent}System.out.println(${expr});`;
      cursorOffsetInExpanded = expanded.length;
      break;
    case "var":
      expanded = `${indent}var item = ${expr};`;
      cursorOffsetInExpanded = indent.length + "var ".length;
      break;
    case "null":
      expanded = `${indent}if (${expr} == null) {\n${indent}${tabUnit}\n${indent}}`;
      cursorOffsetInExpanded = expanded.indexOf("\n") + 1 + indent.length + tabUnit.length;
      break;
    case "notnull":
      expanded = `${indent}if (${expr} != null) {\n${indent}${tabUnit}\n${indent}}`;
      cursorOffsetInExpanded = expanded.indexOf("\n") + 1 + indent.length + tabUnit.length;
      break;
    case "if":
      expanded = `${indent}if (${expr}) {\n${indent}${tabUnit}\n${indent}}`;
      cursorOffsetInExpanded = expanded.indexOf("\n") + 1 + indent.length + tabUnit.length;
      break;
    case "fori":
      expanded = `${indent}for (int i = 0; i < ${expr}; i++) {\n${indent}${tabUnit}\n${indent}}`;
      cursorOffsetInExpanded = expanded.indexOf("\n") + 1 + indent.length + tabUnit.length;
      break;
    default:
      return null;
  }

  return {
    text: `${text.slice(0, ls)}${expanded}${text.slice(caretOffset)}`,
    selStart: ls + cursorOffsetInExpanded,
    selEnd: ls + cursorOffsetInExpanded,
  };
}

export function tryAutoPairKey(
  key: string,
  text: string,
  selStart: number,
  selEnd: number
): TextMutationResult | null {
  if ((key === ")" || key === "]" || key === "}" || key === "\"" || key === "'") &&
      selStart === selEnd &&
      text[selStart] === key)
    return { text, selStart: selStart + 1, selEnd: selStart + 1 };

  const close = AUTO_PAIRS[key];
  if (!close)
    return null;

  if (selStart !== selEnd) {
    const inner = text.slice(selStart, selEnd);
    return {
      text: `${text.slice(0, selStart)}${key}${inner}${close}${text.slice(selEnd)}`,
      selStart: selStart + 1,
      selEnd: selEnd + 1,
    };
  }

  const next = text[selStart];
  if (next && /[A-Za-z0-9_$]/.test(next))
    return null;

  return {
    text: `${text.slice(0, selStart)}${key}${close}${text.slice(selEnd)}`,
    selStart: selStart + 1,
    selEnd: selStart + 1,
  };
}

export function tryBackspaceEmptyPair(
  text: string,
  selStart: number,
  selEnd: number
): TextMutationResult | null {
  if (selStart !== selEnd || selStart <= 0)
    return null;
  const open = text[selStart - 1];
  const close = text[selStart];
  if (AUTO_PAIRS[open] && AUTO_PAIRS[open] === close)
    return {
      text: `${text.slice(0, selStart - 1)}${text.slice(selStart + 1)}`,
      selStart: selStart - 1,
      selEnd: selStart - 1,
    };
  return null;
}

export function expandSmartSelection(
  text: string,
  selStart: number,
  selEnd: number
): SelectionRange {
  const len = text.length;
  const isWord = (c: string | undefined) => !!c && /[A-Za-z0-9_$]/.test(c);

  if (selStart === selEnd) {
    let s = selStart;
    let e = selEnd;
    if (!isWord(text[s]) && isWord(text[s - 1]))
      s--;
    if (isWord(text[s])) {
      while (s > 0 && isWord(text[s - 1]))
        s--;
      e = s;
      while (e < len && isWord(text[e]))
        e++;
      if (e > s)
        return { start: s, end: e };
    }
  }

  // Try enclosing quotes or brackets
  const pairs: Array<[string, string]> = [["\"", "\""], ["'", "'"], ["(", ")"], ["[", "]"], ["{", "}"]];
  let best: SelectionRange | null = null;
  for (const [open, close] of pairs) {
    if (open === close)
      continue;
    let depth = 0;
    let openIdx = -1;
    for (let i = selStart - 1; i >= 0; i--) {
      if (text[i] === close)
        depth++;
      else if (text[i] === open) {
        if (depth === 0) {
          openIdx = i;
          break;
        }
        depth--;
      }
    }
    if (openIdx === -1)
      continue;
    depth = 0;
    let closeIdx = -1;
    for (let i = Math.max(openIdx + 1, selEnd); i < len; i++) {
      if (text[i] === open)
        depth++;
      else if (text[i] === close) {
        if (depth === 0) {
          closeIdx = i;
          break;
        }
        depth--;
      }
    }
    if (closeIdx === -1)
      continue;
    const candidate = selStart > openIdx + 1 || selEnd < closeIdx
      ? { start: openIdx + 1, end: closeIdx }
      : { start: openIdx, end: closeIdx + 1 };
    if (
      (candidate.start < selStart || candidate.end > selEnd) &&
      (!best || candidate.end - candidate.start < best.end - best.start)
    )
      best = candidate;
  }

  const ls = lineStartOffset(text, selStart);
  const le = lineEndOffset(text, selEnd);
  if ((ls < selStart || le > selEnd) && (!best || le - ls < best.end - best.start))
    return { start: ls, end: le };

  if (best)
    return best;

  return { start: 0, end: len };
}

const JAVA_KEYWORDS = new Set([
  "abstract", "assert", "boolean", "break", "byte", "case", "catch", "char", "class",
  "const", "continue", "default", "do", "double", "else", "enum", "extends", "final",
  "finally", "float", "for", "goto", "if", "implements", "import", "instanceof", "int",
  "interface", "long", "native", "new", "package", "private", "protected", "public",
  "record", "return", "sealed", "short", "static", "strictfp", "super", "switch",
  "synchronized", "this", "throw", "throws", "transient", "try", "var", "void",
  "volatile", "while", "yield", "permits", "non-sealed",
]);

const JAVA_LITERALS = new Set(["true", "false", "null"]);

export function tokenizeLineInstant(
  text: string,
  language: string | null
): HighlightSpan[] {
  if (!text)
    return [];

  const spans: HighlightSpan[] = [];
  const isJson = language === "json";
  let i = 0;

  while (i < text.length) {
    const ch = text[i];

    if (/\s/.test(ch)) {
      i++;
      continue;
    }

    if (!isJson && ch === "/" && text[i + 1] === "/") {
      spans.push({ start_col: i, end_col: text.length, token: "comment" });
      break;
    }

    if (!isJson && ch === "/" && text[i + 1] === "*") {
      const close = text.indexOf("*/", i + 2);
      const end = close === -1 ? text.length : close + 2;
      spans.push({ start_col: i, end_col: end, token: "comment" });
      i = end;
      continue;
    }

    if (ch === "\"" || (!isJson && ch === "'")) {
      const quote = ch;
      let j = i + 1;
      while (j < text.length) {
        if (text[j] === "\\" && j + 1 < text.length) {
          j += 2;
          continue;
        }
        if (text[j] === quote) {
          j++;
          break;
        }
        j++;
      }
      const after = text.slice(j).trimStart();
      const token = isJson && quote === "\"" && after.startsWith(":") ? "property" : "string";
      spans.push({ start_col: i, end_col: j, token });
      i = j;
      continue;
    }

    if (!isJson && ch === "@") {
      let j = i + 1;
      while (j < text.length && /[A-Za-z0-9_$]/.test(text[j]))
        j++;
      spans.push({ start_col: i, end_col: j, token: "keyword" });
      i = j;
      continue;
    }

    if (/[0-9]/.test(ch)) {
      let j = i + 1;
      while (j < text.length && /[0-9A-Fa-fxX_.LlFfDd]/.test(text[j]))
        j++;
      spans.push({ start_col: i, end_col: j, token: "constant" });
      i = j;
      continue;
    }

    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < text.length && /[A-Za-z0-9_$]/.test(text[j]))
        j++;
      const word = text.slice(i, j);
      let token = "variable";
      if (!isJson) {
        if (JAVA_KEYWORDS.has(word))
          token = "keyword";
        else if (JAVA_LITERALS.has(word))
          token = "constant";
        else if (text.slice(j).trimStart().startsWith("("))
          token = "function";
        else if (/^[A-Z]/.test(word))
          token = "type";
      } else if (JAVA_LITERALS.has(word)) {
        token = "constant";
      }
      spans.push({ start_col: i, end_col: j, token });
      i = j;
      continue;
    }

    if ("+-*/%=!<>&|^~?:".includes(ch)) {
      let j = i + 1;
      while (j < text.length && "+-*/%=!<>&|^~?:".includes(text[j]))
        j++;
      spans.push({ start_col: i, end_col: j, token: "operator" });
      i = j;
      continue;
    }

    i++;
  }

  return spans;
}

export function formatJavaLines(
  rawLines: string[],
  tabUnit: string,
  baseIndentCols = 0
): string[] {
  let depth = 0;
  let parenDepth = 0;
  let pendingSingleIndent = false;
  let inBlockComment = false;
  const out: string[] = [];
  const basePrefix = " ".repeat(Math.max(0, baseIndentCols));

  for (const raw of rawLines) {
    const trimmed = raw.trim();
    if (!trimmed) {
      out.push("");
      continue;
    }

    if (inBlockComment) {
      const extra = pendingSingleIndent ? 1 : 0;
      out.push(`${basePrefix}${tabUnit.repeat(depth + extra)}${trimmed.startsWith("*") ? ` ${trimmed}` : trimmed}`);
      if (trimmed.includes("*/"))
        inBlockComment = false;
      continue;
    }

    let leadingCloses = 0;
    for (let i = 0; i < trimmed.length; i++) {
      if (trimmed[i] === "}")
        leadingCloses++;
      else
        break;
    }

    if (leadingCloses > 0 || trimmed.startsWith("case ") || trimmed.startsWith("default:"))
      pendingSingleIndent = false;

    const isCaseLabel = /^(?:case\b.*:|default\s*:)/.test(trimmed);
    const continuationExtra = parenDepth > 0 ? 1 : 0;
    const singleExtra = pendingSingleIndent ? 1 : 0;
    const caseAdj = isCaseLabel ? -1 : 0;
    const lineDepth = Math.max(0, depth - leadingCloses + continuationExtra + singleExtra + caseAdj);
    out.push(`${basePrefix}${tabUnit.repeat(lineDepth)}${trimmed}`);

    let inString: string | null = null;
    let codeOnly = "";
    for (let i = 0; i < trimmed.length; i++) {
      const c = trimmed[i];
      const next = trimmed[i + 1];
      if (!inString && c === "/" && next === "/")
        break;
      if (!inString && c === "/" && next === "*") {
        const end = trimmed.indexOf("*/", i + 2);
        if (end === -1) {
          inBlockComment = true;
          break;
        }
        i = end + 1;
        continue;
      }
      if (!inString && (c === "\"" || c === "'")) {
        inString = c;
        codeOnly += c;
        continue;
      }
      if (inString) {
        if (c === "\\" && i + 1 < trimmed.length) {
          i++;
          continue;
        }
        if (c === inString)
          inString = null;
        continue;
      }
      codeOnly += c;
      if (c === "{")
        depth++;
      else if (c === "}")
        depth = Math.max(0, depth - 1);
      else if (c === "(")
        parenDepth++;
      else if (c === ")")
        parenDepth = Math.max(0, parenDepth - 1);
    }

    const cleanCode = codeOnly.trim();
    if (!cleanCode)
      continue;
    if (parenDepth === 0 && !cleanCode.endsWith("{") && !cleanCode.endsWith(";") && !cleanCode.endsWith("}") && !cleanCode.endsWith(":")) {
      const opensSingleControl = /^(?:else\s+if\s*\(|if\s*\(|for\s*\(|while\s*\(|else\b|do\b)/.test(cleanCode);
      pendingSingleIndent = opensSingleControl;
    } else if (pendingSingleIndent && (cleanCode.endsWith(";") || cleanCode.endsWith("{") || cleanCode.endsWith("}"))) {
      pendingSingleIndent = false;
    }
  }

  return out;
}

export function formatCodeTextOrSelection(
  text: string,
  selStart: number,
  selEnd: number,
  language: string | null,
  tabUnit: string,
  tabSize: number
): TextMutationResult {
  const hasSelection = selStart !== selEnd;

  if (!hasSelection) {
    if (language === "json") {
      try {
        const formatted = JSON.stringify(JSON.parse(text), null, tabSize);
        return { text: formatted, selStart: 0, selEnd: 0 };
      } catch {
        return { text, selStart, selEnd };
      }
    }
    const formatted = formatJavaLines(text.split("\n"), tabUnit, 0).join("\n");
    return {
      text: formatted,
      selStart: Math.min(selStart, formatted.length),
      selEnd: Math.min(selStart, formatted.length),
    };
  }

  const blockStart = lineStartOffset(text, selStart);
  const effectiveEnd = selEnd > selStart && text[selEnd - 1] === "\n" ? selEnd - 1 : selEnd;
  const blockEnd = lineEndOffset(text, effectiveEnd);
  const block = text.slice(blockStart, blockEnd);

  if (language === "json") {
    try {
      const parsed = JSON.parse(block);
      const formatted = JSON.stringify(parsed, null, tabSize);
      return {
        text: `${text.slice(0, blockStart)}${formatted}${text.slice(blockEnd)}`,
        selStart: blockStart,
        selEnd: blockStart + formatted.length,
      };
    } catch {
      return { text, selStart, selEnd };
    }
  }

  const lines = block.split("\n");
  const firstNonEmpty = lines.find((l) => l.trim().length > 0) ?? "";
  let baseCols = 0;
  for (let i = 0; i < firstNonEmpty.length; i++) {
    if (firstNonEmpty[i] === " ")
      baseCols++;
    else if (firstNonEmpty[i] === "\t")
      baseCols += tabSize;
    else
      break;
  }

  const formattedBlock = formatJavaLines(lines, tabUnit, baseCols).join("\n");
  return {
    text: `${text.slice(0, blockStart)}${formattedBlock}${text.slice(blockEnd)}`,
    selStart: blockStart,
    selEnd: blockStart + formattedBlock.length,
  };
}
