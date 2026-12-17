import { useEffect, useState } from "react";
import { Icon } from "../icons/Icon";
import { Tooltip } from "./Tooltip";
import {
  BreakpointSpec,
  dapContinue,
  dapEvaluate,
  dapHotCodeReplace,
  dapPause,
  dapScopes,
  dapStackTrace,
  dapStepInto,
  dapStepOut,
  dapStepOver,
  dapStopDebug,
  dapThreads,
  dapVariables,
  DebugSessionState,
  DebugThread,
  Scope,
  StackFrame,
  Variable,
} from "../api/tauri";

interface DebugPanelProps {
  debugState: DebugSessionState;
  breakpoints: BreakpointSpec[];
  debugLogs: string[];
  onNavigateLocation: (path: string, line: number) => void;
  onPausedLocation: (path: string | null, line: number | null) => void;
  onRemoveBreakpoint: (path: string, line: number) => void;
  onEditBreakpointCondition: (path: string, line: number) => void;
}

interface WatchEntry {
  expr: string;
  result: string;
  error?: string;
}

export function DebugPanel({
  debugState,
  breakpoints,
  debugLogs,
  onNavigateLocation,
  onPausedLocation,
  onRemoveBreakpoint,
  onEditBreakpointCondition,
}: DebugPanelProps) {
  const [threads, setThreads] = useState<DebugThread[]>([]);
  const [activeThread, setActiveThread] = useState<number | null>(null);
  const [frames, setFrames] = useState<StackFrame[]>([]);
  const [activeFrame, setActiveFrame] = useState<number | null>(null);
  const [scopes, setScopes] = useState<Scope[]>([]);
  const [varsByRef, setVarsByRef] = useState<Record<number, Variable[]>>({});
  const [expandedRefs, setExpandedRefs] = useState<Record<number, boolean>>({});
  const [watchInput, setWatchInput] = useState("");
  const [watches, setWatches] = useState<WatchEntry[]>([]);
  const [hcrNotice, setHcrNotice] = useState<string | null>(null);

  const isPaused = debugState.status === "Paused";
  const isActive =
    debugState.status === "Running" ||
    debugState.status === "Paused" ||
    debugState.status === "Launching";

  const pausedThreadId = isPaused ? debugState.thread_id : activeThread ?? 1;

  useEffect(() => {
    if (!isPaused) {
      if (debugState.status !== "Running") {
        setThreads([]);
        setFrames([]);
        setScopes([]);
        setVarsByRef({});
      }
      onPausedLocation(null, null);
      return;
    }

    const tid = debugState.thread_id;
    setActiveThread(tid);
    dapThreads().then(setThreads).catch(() => {});
    dapStackTrace(tid)
      .then((list) => {
        setFrames(list);
        if (list.length > 0) {
          setActiveFrame(list[0].id);
          if (list[0].path)
            onPausedLocation(list[0].path, list[0].line);
        }
      })
      .catch(() => {});
  }, [debugState, isPaused, onPausedLocation]);

  useEffect(() => {
    if (!isPaused || activeFrame === null)
      return;
    dapScopes(activeFrame)
      .then(async (scList) => {
        setScopes(scList);
        const nextMap: Record<number, Variable[]> = {};
        for (const sc of scList)
          if (!sc.expensive)
            nextMap[sc.variables_reference] = await dapVariables(sc.variables_reference).catch(
              () => []
            );
        setVarsByRef(nextMap);
      })
      .catch(() => {});
  }, [isPaused, activeFrame]);

  const toggleExpandVar = async (varRef: number) => {
    if (varRef === 0)
      return;
    const isOpen = !!expandedRefs[varRef];
    if (!isOpen && !varsByRef[varRef]) {
      const children = await dapVariables(varRef).catch(() => []);
      setVarsByRef((prev) => ({ ...prev, [varRef]: children }));
    }
    setExpandedRefs((prev) => ({ ...prev, [varRef]: !isOpen }));
  };

  const handleSelectThread = async (tid: number) => {
    setActiveThread(tid);
    const list = await dapStackTrace(tid).catch(() => []);
    setFrames(list);
    if (list.length > 0)
      setActiveFrame(list[0].id);
  };

  const handleEvaluate = async () => {
    const expr = watchInput.trim();
    if (!expr)
      return;
    setWatchInput("");
    try {
      const res = await dapEvaluate(expr, activeFrame);
      setWatches((prev) => [{ expr, result: res.result }, ...prev]);
    } catch (e) {
      setWatches((prev) => [{ expr, result: "", error: String(e) }, ...prev]);
    }
  };

  const handleHcr = async () => {
    try {
      const res = await dapHotCodeReplace();
      setHcrNotice(res.message);
    } catch (e) {
      setHcrNotice(String(e));
    }
  };

  const renderVariables = (vars: Variable[], depth = 0) =>
    vars.map((v, idx) => (
      <div key={`${v.name}-${idx}`} style={{ paddingLeft: `${depth * 12}px` }}>
        <div
          className={`debug-var-row ${v.variables_reference > 0 ? "expandable" : ""}`}
          onClick={() => toggleExpandVar(v.variables_reference)}
        >
          <span className="var-arrow">
            {v.variables_reference > 0 ? (
              <Icon
                name="action.chevron-right"
                size="xs"
                rotate={expandedRefs[v.variables_reference] ? 90 : 0}
                tone="muted"
              />
            ) : (
              " "
            )}
          </span>
          <span className="var-name">{v.name}</span>
          {v.var_type && <span className="var-type">:{v.var_type}</span>}
          <span className="var-eq">=</span>
          <span className="var-val">{v.value}</span>
        </div>
        {expandedRefs[v.variables_reference] &&
          varsByRef[v.variables_reference] &&
          renderVariables(varsByRef[v.variables_reference], depth + 1)}
      </div>
    ));

  return (
    <div className="debug-panel">
      <div className="debug-toolbar">
        <span className={`debug-badge state-${debugState.status.toLowerCase()}`}>
          {debugState.status === "Paused"
            ? `Paused (${debugState.reason})`
            : debugState.status}
        </span>
        <Tooltip content="Continuar (Resume)" shortcut="F5" side="bottom">
          <button
            type="button"
            className="kava-icon-btn sm"
            disabled={!isPaused}
            onClick={() => dapContinue(pausedThreadId)}
            aria-label="Continue"
          >
            <Icon name="debug.continue" size="sm" tone="run" />
          </button>
        </Tooltip>
        <Tooltip content="Pausar" side="bottom">
          <button
            type="button"
            className="kava-icon-btn sm"
            disabled={debugState.status !== "Running"}
            onClick={() => dapPause(pausedThreadId)}
            aria-label="Pause"
          >
            <Icon name="debug.pause" size="sm" tone="warn" />
          </button>
        </Tooltip>
        <Tooltip content="Step Over" shortcut="F10" side="bottom">
          <button
            type="button"
            className="kava-icon-btn sm"
            disabled={!isPaused}
            onClick={() => dapStepOver(pausedThreadId)}
            aria-label="Step Over"
          >
            <Icon name="debug.step-over" size="sm" />
          </button>
        </Tooltip>
        <Tooltip content="Step Into" shortcut="F11" side="bottom">
          <button
            type="button"
            className="kava-icon-btn sm"
            disabled={!isPaused}
            onClick={() => dapStepInto(pausedThreadId)}
            aria-label="Step Into"
          >
            <Icon name="debug.step-into" size="sm" />
          </button>
        </Tooltip>
        <Tooltip content="Step Out" shortcut="Shift+F11" side="bottom">
          <button
            type="button"
            className="kava-icon-btn sm"
            disabled={!isPaused}
            onClick={() => dapStepOut(pausedThreadId)}
            aria-label="Step Out"
          >
            <Icon name="debug.step-out" size="sm" />
          </button>
        </Tooltip>
        <Tooltip content="Hot Code Replace (HCR)" side="bottom">
          <button
            type="button"
            className="kava-icon-btn sm"
            disabled={!isActive}
            onClick={handleHcr}
            aria-label="Hot Code Replace"
          >
            <Icon name="debug.hcr" size="sm" tone="debug" />
          </button>
        </Tooltip>
        <Tooltip content="Detener depuración" side="bottom">
          <button
            type="button"
            className="kava-icon-btn sm"
            disabled={!isActive}
            onClick={() => dapStopDebug()}
            aria-label="Stop"
          >
            <Icon name="run.stop" size="sm" tone="stop" />
          </button>
        </Tooltip>
        {hcrNotice && <span className="hcr-notice">{hcrNotice}</span>}
      </div>

      <div className="debug-columns">
        <div className="debug-col">
          <div className="debug-col-title">Threads & Call Stack</div>
          {threads.length > 0 && (
            <select
              className="thread-select"
              value={activeThread ?? threads[0].id}
              onChange={(e) => handleSelectThread(Number(e.target.value))}
            >
              {threads.map((t) => (
                <option key={t.id} value={t.id}>
                  #{t.id} {t.name}
                </option>
              ))}
            </select>
          )}
          <div className="debug-scroll">
            {frames.map((f) => (
              <div
                key={f.id}
                className={`frame-row ${f.id === activeFrame ? "active" : ""}`}
                onClick={() => {
                  setActiveFrame(f.id);
                  if (f.path)
                    onNavigateLocation(f.path, f.line);
                }}
              >
                <span>{f.name}</span>
                {f.path && (
                  <span className="frame-loc">
                    {f.path.split(/[/\\]/).pop()}:{f.line}
                  </span>
                )}
              </div>
            ))}
            {frames.length === 0 && (
              <div className="empty-hint">No active stack frames.</div>
            )}
          </div>
        </div>

        <div className="debug-col">
          <div className="debug-col-title">Variables & Watches</div>
          <div className="watch-bar">
            <input
              value={watchInput}
              onChange={(e) => setWatchInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter")
                  handleEvaluate();
              }}
              placeholder="Evaluate expression..."
            />
            <Tooltip content="Evaluar expresión" side="top">
              <button
                type="button"
                className="kava-icon-btn sm"
                disabled={!isPaused}
                onClick={handleEvaluate}
                aria-label="Evaluar expresión"
              >
                <Icon name="debug.evaluate" size="sm" />
              </button>
            </Tooltip>
          </div>
          <div className="debug-scroll">
            {watches.map((w, idx) => (
              <div key={idx} className="watch-row">
                <strong>{w.expr}</strong> ={" "}
                <span className={w.error ? "err-text" : "var-val"}>
                  {w.error || w.result}
                </span>
              </div>
            ))}
            {scopes.map((sc) => (
              <div key={sc.variables_reference} className="scope-block">
                <div className="scope-name">{sc.name}</div>
                {renderVariables(varsByRef[sc.variables_reference] ?? [])}
              </div>
            ))}
          </div>
        </div>

        <div className="debug-col">
          <div className="debug-col-title">Breakpoints ({breakpoints.length}) & Console</div>
          <div className="debug-scroll">
            {breakpoints.map((bp) => (
              <div key={`${bp.path}:${bp.line}`} className="bp-row">
                <span
                  className="bp-link"
                  onClick={() => onNavigateLocation(bp.path, bp.line)}
                >
                  {bp.path.split(/[/\\]/).pop()}:{bp.line}
                  {bp.condition ? ` [if ${bp.condition}]` : ""}
                </span>
                <Tooltip content="Editar condición" side="left">
                  <button
                    type="button"
                    className="kava-icon-btn xs"
                    onClick={() => onEditBreakpointCondition(bp.path, bp.line)}
                    aria-label="Editar condición"
                  >
                    <Icon name="debug.bp-conditional" size="xs" tone="warn" />
                  </button>
                </Tooltip>
                <Tooltip content="Eliminar breakpoint" side="left">
                  <button
                    type="button"
                    className="kava-icon-btn xs"
                    onClick={() => onRemoveBreakpoint(bp.path, bp.line)}
                    aria-label="Eliminar breakpoint"
                  >
                    <Icon name="action.close" size="xs" />
                  </button>
                </Tooltip>
              </div>
            ))}
            {debugLogs.length > 0 && (
              <pre className="debug-console">{debugLogs.join("")}</pre>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
