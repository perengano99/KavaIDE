import {
  LspStatusSnapshot,
  McpStatus,
  MemoryProfile,
  MemorySnapshot,
} from "../api/tauri";
import { t } from "../i18n";
import { Icon } from "../icons/Icon";
import { Tooltip } from "./Tooltip";

interface StatusBarProps {
  cursorLine: number;
  cursorCol: number;
  language: string | null;
  docVersion: number;
  mcpStatus: McpStatus;
  lspStatus: LspStatusSnapshot;
  memoryProfile: MemoryProfile;
  memorySnapshot: MemorySnapshot | null;
  onToggleMcp: () => void;
  onToggleMode: () => void;
  onToggleLsp: () => void;
  onChangeMemoryProfile: (profile: MemoryProfile) => void;
}

export function StatusBar({
  cursorLine,
  cursorCol,
  language,
  docVersion,
  mcpStatus,
  lspStatus,
  memoryProfile,
  memorySnapshot,
  onToggleMcp,
  onToggleMode,
  onToggleLsp,
  onChangeMemoryProfile,
}: StatusBarProps) {
  const lspTone =
    lspStatus.state === "Running"
      ? "run"
      : lspStatus.state === "Error"
      ? "err"
      : lspStatus.state === "Starting"
      ? "warn"
      : "muted";

  const lspIcon =
    lspStatus.state === "Starting"
      ? "status.spinner"
      : lspStatus.state === "Hibernated"
      ? "sys.hibernate"
      : "sys.lsp-engine";

  const totalRam = memorySnapshot
    ? memorySnapshot.core_rss_mb + (memorySnapshot.lsp_rss_mb ?? 0)
    : 0;
  const ramTone = totalRam > 1400 ? "err" : totalRam > 1000 ? "warn" : "muted";
  const ramSummary = memorySnapshot
    ? `RAM: ${memorySnapshot.core_rss_mb} MB${
        memorySnapshot.lsp_rss_mb !== null ? ` | LSP: ${memorySnapshot.lsp_rss_mb} MB` : ""
      }`
    : "RAM: --";

  const isDirect = mcpStatus.edit_mode === "Direct";

  return (
    <footer className="status-bar">
      <div className="status-left">
        <span>{t("statusBar.lineCol", { line: cursorLine, col: cursorCol })}</span>
        <span>{language ?? t("statusBar.plain")}</span>
        <span>v{docVersion}</span>
        <Tooltip
          content={ramSummary}
          detail={memorySnapshot?.last_action ?? "kava-memguard"}
          side="top"
        >
          <span
            className={`kava-icon-btn status-pill ${
              ramTone === "err" ? "is-err" : ramTone === "warn" ? "is-warn" : ""
            }`}
            aria-label={ramSummary}
          >
            <Icon name="sys.ram-chip" size="xs" tone={ramTone} />
          </span>
        </Tooltip>
      </div>
      <div className="status-right">
        <Tooltip content={t("statusBar.heapTitle")} side="top">
          <select
            className="status-select"
            value={memoryProfile}
            onChange={(e) => onChangeMemoryProfile(e.target.value as MemoryProfile)}
            aria-label={t("statusBar.heapTitle")}
          >
            <option value="Light">Heap: {t("runConfig.heapLight")}</option>
            <option value="Balanced">Heap: {t("runConfig.heapBalanced")}</option>
            <option value="Large">Heap: {t("runConfig.heapLarge")}</option>
          </select>
        </Tooltip>

        <Tooltip
          content={`LSP: ${lspStatus.state}`}
          detail={lspStatus.last_error ?? `JDT.LS (${lspStatus.jdk_used ?? "lazy"})`}
          side="top"
        >
          <button
            type="button"
            className={`kava-icon-btn status-pill ${
              lspStatus.state === "Running"
                ? "is-on"
                : lspStatus.state === "Error"
                ? "is-err"
                : ""
            }`}
            onClick={onToggleLsp}
            aria-label={`LSP: ${lspStatus.state}`}
          >
            <Icon
              name={lspIcon}
              size="xs"
              tone={lspTone}
              spin={lspStatus.state === "Starting"}
            />
          </button>
        </Tooltip>

        <Tooltip
          content={t("statusBar.agentMode", { mode: mcpStatus.edit_mode })}
          detail={isDirect ? "Aplica cambios MCP en vivo" : "Staging inline antes de aplicar"}
          side="top"
        >
          <button
            type="button"
            className="kava-icon-btn status-pill"
            onClick={onToggleMode}
            aria-label={t("statusBar.agentMode", { mode: mcpStatus.edit_mode })}
          >
            <Icon
              name={isDirect ? "mcp.mode-direct" : "mcp.mode-review"}
              size="xs"
              tone={isDirect ? "agent-direct" : "agent-review"}
            />
          </button>
        </Tooltip>

        <Tooltip
          content={`MCP: ${mcpStatus.enabled ? "ON" : "OFF"}`}
          detail={`http://${mcpStatus.addr}/mcp`}
          side="top"
        >
          <button
            type="button"
            className={`kava-icon-btn status-pill ${mcpStatus.enabled ? "is-on" : ""}`}
            onClick={onToggleMcp}
            aria-label={`MCP: ${mcpStatus.enabled ? "ON" : "OFF"}`}
          >
            <Icon
              name="mcp.plug"
              size="xs"
              tone={mcpStatus.enabled ? "mcp-on" : "muted"}
            />
          </button>
        </Tooltip>
      </div>
    </footer>
  );
}
