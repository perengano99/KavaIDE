import { ReactNode, useEffect, useRef, useState } from "react";
import { t } from "../i18n";

interface ModalSize {
  width: number;
  height: number;
}

interface ModalWindowProps {
  className?: string;
  storageKey?: string;
  defaultSize?: ModalSize;
  minSize?: ModalSize;
  header: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
}

function clampSize(size: ModalSize, min: ModalSize): ModalSize {
  const maxW = Math.max(min.width, Math.floor(window.innerWidth * 0.94));
  const maxH = Math.max(min.height, Math.floor(window.innerHeight * 0.88));
  return {
    width: Math.min(maxW, Math.max(min.width, Math.round(size.width))),
    height: Math.min(maxH, Math.max(min.height, Math.round(size.height))),
  };
}

function loadSavedSize(storageKey: string | undefined, fallback: ModalSize | undefined, min: ModalSize): ModalSize | null {
  if (!fallback)
    return null;
  if (!storageKey)
    return clampSize(fallback, min);
  try {
    const raw = localStorage.getItem(`kavaide.modalSize.${storageKey}`);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<ModalSize>;
      if (typeof parsed.width === "number" && typeof parsed.height === "number")
        return clampSize({ width: parsed.width, height: parsed.height }, min);
    }
  } catch {
    // ignore storage errors
  }
  return clampSize(fallback, min);
}

export function ModalWindow({
  className = "",
  storageKey,
  defaultSize,
  minSize = { width: 420, height: 360 },
  header,
  children,
  footer,
}: ModalWindowProps) {
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const [resizing, setResizing] = useState(false);
  const [size, setSize] = useState<ModalSize | null>(() => loadSavedSize(storageKey, defaultSize, minSize));
  const dragOrigin = useRef<{ startX: number; startY: number; baseX: number; baseY: number } | null>(null);
  const resizeOrigin = useRef<{ startX: number; startY: number; baseW: number; baseH: number } | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const card = cardRef.current;
    if (!card)
      return;

    const getFocusable = () =>
      Array.from(
        card.querySelectorAll<HTMLElement>(
          'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])',
        ),
      );

    if (!card.contains(document.activeElement)) {
      const first = getFocusable()[0];
      if (first)
        first.focus();
      else
        card.focus();
    }

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Tab")
        return;
      const items = getFocusable();
      if (items.length === 0) {
        e.preventDefault();
        card.focus();
        return;
      }
      const first = items[0];
      const last = items[items.length - 1];
      if (e.shiftKey) {
        if (document.activeElement === first || !card.contains(document.activeElement)) {
          e.preventDefault();
          last.focus();
        }
      } else if (document.activeElement === last || !card.contains(document.activeElement)) {
        e.preventDefault();
        first.focus();
      }
    };

    const onFocusIn = (e: FocusEvent) => {
      if (card.contains(e.target as Node))
        return;
      const first = getFocusable()[0];
      if (first)
        first.focus();
      else
        card.focus();
    };

    window.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("focusin", onFocusIn, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("focusin", onFocusIn, true);
    };
  }, []);

  useEffect(() => {
    if (!dragging)
      return;

    const onMouseMove = (e: MouseEvent) => {
      if (!dragOrigin.current)
        return;
      const dx = e.clientX - dragOrigin.current.startX;
      const dy = e.clientY - dragOrigin.current.startY;
      setOffset({
        x: dragOrigin.current.baseX + dx,
        y: dragOrigin.current.baseY + dy,
      });
    };

    const onMouseUp = () => {
      setDragging(false);
      dragOrigin.current = null;
    };

    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", onMouseUp);
    return () => {
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", onMouseUp);
    };
  }, [dragging]);

  useEffect(() => {
    if (!resizing)
      return;

    const onMouseMove = (e: MouseEvent) => {
      if (!resizeOrigin.current)
        return;
      const dx = e.clientX - resizeOrigin.current.startX;
      const dy = e.clientY - resizeOrigin.current.startY;
      setSize(clampSize({
        width: resizeOrigin.current.baseW + dx,
        height: resizeOrigin.current.baseH + dy,
      }, minSize));
    };

    const onMouseUp = () => {
      setResizing(false);
      resizeOrigin.current = null;
      if (storageKey && cardRef.current) {
        try {
          const rect = cardRef.current.getBoundingClientRect();
          localStorage.setItem(
            `kavaide.modalSize.${storageKey}`,
            JSON.stringify({ width: Math.round(rect.width), height: Math.round(rect.height) }),
          );
        } catch {
          // ignore storage errors
        }
      }
    };

    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", onMouseUp);
    return () => {
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", onMouseUp);
    };
  }, [resizing, minSize, storageKey]);

  const handleDragMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    if (e.button !== 0)
      return;
    const target = e.target as HTMLElement;
    if (target.closest("button, input, select, textarea, a, label"))
      return;
    dragOrigin.current = {
      startX: e.clientX,
      startY: e.clientY,
      baseX: offset.x,
      baseY: offset.y,
    };
    setDragging(true);
  };

  const handleResizeMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    if (e.button !== 0 || !cardRef.current)
      return;
    e.preventDefault();
    e.stopPropagation();
    const rect = cardRef.current.getBoundingClientRect();
    resizeOrigin.current = {
      startX: e.clientX,
      startY: e.clientY,
      baseW: rect.width,
      baseH: rect.height,
    };
    setResizing(true);
  };

  const handleBackdropMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    if (e.target === e.currentTarget) {
      e.preventDefault();
      cardRef.current?.focus();
    }
  };

  return (
    <div className="modal-backdrop" onMouseDown={handleBackdropMouseDown}>
      <div
        className="modal-window-wrap"
        style={{ transform: `translate3d(${offset.x}px, ${offset.y}px, 0)` }}
      >
        <div
          className={`modal-drag-strip ${dragging ? "dragging" : ""}`}
          onMouseDown={handleDragMouseDown}
          title={t("modal.dragHint")}
        />
        <div
          ref={cardRef}
          className={`modal-card ${className}`.trim()}
          style={size ? { width: `${size.width}px`, height: `${size.height}px` } : undefined}
          role="dialog"
          aria-modal="true"
          tabIndex={-1}
        >
          <div className="modal-header">
            {header}
          </div>
          {children}
          {footer}
          {size && (
            <div
              className="modal-resize-handle"
              onMouseDown={handleResizeMouseDown}
            />
          )}
        </div>
      </div>
    </div>
  );
}
