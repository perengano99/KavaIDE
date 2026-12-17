import { LspDiagnostic, LspLocation } from "../api/tauri";
import { Icon } from "../icons/Icon";
import { Tooltip } from "./Tooltip";

interface ProblemsPanelProps {
  mode: "problems" | "references";
  activePath: string | null;
  diagnostics: LspDiagnostic[];
  references: LspLocation[];
  onNavigate: (path: string, line: number) => void;
}

export function ProblemsPanel({
  mode,
  activePath,
  diagnostics,
  references,
  onNavigate,
}: ProblemsPanelProps) {
  if (mode === "problems") {
    if (!activePath)
      return <div className="empty-hint">Open a file to view diagnostics.</div>;
    if (diagnostics.length === 0)
      return <div className="empty-hint">No LSP diagnostics for {activePath}.</div>;

    return (
      <div className="problems-list">
        {diagnostics.map((d, idx) => {
          const sev = d.severity.toLowerCase();
          const iconName =
            sev === "error"
              ? "diag.error"
              : sev === "warning"
              ? "diag.warning"
              : sev === "hint"
              ? "diag.hint"
              : "diag.info";
          const tone =
            sev === "error"
              ? "err"
              : sev === "warning"
              ? "warn"
              : sev === "hint"
              ? "muted"
              : "info";

          return (
            <div
              key={idx}
              className={`problem-row sev-${d.severity}`}
              onClick={() => onNavigate(activePath, d.range.start.line + 1)}
            >
              <Tooltip content={d.severity.toUpperCase()} side="right">
                <span className="problem-sev">
                  <Icon name={iconName} size="xs" tone={tone} />
                </span>
              </Tooltip>
              <span className="problem-loc">
                Ln {d.range.start.line + 1}:{d.range.start.character + 1}
              </span>
              <span className="problem-msg">{d.message}</span>
              <span className="problem-src">{d.source}</span>
            </div>
          );
        })}
      </div>
    );
  }

  if (references.length === 0)
    return <div className="empty-hint">Press Shift+F12 on a Java symbol to find references.</div>;

  return (
    <div className="problems-list">
      {references.map((loc, idx) => (
        <div
          key={idx}
          className="problem-row"
          onClick={() => onNavigate(loc.path, loc.range.start.line + 1)}
        >
          <span className="problem-loc">
            {loc.path}:{loc.range.start.line + 1}:{loc.range.start.character + 1}
          </span>
        </div>
      ))}
    </div>
  );
}
