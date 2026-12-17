import { useState } from "react";
import {
  cloneProject,
  deleteProjectFromDisk,
  McpStatus,
  RecentProject,
  renameProject,
  revealInExplorer,
} from "../api/tauri";
import { t } from "../i18n";
import { Icon } from "../icons/Icon";
import { Tooltip } from "./Tooltip";
import { WindowControls } from "./WindowControls";
import { ProjectThumbnail } from "./ProjectThumbnail";
import { ModalWindow } from "./ModalWindow";

interface WelcomeScreenProps {
  recentProjects: RecentProject[];
  errorMessage: string | null;
  mcpStatus: McpStatus;
  onToggleMcp: () => void;
  onNewProject: () => void;
  onOpenProject: (path: string) => void;
  onPickFolder: () => void;
  onRemoveRecent: (path: string) => void;
  onProjectsChanged: (projects: RecentProject[]) => void;
  onOpenPreferences: () => void;
}

type ProjectDialogState =
  | { kind: "rename"; project: RecentProject; value: string }
  | { kind: "clone"; project: RecentProject; value: string }
  | { kind: "deleteDisk"; project: RecentProject };

export function WelcomeScreen({
  recentProjects,
  errorMessage,
  mcpStatus,
  onToggleMcp,
  onNewProject,
  onOpenProject,
  onPickFolder,
  onRemoveRecent,
  onProjectsChanged,
  onOpenPreferences,
}: WelcomeScreenProps) {
  const [query, setQuery] = useState("");
  const [sortMode, setSortMode] = useState<"recent" | "alpha">("recent");
  const [manualPath, setManualPath] = useState("");
  const [showManual, setShowManual] = useState(false);
  const [projectNotice, setProjectNotice] = useState<string | null>(null);
  const [openMenuPath, setOpenMenuPath] = useState<string | null>(null);
  const [projectDialog, setProjectDialog] = useState<ProjectDialogState | null>(null);
  const [dialogBusy, setDialogBusy] = useState(false);

  const filtered = recentProjects
    .filter((p) => {
      const q = query.trim().toLowerCase();
      if (!q)
        return true;
      return p.name.toLowerCase().includes(q) || p.path.toLowerCase().includes(q);
    })
    .sort((a, b) =>
      sortMode === "alpha"
        ? a.name.toLowerCase().localeCompare(b.name.toLowerCase())
        : b.last_opened_ms - a.last_opened_ms
    );

  const handleManualOpen = () => {
    const trimmed = manualPath.trim();
    if (trimmed)
      onOpenProject(trimmed);
  };

  const handleConfirmProjectDialog = async () => {
    if (!projectDialog)
      return;
    setDialogBusy(true);
    setProjectNotice(null);
    try {
      if (projectDialog.kind === "rename") {
        const next = await renameProject(projectDialog.project.path, projectDialog.value);
        onProjectsChanged(next);
      } else if (projectDialog.kind === "clone") {
        const next = await cloneProject(projectDialog.project.path, projectDialog.value);
        onProjectsChanged(next);
      } else {
        const next = await deleteProjectFromDisk(projectDialog.project.path);
        onProjectsChanged(next);
      }
      setProjectDialog(null);
    } catch (err) {
      setProjectNotice(String(err));
    } finally {
      setDialogBusy(false);
    }
  };

  return (
    <div className="welcome-shell">
      <aside className="welcome-sidebar">
        <div className="welcome-brand">
          <img className="app-logo-img" src="/kava-icon.svg" alt="KavaIDE" />
          <div>
            <div className="welcome-title">KavaIDE</div>
            <div className="welcome-version">0.1.0</div>
          </div>
        </div>

        <div className="welcome-side-actions">
          <button className="btn-primary welcome-side-btn" onClick={onNewProject}>
            <Icon name="action.new-folder" size="xs" />
            <span>{t("welcome.newProject")}</span>
          </button>
          <button className="welcome-side-btn" onClick={onPickFolder}>
            <Icon name="action.open-folder" size="xs" />
            <span>{t("welcome.open")}</span>
          </button>
          <button
            className="welcome-side-btn"
            onClick={() => setShowManual((v) => !v)}
          >
            <Icon name="action.locate-file" size="xs" />
            <span>{t("welcome.openPath")}</span>
          </button>
        </div>

        {showManual && (
          <div className="welcome-manual-col">
            <input
              type="text"
              value={manualPath}
              onChange={(e) => setManualPath(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter")
                  handleManualOpen();
              }}
              placeholder="C:\ruta\al\proyecto"
              autoFocus
            />
            <button onClick={handleManualOpen}>{t("common.open")}</button>
          </div>
        )}

        <nav className="welcome-nav welcome-nav-bottom">
          <button
            className="welcome-nav-item active"
            onClick={() => setQuery("")}
          >
            <Icon name="folder.default" size="xs" />
            <span>{t("welcome.tab.projects")}</span>
          </button>
          <button className="welcome-nav-item" onClick={onOpenPreferences}>
            <Icon name="nav.settings" size="xs" />
            <span>{t("welcome.tab.settings")}</span>
          </button>
          <Tooltip content={`MCP: ${mcpStatus.enabled ? "ON" : "OFF"}`} detail={`http://${mcpStatus.addr}/mcp`} side="top">
            <button
              type="button"
              className={`welcome-mcp-pill ${mcpStatus.enabled ? "on" : "off"}`}
              onClick={onToggleMcp}
            >
              <Icon name="mcp.plug" size="xs" tone={mcpStatus.enabled ? "mcp-on" : "muted"} />
              <span>MCP: {mcpStatus.enabled ? "ON" : "OFF"}</span>
            </button>
          </Tooltip>
        </nav>
      </aside>

      <main className="welcome-main" onClick={() => setOpenMenuPath(null)}>
        <div className="welcome-window-bar" data-tauri-drag-region>
          <WindowControls />
        </div>
        <div className="welcome-yellow-spacer" />

        <div className="welcome-filter-bar">
          <div className="kava-segmented">
            <button
              type="button"
              className={`kava-seg-item ${sortMode === "recent" ? "active" : ""}`}
              onClick={() => setSortMode("recent")}
            >
              {t("welcome.sort.recent")}
            </button>
            <button
              type="button"
              className={`kava-seg-item ${sortMode === "alpha" ? "active" : ""}`}
              onClick={() => setSortMode("alpha")}
            >
              {t("welcome.sort.alpha")}
            </button>
          </div>

          <input
            type="text"
            className="welcome-search welcome-search-right"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t("welcome.searchProjects")}
          />
        </div>

        {errorMessage && <div className="welcome-error">{errorMessage}</div>}
        {projectNotice && (
          <div className="welcome-error" onClick={() => setProjectNotice(null)}>
            {projectNotice}
          </div>
        )}

        <div className="welcome-list">
          {filtered.length === 0 ? (
            <div className="welcome-empty">
              {recentProjects.length === 0
                ? t("welcome.emptyProjects")
                : t("welcome.noMatchProjects")}
            </div>
          ) : (
            filtered.map((proj) => (
              <div
                key={proj.path}
                className="welcome-project-row"
                onClick={() => onOpenProject(proj.path)}
              >
                <ProjectThumbnail
                  name={proj.name}
                  thumbnailUrl={proj.thumbnail_data_url}
                  size="md"
                />
                <div className="welcome-project-meta">
                  <div className="welcome-project-name">{proj.name}</div>
                  <div className="welcome-project-path" title={proj.path}>
                    {proj.path}
                  </div>
                </div>
                <div
                  className="welcome-row-actions"
                  onClick={(e) => e.stopPropagation()}
                >
                  <Tooltip content="Acciones" side="left">
                    <button
                      type="button"
                      className="kava-icon-btn sm welcome-remove-btn"
                      aria-label="Acciones"
                      onClick={() =>
                        setOpenMenuPath((cur) => (cur === proj.path ? null : proj.path))
                      }
                    >
                      <Icon name="action.more" size="sm" />
                    </button>
                  </Tooltip>
                  {openMenuPath === proj.path && (
                    <div className="welcome-action-menu">
                      <button
                        type="button"
                        onClick={() => {
                          setOpenMenuPath(null);
                          setProjectDialog({
                            kind: "rename",
                            project: proj,
                            value: proj.name,
                          });
                        }}
                      >
                        {t("welcome.action.rename")}
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setOpenMenuPath(null);
                          setProjectDialog({
                            kind: "clone",
                            project: proj,
                            value: `${proj.name}-copy`,
                          });
                        }}
                      >
                        {t("welcome.action.clone")}
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setOpenMenuPath(null);
                          revealInExplorer(proj.path).catch(() => {});
                        }}
                      >
                        {t("welcome.action.reveal")}
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setOpenMenuPath(null);
                          onRemoveRecent(proj.path);
                        }}
                      >
                        {t("welcome.action.removeIde")}
                      </button>
                      <button
                        type="button"
                        className="danger"
                        onClick={() => {
                          setOpenMenuPath(null);
                          setProjectDialog({ kind: "deleteDisk", project: proj });
                        }}
                      >
                        {t("welcome.action.deleteDisk")}
                      </button>
                    </div>
                  )}
                </div>
              </div>
            ))
          )}
        </div>
      </main>

      {projectDialog && (
        <ModalWindow
          className="prefs-bubble-modal"
          header={
            <>
              <span>
                {projectDialog.kind === "rename"
                  ? t("welcome.renameTitle")
                  : projectDialog.kind === "clone"
                  ? t("welcome.cloneTitle")
                  : t("welcome.deleteDiskTitle")}
              </span>
              <Tooltip content="Cerrar" side="left">
                <button
                  type="button"
                  className="kava-icon-btn sm"
                  onClick={() => setProjectDialog(null)}
                  aria-label="Cerrar"
                >
                  <Icon name="action.close" size="sm" />
                </button>
              </Tooltip>
            </>
          }
          footer={
            <div className="modal-footer np-footer">
              <button
                type="button"
                onClick={() => setProjectDialog(null)}
                disabled={dialogBusy}
              >
                {t("common.cancel")}
              </button>
              <button
                type="button"
                className={projectDialog.kind === "deleteDisk" ? "btn-reject" : "btn-primary"}
                onClick={handleConfirmProjectDialog}
                disabled={dialogBusy}
              >
                {projectDialog.kind === "deleteDisk"
                  ? t("common.delete")
                  : t("common.save")}
              </button>
            </div>
          }
        >
          <div className="np-main-pane">
            {projectDialog.kind === "deleteDisk" ? (
              <div className="welcome-delete-confirm">
                {t("welcome.deleteDiskConfirm", {
                  name: projectDialog.project.name,
                  path: projectDialog.project.path,
                })}
              </div>
            ) : (
              <label className="np-field">
                <span>{t("welcome.newNameLabel")}</span>
                <input
                  type="text"
                  value={projectDialog.value}
                  onChange={(e) =>
                    setProjectDialog({ ...projectDialog, value: e.target.value })
                  }
                  onKeyDown={(e) => {
                    if (e.key === "Enter")
                      handleConfirmProjectDialog();
                  }}
                  autoFocus
                />
              </label>
            )}
          </div>
        </ModalWindow>
      )}
    </div>
  );
}
