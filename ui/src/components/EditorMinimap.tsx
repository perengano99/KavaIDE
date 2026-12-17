import React, { useCallback, useEffect, useRef, useState } from "react";
import { ViewportLine } from "../api/tauri";

interface EditorMinimapProps {
  lines: ViewportLine[];
  totalLines: number;
  startLine: number;
  scrollTop: number;
  clientHeight: number;
  scrollHeight: number;
  contentHeight: number;
  onScrollTo: (scrollTop: number) => void;
}

const TOKEN_VAR_MAP: Record<string, string> = {
  keyword: "--tok-keyword",
  type: "--tok-type",
  function: "--tok-function",
  string: "--tok-string",
  constant: "--tok-constant",
  comment: "--tok-comment",
  operator: "--tok-operator",
  property: "--tok-property",
  variable: "--tok-variable",
};

const MAX_RENDER_COLS = 96;

interface CachedPalette {
  styleSig: string;
  fallback: string;
  tokens: Record<string, string>;
}

export const EditorMinimap = React.memo(function EditorMinimap({
  lines,
  totalLines,
  startLine,
  scrollTop,
  clientHeight,
  scrollHeight,
  contentHeight,
  onScrollTo,
}: EditorMinimapProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const paletteRef = useRef<CachedPalette | null>(null);
  const [size, setSize] = useState({ width: 84, height: 300 });
  const draggingRef = useRef(false);

  useEffect(() => {
    const el = containerRef.current;
    if (!el)
      return;
    const update = () => {
      const w = el.clientWidth;
      const h = el.clientHeight;
      if (w > 0 && h > 0)
        setSize((prev) => (prev.width === w && prev.height === h ? prev : { width: w, height: h }));
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const lineCount = Math.max(1, totalLines);
  const rowStep = lineCount * 3 <= size.height ? 3 : Math.max(1, size.height / lineCount);
  const mapHeight = Math.min(size.height, Math.max(lineCount * rowStep, 24));
  const safeScrollHeight = Math.max(1, scrollHeight, contentHeight);
  const visibleRatio = Math.min(1, Math.max(0.04, clientHeight / safeScrollHeight));
  const sliderHeight = Math.max(18, Math.round(mapHeight * visibleRatio));
  const maxScroll = Math.max(0, safeScrollHeight - clientHeight);
  const sliderTravel = Math.max(0, mapHeight - sliderHeight);
  const sliderTop = maxScroll > 0 ? (scrollTop / maxScroll) * sliderTravel : 0;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas)
      return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = size.width;
    const h = size.height;
    const targetW = Math.max(1, Math.floor(w * dpr));
    const targetH = Math.max(1, Math.floor(h * dpr));
    if (canvas.width !== targetW)
      canvas.width = targetW;
    if (canvas.height !== targetH)
      canvas.height = targetH;

    const ctx = canvas.getContext("2d");
    if (!ctx)
      return;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const rootEl = document.documentElement;
    const styleSig = rootEl.getAttribute("style") ?? "";
    if (!paletteRef.current || paletteRef.current.styleSig !== styleSig) {
      const styles = getComputedStyle(rootEl);
      const fallback = styles.getPropertyValue("--text").trim() || "#E2E8F0";
      const tokens: Record<string, string> = {};
      for (const [tok, cssVar] of Object.entries(TOKEN_VAR_MAP))
        tokens[tok] = styles.getPropertyValue(cssVar).trim() || fallback;
      paletteRef.current = { styleSig, fallback, tokens };
    }
    const { fallback, tokens } = paletteRef.current;

    const padX = 7;
    const usableW = Math.max(8, w - padX * 2);
    const barH = rowStep >= 2.5 ? 2 : 1;

    ctx.globalAlpha = 0.85;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const text = line.text;
      if (!text || !text.trim())
        continue;

      const y = Math.round((startLine + i) * rowStep);
      if (y > h)
        break;
      if (y + barH < 0)
        continue;

      if (line.spans.length === 0) {
        const trimmedStart = text.search(/\S/);
        if (trimmedStart < 0)
          continue;
        const x = Math.round(padX + (Math.min(trimmedStart, MAX_RENDER_COLS) / MAX_RENDER_COLS) * usableW);
        const len = Math.min(text.length - trimmedStart, MAX_RENDER_COLS - trimmedStart);
        const bw = Math.max(2, Math.round((len / MAX_RENDER_COLS) * usableW));
        ctx.fillStyle = fallback;
        ctx.fillRect(x, y, bw, barH);
        continue;
      }

      for (let s = 0; s < line.spans.length; s++) {
        const span = line.spans[s];
        if (span.start_col >= MAX_RENDER_COLS)
          continue;
        const startCol = Math.max(0, span.start_col);
        const endCol = Math.min(MAX_RENDER_COLS, span.end_col);
        if (endCol <= startCol)
          continue;
        const x = Math.round(padX + (startCol / MAX_RENDER_COLS) * usableW);
        const bw = Math.max(2, Math.round(((endCol - startCol) / MAX_RENDER_COLS) * usableW));
        ctx.fillStyle = tokens[span.token] ?? fallback;
        ctx.fillRect(x, y, bw, barH);
      }
    }
    ctx.globalAlpha = 1;
  }, [lines, totalLines, startLine, rowStep, size.width, size.height]);

  const jumpToClientY = useCallback(
    (clientY: number) => {
      const el = containerRef.current;
      if (!el || maxScroll <= 0)
        return;
      const rect = el.getBoundingClientRect();
      const relY = clientY - rect.top - sliderHeight / 2;
      const ratio = sliderTravel > 0 ? Math.min(1, Math.max(0, relY / sliderTravel)) : 0;
      onScrollTo(ratio * maxScroll);
    },
    [maxScroll, sliderHeight, sliderTravel, onScrollTo]
  );

  const handleMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    if (e.button !== 0)
      return;
    e.preventDefault();
    draggingRef.current = true;
    jumpToClientY(e.clientY);

    const onMove = (moveEvent: MouseEvent) => {
      if (draggingRef.current)
        jumpToClientY(moveEvent.clientY);
    };
    const onUp = () => {
      draggingRef.current = false;
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  return (
    <div
      ref={containerRef}
      className="editor-minimap"
      onMouseDown={handleMouseDown}
      title="Code overview — click or drag to scroll"
      aria-label="Code minimap"
    >
      <canvas ref={canvasRef} className="editor-minimap-canvas" />
      {maxScroll > 0 && (
        <div
          className="minimap-slider"
          style={{
            height: `${sliderHeight}px`,
            transform: `translateY(${Math.round(sliderTop)}px)`,
          }}
        />
      )}
    </div>
  );
});
