import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

export interface TooltipProps {
  content: string;
  shortcut?: string;
  detail?: string;
  side?: "top" | "bottom" | "left" | "right";
  delayMs?: number;
  disabled?: boolean;
  children: React.ReactElement;
}

export const Tooltip: React.FC<TooltipProps> = ({
  content,
  shortcut,
  detail,
  side = "bottom",
  delayMs = 320,
  disabled = false,
  children,
}) => {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number; ready: boolean }>({
    top: 0,
    left: 0,
    ready: false,
  });
  const anchorRef = useRef<HTMLSpanElement | null>(null);
  const tipRef = useRef<HTMLDivElement | null>(null);
  const timerRef = useRef<number | null>(null);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const hide = useCallback(() => {
    clearTimer();
    setOpen(false);
    setPos((p) => (p.ready ? { ...p, ready: false } : p));
  }, [clearTimer]);

  const show = useCallback(() => {
    if (disabled || !content)
      return;
    clearTimer();
    timerRef.current = window.setTimeout(() => setOpen(true), delayMs);
  }, [clearTimer, content, delayMs, disabled]);

  useEffect(() => clearTimer, [clearTimer]);

  useEffect(() => {
    if (!open)
      return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape")
        hide();
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("pointerdown", hide, true);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("pointerdown", hide, true);
    };
  }, [open, hide]);

  useLayoutEffect(() => {
    if (!open || !anchorRef.current || !tipRef.current)
      return;
    const a = anchorRef.current.getBoundingClientRect();
    const t = tipRef.current.getBoundingClientRect();
    const gap = 7;
    const pad = 8;

    let top = 0;
    let left = 0;
    if (side === "top") {
      top = a.top - t.height - gap;
      left = a.left + (a.width - t.width) / 2;
      if (top < pad)
        top = a.bottom + gap;
    } else if (side === "left") {
      top = a.top + (a.height - t.height) / 2;
      left = a.left - t.width - gap;
      if (left < pad)
        left = a.right + gap;
    } else if (side === "right") {
      top = a.top + (a.height - t.height) / 2;
      left = a.right + gap;
      if (left + t.width > window.innerWidth - pad)
        left = a.left - t.width - gap;
    } else {
      top = a.bottom + gap;
      left = a.left + (a.width - t.width) / 2;
      if (top + t.height > window.innerHeight - pad)
        top = a.top - t.height - gap;
    }

    left = Math.max(pad, Math.min(left, window.innerWidth - t.width - pad));
    top = Math.max(pad, Math.min(top, window.innerHeight - t.height - pad));
    setPos({ top, left, ready: true });
  }, [open, side, content, shortcut, detail]);

  return (
    <span
      ref={anchorRef}
      className="kava-tooltip-anchor"
      onMouseEnter={show}
      onMouseLeave={hide}
      onFocus={show}
      onBlur={hide}
      onPointerDown={hide}
    >
      {children}
      {open &&
        createPortal(
          <div
            ref={tipRef}
            role="tooltip"
            className={`kava-tooltip ${pos.ready ? "is-ready" : ""}`}
            style={{ top: pos.top, left: pos.left }}
          >
            <div className="kava-tooltip-row">
              <span className="kava-tooltip-label">{content}</span>
              {shortcut && <kbd className="kava-tooltip-kbd">{shortcut}</kbd>}
            </div>
            {detail && <div className="kava-tooltip-detail">{detail}</div>}
          </div>,
          document.body
        )}
    </span>
  );
};
