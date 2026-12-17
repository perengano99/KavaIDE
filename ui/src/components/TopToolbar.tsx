import { type CSSProperties, useEffect, useRef, useState } from "react";
import { Icon } from "../icons/Icon";
import type { IconName } from "../icons/types";
import { Tooltip } from "./Tooltip";
import { WindowControls } from "./WindowControls";
import { ProjectThumbnail } from "./ProjectThumbnail";
import { RecentProject, RunConfiguration, RunKind, ThemeFile } from "../api/tauri";
import { t } from "../i18n";
import { shortThemeName, ThemeId } from "../themes/palettes";
import { projectAvatarColor, shortenHomePath } from "../utils/projectAvatar";

interface TopToolbarProps {
  projectName: string;
  projectRoot: string;
  projectThumbnail?: string | null;
  recentProjects: RecentProject[];
  gitBranch: string | null;
  themes: ThemeFile[];
  themeId: ThemeId;
  onChangeTheme: (id: ThemeId) => void;
  runConfigs: RunConfiguration[];
  selectedConfigId: string;
  recentConfigIds: string[];
  runRunning: boolean;
  isDebugActive: boolean;
  onSelectConfig: (id: string) => void;
  onRun: () => void;
  onDebug: () => void;
  onRunConfig: (id: string) => void;
  onDebugConfig: (id: string) => void;
  onStopAll: () => void;
  onOpenConfigs: () => void;
  onNewProject: () => void;
  onPickFolder: () => void;
  onOpenProject: (path: string) => void;
  onCloseProject: () => void;
  onOpenProjectSettings: () => void;
  onOpenPreferences: () => void;
  onSaveFile: () => void;
  onExitApp: () => void;
  onOpenGitPanel: () => void;
  onSelectSidebarTab: (tab: "project" | "build" | "deps" | "git") => void;
  onSelectBottomTab: (tab: "terminal" | "problems" | "references" | "run" | "debug") => void;
}

type OpenMenu = null | "project" | "file" | "view" | "build" | "run" | "git" | "runConfig";

const RUN_CATEGORY_ORDER: RunKind["type"][] = [
  "MainClass",
  "JUnit",
  "GradleTask",
  "MavenTask",
  "RemoteAttach",
];

function runKindIcon(kind: RunKind): IconName {
  switch (kind.type) {
    case "GradleTask":
      return "build.gradle-tool";
    case "MavenTask":
      return "build.maven-tool";
    case "JUnit":
      return "run.junit";
    case "RemoteAttach":
      return "action.link";
    case "MainClass":
    default:
      return "file.java";
  }
}

function formatRunConfigLabel(config: RunConfiguration, projectName: string): string {
  const name = config.name.trim();
  const bracketMatch = name.match(/^(.+?)\s+\[(.+)\]$/);
  if (bracketMatch && bracketMatch[1].trim().toLowerCase() === projectName.trim().toLowerCase())
    return bracketMatch[2].trim();
  const prefix = projectName.trim();
  if (prefix) {
    const lower = name.toLowerCase();
    const lowerPrefix = prefix.toLowerCase();
    if (lower.startsWith(`${lowerPrefix} - `))
      return name.slice(prefix.length + 3).trim();
    if (lower.startsWith(`${lowerPrefix}: `))
      return name.slice(prefix.length + 2).trim();
  }
  return name;
}

export function TopToolbar({
  projectName,
  projectRoot,
  projectThumbnail,
  recentProjects,
  gitBranch,
  themes,
  themeId,
  onChangeTheme,
  runConfigs,
  selectedConfigId,
  recentConfigIds,
  runRunning,
  isDebugActive,
  onSelectConfig,
  onRun,
  onDebug,
  onRunConfig,
  onDebugConfig,
  onStopAll,
  onOpenConfigs,
  onNewProject,
  onPickFolder,
  onOpenProject,
  onCloseProject,
  onOpenProjectSettings,
  onOpenPreferences,
  onSaveFile,
  onExitApp,
  onOpenGitPanel,
  onSelectSidebarTab,
  onSelectBottomTab,
}: TopToolbarProps) {
  const [showMenuBar, setShowMenuBar] = useState(false);
  const [openMenu, setOpenMenu] = useState<OpenMenu>(null);
  const [themeSubmenuOpen, setThemeSubmenuOpen] = useState(false);
  const barRef = useRef<HTMLElement | null>(null);
  const menuAreaRef = useRef<HTMLDivElement | null>(null);

  const closeMainMenu = () => {
    setShowMenuBar(false);
    setOpenMenu(null);
    setThemeSubmenuOpen(false);
  };

  const closeMainMenuKeepWidgets = () => {
    setShowMenuBar(false);
    setThemeSubmenuOpen(false);
    setOpenMenu((prev) =>
      prev === "file" || prev === "view" || prev === "build" || prev === "run" || prev === "git"
        ? null
        : prev
    );
  };

  useEffect(() => {
    const onDocClick = (e: MouseEvent) => {
      const target = e.target as Node;
      if (barRef.current && !barRef.current.contains(target)) {
        closeMainMenu();
        return;
      }
      if (menuAreaRef.current && !menuAreaRef.current.contains(target))
        closeMainMenuKeepWidgets();
    };
    const onFocusIn = (e: FocusEvent) => {
      const target = e.target as Node | null;
      if (target && menuAreaRef.current && !menuAreaRef.current.contains(target))
        closeMainMenuKeepWidgets();
    };
    const onWindowBlur = () => closeMainMenu();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.altKey && e.key === "\\") {
        e.preventDefault();
        setShowMenuBar(true);
        setOpenMenu(null);
        setThemeSubmenuOpen(false);
      } else if (e.key === "Escape") {
        closeMainMenu();
      }
    };
    document.addEventListener("mousedown", onDocClick);
    document.addEventListener("focusin", onFocusIn);
    window.addEventListener("blur", onWindowBlur);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onDocClick);
      document.removeEventListener("focusin", onFocusIn);
      window.removeEventListener("blur", onWindowBlur);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, []);

  const otherRecents = recentProjects.filter(
    (p) => p.path.toLowerCase() !== projectRoot.toLowerCase()
  );

  const selectedConfig = runConfigs.find((c) => c.id === selectedConfigId) ?? null;
  const recentConfigs = recentConfigIds
    .map((id) => runConfigs.find((c) => c.id === id))
    .filter((c): c is RunConfiguration => Boolean(c));
  const categorizedConfigs = RUN_CATEGORY_ORDER.map((type) => ({
    type,
    items: runConfigs.filter((c) => c.kind.type === type),
  })).filter((g) => g.items.length > 0);

  const renderRunConfigRow = (c: RunConfiguration, keyPrefix: string) => {
    const label = formatRunConfigLabel(c, projectName);
    return (
      <div
        key={`${keyPrefix}-${c.id}`}
        className={`run-config-row ${c.id === selectedConfigId ? "selected" : ""}`}
      >
        <button
          type="button"
          className="run-config-select-btn"
          onClick={() => {
            onSelectConfig(c.id);
            setOpenMenu(null);
          }}
        >
          <Icon name={runKindIcon(c.kind)} size="xs" tone="muted" />
          <span className="run-config-opt-label">{label}</span>
        </button>
        <div className="run-config-row-actions">
          <Tooltip content={t("toolbar.run.run")} side="top">
            <button
              type="button"
              className="kava-icon-btn xs"
              aria-label={`${t("toolbar.run.run")}: ${label}`}
              onClick={() => {
                onRunConfig(c.id);
                setOpenMenu(null);
              }}
            >
              <Icon name="run.play" size="xs" tone="run" />
            </button>
          </Tooltip>
          <Tooltip content={t("toolbar.run.debug")} side="top">
            <button
              type="button"
              className="kava-icon-btn xs"
              aria-label={`${t("toolbar.run.debug")}: ${label}`}
              onClick={() => {
                onDebugConfig(c.id);
                setOpenMenu(null);
              }}
            >
              <Icon name="run.debug" size="xs" tone="debug" />
            </button>
          </Tooltip>
        </div>
      </div>
    );
  };

  const toggleMenu = (menu: OpenMenu) => {
    setThemeSubmenuOpen(false);
    setOpenMenu((prev) => (prev === menu ? null : menu));
  };

  const openHoverMenu = (menu: OpenMenu) => {
    setThemeSubmenuOpen(false);
    setOpenMenu(menu);
  };

  const closeHoverMenu = (menu: OpenMenu) => {
    setOpenMenu((prev) => (prev === menu ? null : prev));
    setThemeSubmenuOpen(false);
  };

  return (
    <header className="top-bar ij-toolbar" ref={barRef} data-tauri-drag-region>
      <div className="ij-toolbar-left">
        <Tooltip content={`KavaIDE — ${projectName}`} side="bottom">
          <button
            type="button"
            className="kava-window-badge"
            aria-label={`KavaIDE — ${projectName}`}
            onClick={() => {
              if (showMenuBar) closeMainMenuKeepWidgets();
              toggleMenu("project");
            }}
          >
            {projectThumbnail ? (
              <>
                <ProjectThumbnail name={projectName} thumbnailUrl={projectThumbnail} size="sm" />
                <img className="kava-window-badge-mark" src="/kava-icon.svg" alt="" aria-hidden="true" />
              </>
            ) : (
              <img className="app-logo-img sm" src="/kava-icon.svg" alt="KavaIDE" />
            )}
          </button>
        </Tooltip>

        <div className="ij-menu-area" ref={menuAreaRef}>
          <Tooltip content={t("toolbar.mainMenuTooltip")} side="bottom">
            <button
              type="button"
              className={`kava-icon-btn md ${showMenuBar ? "is-active" : ""}`}
              aria-label={t("toolbar.mainMenuTooltip")}
              onClick={() => {
                if (showMenuBar) {
                  closeMainMenu();
                } else {
                  setShowMenuBar(true);
                  setOpenMenu(null);
                  setThemeSubmenuOpen(false);
                }
              }}
            >
              <Icon name="nav.menu-hamburger" size="md" />
            </button>
          </Tooltip>

          {showMenuBar && (
            <nav className="ij-menubar ij-menubar-overlay">
              <div
                className="ij-menu-anchor"
                onMouseEnter={() => openHoverMenu("file")}
                onMouseLeave={() => closeHoverMenu("file")}
              >
                <button
                  type="button"
                  className={`ij-menu-btn ${openMenu === "file" ? "active" : ""}`}
                >
                  {t("toolbar.menu.file")}
                </button>
                {openMenu === "file" && (
                  <div className="ij-dropdown">
                    <button
                      className="ij-drop-item"
                      onClick={() => {
                        closeMainMenu();
                        onNewProject();
                      }}
                    >
                      <Icon name="action.new-folder" size="xs" />
                      <span>{t("toolbar.file.newProject")}</span>
                    </button>
                    <button
                      className="ij-drop-item"
                      onClick={() => {
                        closeMainMenu();
                        onPickFolder();
                      }}
                    >
                      <Icon name="action.open-folder" size="xs" />
                      <span>{t("toolbar.file.open")}</span>
                    </button>
                    <button
                      className="ij-drop-item"
                      onClick={() => {
                        closeMainMenu();
                        onCloseProject();
                      }}
                    >
                      <Icon name="nav.home-welcome" size="xs" />
                      <span>{t("toolbar.file.closeProject")}</span>
                    </button>
                    <div className="ij-drop-sep" />
                    <button
                      className="ij-drop-item"
                      onClick={() => {
                        closeMainMenu();
                        onOpenProjectSettings();
                      }}
                    >
                      <Icon name="nav.project-settings" size="xs" />
                      <span>{t("toolbar.file.projectSettings")}</span>
                      <span className="ij-shortcut">Ctrl+Alt+Shift+S</span>
                    </button>
                    <button
                      className="ij-drop-item"
                      onClick={() => {
                        closeMainMenu();
                        onOpenPreferences();
                      }}
                    >
                      <Icon name="nav.settings" size="xs" />
                      <span>{t("toolbar.file.preferences")}</span>
                    </button>
                    <div className="ij-drop-sep" />
                    <button
                      className="ij-drop-item"
                      onClick={() => {
                        closeMainMenu();
                        onSaveFile();
                      }}
                    >
                      <Icon name="action.save" size="xs" />
                      <span>{t("toolbar.file.saveFile")}</span>
                      <span className="ij-shortcut">Ctrl+S</span>
                    </button>
                    <div className="ij-drop-sep" />
                    <button
                      className="ij-drop-item"
                      onClick={() => {
                        closeMainMenu();
                        onExitApp();
                      }}
                    >
                      <Icon name="action.close" size="xs" tone="err" />
                      <span>{t("toolbar.file.exit")}</span>
                    </button>
                  </div>
                )}
              </div>

              <div
                className="ij-menu-anchor"
                onMouseEnter={() => openHoverMenu("view")}
                onMouseLeave={() => closeHoverMenu("view")}
              >
                <button
                  type="button"
                  className={`ij-menu-btn ${openMenu === "view" ? "active" : ""}`}
                >
                  {t("toolbar.menu.view")}
                </button>
                {openMenu === "view" && (
                  <div className="ij-dropdown">
                    <button
                      className="ij-drop-item"
                      onClick={() => {
                        closeMainMenu();
                        onSelectSidebarTab("project");
                      }}
                    >
                      <Icon name="folder.default" size="xs" />
                      <span>{t("toolbar.view.projectExplorer")}</span>
                    </button>
                    <button
                      className="ij-drop-item"
                      onClick={() => {
                        closeMainMenu();
                        onSelectSidebarTab("deps");
                      }}
                    >
                      <Icon name="folder.libs" size="xs" />
                      <span>{t("toolbar.view.dependencies")}</span>
                    </button>
                    <div className="ij-drop-sep" />
                    <button
                      className="ij-drop-item"
                      onClick={() => {
                        closeMainMenu();
                        onSelectBottomTab("terminal");
                      }}
                    >
                      <Icon name="term.shell" size="xs" />
                      <span>{t("toolbar.view.terminal")}</span>
                    </button>
                    <button
                      className="ij-drop-item"
                      onClick={() => {
                        closeMainMenu();
                        onSelectBottomTab("problems");
                      }}
                    >
                      <Icon name="diag.warning" size="xs" tone="warn" />
                      <span>{t("toolbar.view.problems")}</span>
                    </button>
                    <div className="ij-drop-sep" />
                    <div
                      className="ij-submenu-anchor"
                      onMouseEnter={() => setThemeSubmenuOpen(true)}
                      onMouseLeave={() => setThemeSubmenuOpen(false)}
                    >
                      <button
                        type="button"
                        className={`ij-drop-item ${themeSubmenuOpen ? "selected" : ""}`}
                        onClick={() => setThemeSubmenuOpen((v) => !v)}
                      >
                        <Icon name="nav.theme-palette" size="xs" />
                        <span>{t("toolbar.view.theme")}</span>
                        <span className="ij-submenu-chevron">
                          <Icon name="action.chevron-right" size="xs" tone="muted" />
                        </span>
                      </button>
                      {themeSubmenuOpen && (
                        <div className="ij-dropdown ij-submenu">
                          {themes.map((tItem) => (
                            <button
                              key={tItem.id}
                              className={`ij-drop-item ${themeId === tItem.id ? "selected" : ""}`}
                              onClick={() => {
                                closeMainMenu();
                                onChangeTheme(tItem.id);
                              }}
                            >
                              <span>{shortThemeName(tItem.name)}</span>
                              <span className="theme-swatches">
                                <span
                                  className="theme-swatch-dot"
                                  style={{ background: tItem.colors.background }}
                                />
                                <span
                                  className="theme-swatch-dot"
                                  style={{ background: tItem.colors.accent_primary }}
                                />
                              </span>
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>

              <div
                className="ij-menu-anchor"
                onMouseEnter={() => openHoverMenu("build")}
                onMouseLeave={() => closeHoverMenu("build")}
              >
                <button
                  type="button"
                  className={`ij-menu-btn ${openMenu === "build" ? "active" : ""}`}
                >
                  {t("toolbar.menu.build")}
                </button>
                {openMenu === "build" && (
                  <div className="ij-dropdown">
                    <button
                      className="ij-drop-item"
                      onClick={() => {
                        closeMainMenu();
                        onSelectSidebarTab("build");
                      }}
                    >
                      <Icon name="build.hammer" size="xs" />
                      <span>{t("toolbar.build.tasksAndJdk")}</span>
                    </button>
                  </div>
                )}
              </div>

              <div
                className="ij-menu-anchor"
                onMouseEnter={() => openHoverMenu("run")}
                onMouseLeave={() => closeHoverMenu("run")}
              >
                <button
                  type="button"
                  className={`ij-menu-btn ${openMenu === "run" ? "active" : ""}`}
                >
                  {t("toolbar.menu.run")}
                </button>
                {openMenu === "run" && (
                  <div className="ij-dropdown">
                    <button
                      className="ij-drop-item"
                      onClick={() => {
                        closeMainMenu();
                        onRun();
                      }}
                    >
                      <Icon name="run.play" size="xs" tone="run" />
                      <span>{t("toolbar.run.runSelected")}</span>
                    </button>
                    <button
                      className="ij-drop-item"
                      onClick={() => {
                        closeMainMenu();
                        onDebug();
                      }}
                    >
                      <Icon name="run.debug" size="xs" tone="debug" />
                      <span>{t("toolbar.run.debugSelected")}</span>
                    </button>
                    <button
                      className="ij-drop-item"
                      onClick={() => {
                        closeMainMenu();
                        onOpenConfigs();
                      }}
                    >
                      <Icon name="run.config" size="xs" />
                      <span>{t("toolbar.run.editConfigs")}</span>
                    </button>
                  </div>
                )}
              </div>

              <div
                className="ij-menu-anchor"
                onMouseEnter={() => openHoverMenu("git")}
                onMouseLeave={() => closeHoverMenu("git")}
              >
                <button
                  type="button"
                  className={`ij-menu-btn ${openMenu === "git" ? "active" : ""}`}
                >
                  {t("toolbar.menu.git")}
                </button>
                {openMenu === "git" && (
                  <div className="ij-dropdown">
                    <button
                      className="ij-drop-item"
                      onClick={() => {
                        closeMainMenu();
                        onOpenGitPanel();
                      }}
                    >
                      {t("toolbar.git.openPanel")}
                    </button>
                  </div>
                )}
              </div>
            </nav>
          )}
        </div>

        <div className={`ij-toolbar-widgets ${showMenuBar ? "is-hidden" : ""}`}>
          <div className="ij-menu-anchor">
            <button
              className={`ij-widget-btn ${openMenu === "project" ? "active" : ""}`}
              onClick={() => toggleMenu("project")}
              title={projectRoot}
            >
              <span className="ij-widget-label">{projectName}</span>
              <Icon name="action.chevron-right" size="xs" rotate={90} tone="muted" />
            </button>

            {openMenu === "project" && (
              <div className="ij-dropdown ij-project-dropdown">
                <div
                  className="ij-project-hero"
                  style={{ "--hero-accent": projectAvatarColor(projectName) } as CSSProperties}
                >
                  {projectThumbnail && (
                    <img className="ij-project-hero-bg" src={projectThumbnail} alt="" aria-hidden="true" />
                  )}
                  <ProjectThumbnail name={projectName} thumbnailUrl={projectThumbnail} size="md" />
                  <div className="ij-project-hero-meta">
                    <div className="ij-project-hero-name">{projectName}</div>
                    <div className="ij-project-hero-path" title={projectRoot}>
                      {shortenHomePath(projectRoot)}
                    </div>
                    {gitBranch && (
                      <div className="ij-project-hero-branch">
                        <Icon name="git.branch" size="xs" tone="accent" />
                        <span>{gitBranch}</span>
                      </div>
                    )}
                  </div>
                </div>
                <div className="ij-drop-sep" />
                <button
                  className="ij-drop-item"
                  onClick={() => {
                    setOpenMenu(null);
                    onNewProject();
                  }}
                >
                  {t("welcome.newProject")}
                </button>
                <button
                  className="ij-drop-item"
                  onClick={() => {
                    setOpenMenu(null);
                    onPickFolder();
                  }}
                >
                  {t("toolbar.file.open")}
                </button>
                <button
                  className="ij-drop-item"
                  onClick={() => {
                    setOpenMenu(null);
                    onCloseProject();
                  }}
                >
                  {t("toolbar.file.closeProject")}
                </button>
                <div className="ij-drop-sep" />
                <button
                  className="ij-drop-item"
                  onClick={() => {
                    setOpenMenu(null);
                    onOpenProjectSettings();
                  }}
                >
                  <span>{t("toolbar.file.projectSettings")}</span>
                  <span className="ij-shortcut">Ctrl+Alt+Shift+S</span>
                </button>
                <button
                  className="ij-drop-item"
                  onClick={() => {
                    setOpenMenu(null);
                    onOpenPreferences();
                  }}
                >
                  {t("toolbar.file.preferences")}
                </button>

                {otherRecents.length > 0 && (
                  <>
                    <div className="ij-drop-sep" />
                    <div className="ij-drop-section">{t("toolbar.project.recentProjects")}</div>
                    {otherRecents.map((proj) => (
                      <button
                        key={proj.path}
                        className="ij-project-item"
                        onClick={() => {
                          setOpenMenu(null);
                          onOpenProject(proj.path);
                        }}
                      >
                        <ProjectThumbnail
                          name={proj.name}
                          thumbnailUrl={proj.thumbnail_data_url}
                          size="sm"
                        />
                        <div className="ij-project-meta">
                          <div className="ij-project-name">{proj.name}</div>
                          <div className="ij-project-path" title={proj.path}>
                            {shortenHomePath(proj.path)}
                          </div>
                        </div>
                      </button>
                    ))}
                  </>
                )}
              </div>
            )}
          </div>

          {gitBranch && (
            <Tooltip content={t("toolbar.git.branchTitle", { branch: gitBranch })} side="bottom">
              <button
                type="button"
                className="ij-widget-btn ij-branch-btn"
                onClick={onOpenGitPanel}
                aria-label={t("toolbar.git.branchTitle", { branch: gitBranch })}
              >
                <Icon name="git.branch" size="sm" tone="accent" />
                <span className="ij-widget-label">{gitBranch}</span>
                <Icon name="action.chevron-right" size="xs" rotate={90} tone="muted" />
              </button>
            </Tooltip>
          )}
        </div>
      </div>

      <div className="ij-toolbar-spacer-left" data-tauri-drag-region />

      <div className="run-bar">
        <div className="ij-menu-anchor run-config-picker">
          <button
            type="button"
            className={`run-config-trigger ${openMenu === "runConfig" ? "active" : ""}`}
            onClick={() => toggleMenu("runConfig")}
            title={
              selectedConfig
                ? `${formatRunConfigLabel(selectedConfig, projectName)} (${selectedConfig.kind.type})`
                : t("toolbar.run.selectTitle")
            }
          >
            {selectedConfig && (
              <Icon name={runKindIcon(selectedConfig.kind)} size="xs" tone="muted" />
            )}
            <span className="run-config-label">
              {selectedConfig
                ? formatRunConfigLabel(selectedConfig, projectName)
                : t("toolbar.run.noConfigs")}
            </span>
            <Icon name="action.chevron-right" size="xs" rotate={90} tone="muted" />
          </button>

          {openMenu === "runConfig" && (
            <div className="ij-dropdown run-config-dropdown">
              {runConfigs.length === 0 ? (
                <div className="ij-drop-section">{t("toolbar.run.noConfigs")}</div>
              ) : (
                <>
                  {recentConfigs.length > 0 && (
                    <>
                      <div className="ij-drop-section">{t("toolbar.run.recent")}</div>
                      {recentConfigs.map((c) => renderRunConfigRow(c, "recent"))}
                    </>
                  )}
                  {categorizedConfigs.map((group, idx) => (
                    <div key={group.type} className="run-config-group">
                      {(recentConfigs.length > 0 || idx > 0) && <div className="ij-drop-sep" />}
                      <div className="ij-drop-section">
                        {t(`toolbar.run.category.${group.type}`)}
                      </div>
                      {group.items.map((c) => renderRunConfigRow(c, group.type))}
                    </div>
                  ))}
                </>
              )}
            </div>
          )}
        </div>

        <div className="run-bar-actions">
          <Tooltip content={t("toolbar.run.run")} shortcut="Shift+F10" side="bottom">
            <button
              type="button"
              className="kava-icon-btn md"
              onClick={onRun}
              aria-label={t("toolbar.run.run")}
            >
              <Icon name="run.play" size="md" tone="run" />
            </button>
          </Tooltip>
          <Tooltip content={t("toolbar.run.debug")} shortcut="Shift+F9" side="bottom">
            <button
              type="button"
              className="kava-icon-btn md"
              onClick={onDebug}
              aria-label={t("toolbar.run.debug")}
            >
              <Icon name="run.debug" size="md" tone="debug" />
            </button>
          </Tooltip>
          {(runRunning || isDebugActive) && (
            <Tooltip content={t("toolbar.run.stop")} side="bottom">
              <button
                type="button"
                className="kava-icon-btn md"
                onClick={onStopAll}
                aria-label={t("toolbar.run.stop")}
              >
                <Icon name="run.stop" size="md" tone="stop" />
              </button>
            </Tooltip>
          )}
          <Tooltip content={t("toolbar.run.configs")} side="bottom">
            <button
              type="button"
              className="kava-icon-btn md"
              onClick={onOpenConfigs}
              aria-label={t("toolbar.run.configs")}
            >
              <Icon name="run.config" size="md" />
            </button>
          </Tooltip>
        </div>
      </div>

      <div className="ij-toolbar-spacer-right" data-tauri-drag-region />

      <div className="ij-toolbar-right">
        <Tooltip
          content={t("toolbar.file.projectSettings")}
          shortcut="Ctrl+Alt+Shift+S"
          side="bottom"
        >
          <button
            type="button"
            className="kava-icon-btn md"
            onClick={onOpenProjectSettings}
            aria-label={t("toolbar.file.projectSettings")}
          >
            <Icon name="nav.project-settings" size="md" />
          </button>
        </Tooltip>
        <span className="win-ctrl-sep" aria-hidden="true" />
        <WindowControls />
      </div>
    </header>
  );
}
