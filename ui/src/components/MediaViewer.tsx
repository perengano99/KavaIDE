import React, { useCallback, useEffect, useRef, useState } from "react";
import { readMediaFile } from "../api/tauri";
import { Icon } from "../icons/Icon";
import { Tooltip } from "./Tooltip";
import { formatBytes, MediaKind } from "../utils/media";

interface MediaViewerProps {
  filePath: string;
  kind: MediaKind;
}

type StageBackdrop = "checker" | "dark" | "light";

const MIN_ZOOM = 0.1;
const MAX_ZOOM = 16;

function clampZoom(z: number): number {
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, z));
}

export function MediaViewer({ filePath, kind }: MediaViewerProps) {
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [mime, setMime] = useState<string>("");
  const [sizeBytes, setSizeBytes] = useState<number>(0);
  const [error, setError] = useState<string | null>(null);
  const [naturalSize, setNaturalSize] = useState<{ w: number; h: number } | null>(null);
  const [zoom, setZoom] = useState<number>(1);
  const [fitMode, setFitMode] = useState<boolean>(true);
  const [pan, setPan] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [dragging, setDragging] = useState<boolean>(false);
  const [backdrop, setBackdrop] = useState<StageBackdrop>("checker");
  const stageRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let cancelled = false;
    let objectUrl: string | null = null;
    setBlobUrl(null);
    setError(null);
    setNaturalSize(null);
    setPan({ x: 0, y: 0 });
    setFitMode(true);
    setZoom(1);

    readMediaFile(filePath)
      .then((payload) => {
        if (cancelled)
          return;
        const blob = new Blob([new Uint8Array(payload.bytes)], { type: payload.mime });
        objectUrl = URL.createObjectURL(blob);
        setMime(payload.mime);
        setSizeBytes(payload.size_bytes);
        setBlobUrl(objectUrl);
      })
      .catch((err) => {
        if (!cancelled)
          setError(String(err));
      });

    return () => {
      cancelled = true;
      if (objectUrl)
        URL.revokeObjectURL(objectUrl);
    };
  }, [filePath]);

  const computeFitZoom = useCallback((natW: number, natH: number): number => {
    const stage = stageRef.current;
    if (!stage || natW <= 0 || natH <= 0)
      return 1;
    const availW = Math.max(80, stage.clientWidth - 48);
    const availH = Math.max(80, stage.clientHeight - 72);
    return clampZoom(Math.min(1, availW / natW, availH / natH));
  }, []);

  useEffect(() => {
    if (kind !== "image" || !fitMode || !naturalSize)
      return;
    const applyFit = () => {
      setZoom(computeFitZoom(naturalSize.w, naturalSize.h));
      setPan({ x: 0, y: 0 });
    };
    applyFit();
    const stage = stageRef.current;
    if (!stage)
      return;
    const ro = new ResizeObserver(applyFit);
    ro.observe(stage);
    return () => ro.disconnect();
  }, [kind, fitMode, naturalSize, computeFitZoom]);

  const applyZoomFactor = useCallback(
    (factor: number, clientX?: number, clientY?: number) => {
      const stage = stageRef.current;
      setFitMode(false);
      setZoom((prev) => {
        const next = clampZoom(prev * factor);
        if (stage && clientX !== undefined && clientY !== undefined && prev > 0) {
          const rect = stage.getBoundingClientRect();
          const cx = clientX - (rect.left + rect.width / 2);
          const cy = clientY - (rect.top + rect.height / 2);
          const ratio = next / prev;
          setPan((p) => ({
            x: cx - (cx - p.x) * ratio,
            y: cy - (cy - p.y) * ratio,
          }));
        }
        return next;
      });
    },
    []
  );

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage || kind !== "image")
      return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.14 : 1 / 1.14;
      applyZoomFactor(factor, e.clientX, e.clientY);
    };
    stage.addEventListener("wheel", onWheel, { passive: false });
    return () => stage.removeEventListener("wheel", onWheel);
  }, [kind, blobUrl, applyZoomFactor]);

  const handleStageMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    if (kind !== "image" || e.button !== 0)
      return;
    e.preventDefault();
    setDragging(true);
    const startX = e.clientX;
    const startY = e.clientY;
    const basePan = pan;

    const onMove = (ev: MouseEvent) => {
      setPan({
        x: basePan.x + (ev.clientX - startX),
        y: basePan.y + (ev.clientY - startY),
      });
    };
    const onUp = () => {
      setDragging(false);
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  const handleDoubleClick = () => {
    if (kind !== "image" || !naturalSize)
      return;
    if (fitMode || Math.abs(zoom - 1) > 0.02) {
      setFitMode(false);
      setZoom(1);
      setPan({ x: 0, y: 0 });
    } else {
      setFitMode(true);
      setPan({ x: 0, y: 0 });
    }
  };

  const cycleBackdrop = () => {
    setBackdrop((b) => (b === "checker" ? "dark" : b === "dark" ? "light" : "checker"));
  };

  if (error)
    return (
      <div className="media-viewer-status">
        <span>{error}</span>
      </div>
    );

  if (!blobUrl)
    return (
      <div className="media-viewer-status">
        <span>Cargando media...</span>
      </div>
    );

  const zoomPct = Math.round(zoom * 100);
  const fileName = filePath.split(/[\\/]/).pop() ?? filePath;

  return (
    <div className="media-viewer">
      {kind === "image" ? (
        <div
          ref={stageRef}
          className={`media-stage bg-${backdrop} ${dragging ? "is-dragging" : ""}`}
          onMouseDown={handleStageMouseDown}
          onDoubleClick={handleDoubleClick}
        >
          <img
            src={blobUrl}
            alt={fileName}
            draggable={false}
            className={`media-img ${zoom > 2 ? "is-pixelated" : ""}`}
            style={{
              transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
            }}
            onLoad={(e) => {
              const img = e.currentTarget;
              setNaturalSize({ w: img.naturalWidth, h: img.naturalHeight });
            }}
          />
          <div className="media-toolbar" onMouseDown={(e) => e.stopPropagation()}>
            <Tooltip content="Alejar" side="top">
              <button
                type="button"
                className="kava-icon-btn sm"
                onClick={() => applyZoomFactor(1 / 1.25)}
                aria-label="Alejar"
              >
                <Icon name="action.remove" size="xs" />
              </button>
            </Tooltip>
            <span className="media-zoom-readout">{zoomPct}%</span>
            <Tooltip content="Acercar" side="top">
              <button
                type="button"
                className="kava-icon-btn sm"
                onClick={() => applyZoomFactor(1.25)}
                aria-label="Acercar"
              >
                <Icon name="action.add" size="xs" />
              </button>
            </Tooltip>
            <span className="media-toolbar-sep" />
            <Tooltip content="Encuadrar en ventana" side="top">
              <button
                type="button"
                className={`kava-icon-btn sm ${fitMode ? "is-active" : ""}`}
                onClick={() => {
                  setFitMode(true);
                  setPan({ x: 0, y: 0 });
                }}
                aria-label="Encuadrar en ventana"
              >
                <Icon name="editor.fit-screen" size="xs" />
              </button>
            </Tooltip>
            <Tooltip content="Tamaño real (100%)" side="top">
              <button
                type="button"
                className={`kava-icon-btn sm ${!fitMode && zoomPct === 100 ? "is-active" : ""}`}
                onClick={() => {
                  setFitMode(false);
                  setZoom(1);
                  setPan({ x: 0, y: 0 });
                }}
                aria-label="Tamaño real (100%)"
              >
                <Icon name="editor.actual-size" size="xs" />
              </button>
            </Tooltip>
            <Tooltip content={`Fondo: ${backdrop}`} side="top">
              <button
                type="button"
                className="kava-icon-btn sm"
                onClick={cycleBackdrop}
                aria-label="Cambiar fondo"
              >
                <Icon name="nav.theme-palette" size="xs" />
              </button>
            </Tooltip>
            <span className="media-toolbar-sep" />
            <span className="media-meta-text">
              {naturalSize ? `${naturalSize.w}×${naturalSize.h}` : "..."} · {formatBytes(sizeBytes)} ·{" "}
              {mime.replace("image/", "").toUpperCase()}
            </span>
          </div>
        </div>
      ) : kind === "video" ? (
        <div className="media-stage bg-dark media-av-stage">
          <video className="media-video" src={blobUrl} controls />
          <div className="media-av-meta">
            {fileName} · {formatBytes(sizeBytes)} · {mime}
          </div>
        </div>
      ) : (
        <div className="media-stage bg-dark media-av-stage">
          <div className="media-audio-card">
            <div className="media-audio-title">{fileName}</div>
            <div className="media-audio-sub">
              {formatBytes(sizeBytes)} · {mime}
            </div>
            <audio className="media-audio" src={blobUrl} controls />
          </div>
        </div>
      )}
    </div>
  );
}
