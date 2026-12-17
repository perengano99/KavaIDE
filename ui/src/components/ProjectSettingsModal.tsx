import { useEffect, useMemo, useState } from "react";
import {
  BuildSystem,
  ClasspathSummary,
  detectLombokJar,
  detectProjectThumbnail,
  getClasspathSummary,
  JdkInstallation,
  LibraryEntry,
  LibraryScope,
  listJdks,
  lspCleanWorkspace,
  lspRestart,
  lspSyncProjectConfig,
  LspStatusSnapshot,
  MemoryProfile,
  pickDirectoryDialog,
  pickFilesDialog,
  ProjectConfig,
  resolveProjectThumbnail,
  setProjectConfig,
  setProjectThumbnailFromFile,
  stopGradleDaemon,
} from "../api/tauri";
import { t } from "../i18n";
import { Icon } from "../icons/Icon";
import { Tooltip } from "./Tooltip";
import { ModalWindow } from "./ModalWindow";
import { ProjectThumbnail } from "./ProjectThumbnail";

export type ProjectSettingsCategory =
  | "sdk"
  | "buildpath"
  | "compiler"
  | "maven"
  | "gradle"
  | "lsp";

interface ProjectSettingsModalProps {
  projectName: string;
  projectRoot: string;
  projectConfig: ProjectConfig;
  lspSnapshot: LspStatusSnapshot | null;
  initialCategory?: ProjectSettingsCategory;
  onApplied: (next: ProjectConfig) => void;
  onLspStatusChange: (snap: LspStatusSnapshot) => void;
  onOpenFile?: (path: string) => void;
  onClose: () => void;
}

const JAVA_VERSIONS = [8, 11, 17, 21, 25];
const ENCODINGS = ["UTF-8", "ISO-8859-1", "Windows-1252", "UTF-16"];

function SwitchRow({
  label,
  hint,
  checked,
  onChange,
}: {
  label: string;
  hint?: string;
  checked: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <div className="proj-switch-wrap">
      <label className={`kava-switch settings-switch-row ${checked ? "active" : ""}`}>
        <input
          type="checkbox"
          checked={checked}
          onChange={(e) => onChange(e.target.checked)}
        />
        <span className="kava-switch-track">
          <span className="kava-switch-thumb" />
        </span>
        <span>{label}</span>
      </label>
      {hint && <span className="proj-field-hint">{hint}</span>}
    </div>
  );
}

function toRelativeIfInside(root: string, absPath: string): string {
  const normRoot = root.replace(/\\/g, "/").replace(/\/+$/, "");
  const normPath = absPath.replace(/\\/g, "/");
  if (normPath.toLowerCase().startsWith(`${normRoot.toLowerCase()}/`))
    return normPath.slice(normRoot.length + 1);
  return absPath;
}

function shortFileName(p: string): string {
  const parts = p.replace(/\\/g, "/").split("/");
  return parts[parts.length - 1] || p;
}

function splitTokens(raw: string): string[] {
  return raw
    .split(/[\r\n,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function splitArgs(raw: string): string[] {
  return raw
    .split(/\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function requiresRestart(a: ProjectConfig, b: ProjectConfig): boolean {
  return (
    (a.jdk_path ?? null) !== (b.jdk_path ?? null) ||
    a.memory_profile !== b.memory_profile ||
    (a.jdtls_home ?? null) !== (b.jdtls_home ?? null) ||
    (a.lombok_jar ?? null) !== (b.lombok_jar ?? null) ||
    (a.java_debug_jar ?? null) !== (b.java_debug_jar ?? null)
  );
}

export function ProjectSettingsModal({
  projectName,
  projectRoot,
  projectConfig,
  lspSnapshot,
  initialCategory = "sdk",
  onApplied,
  onLspStatusChange,
  onOpenFile,
  onClose,
}: ProjectSettingsModalProps) {
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [category, setCategory] = useState<ProjectSettingsCategory>(initialCategory);
  const [bpTab, setBpTab] = useState<"libraries" | "paths" | "excludes">("libraries");
  const [search, setSearch] = useState("");
  const [draft, setDraft] = useState<ProjectConfig>(() => structuredClone(projectConfig));
  const [savedSnapshot, setSavedSnapshot] = useState<ProjectConfig>(() => structuredClone(projectConfig));
  const [jdks, setJdks] = useState<JdkInstallation[]>([]);
  const [summary, setSummary] = useState<ClasspathSummary | null>(null);
  const [thumbnailPreviewUrl, setThumbnailPreviewUrl] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ kind: "ok" | "warn" | "err"; text: string } | null>(null);

  useEffect(() => {
    let active = true;
    resolveProjectThumbnail(draft.thumbnail ?? null)
      .then((url) => {
        if (active)
          setThumbnailPreviewUrl(url);
      })
      .catch(() => {
        if (active)
          setThumbnailPreviewUrl(null);
      });
    return () => {
      active = false;
    };
  }, [draft.thumbnail]);
  const [newExclude, setNewExclude] = useState("");
  const [newImportExcl, setNewImportExcl] = useState("");
  const [newSourcePath, setNewSourcePath] = useState("");
  const [newTestPath, setNewTestPath] = useState("");
  const [newResourcePath, setNewResourcePath] = useState("");

  useEffect(() => {
    listJdks().then(setJdks).catch(() => setJdks([]));
    getClasspathSummary().then(setSummary).catch(() => setSummary(null));
  }, []);

  const isDirty = useMemo(
    () => JSON.stringify(draft) !== JSON.stringify(savedSnapshot),
    [draft, savedSnapshot]
  );
  const needsRestart = useMemo(
    () => requiresRestart(savedSnapshot, draft),
    [savedSnapshot, draft]
  );

  const effectiveBuildSystem: BuildSystem =
    draft.build_system_override ?? summary?.build_system ?? "Plain";
  const isManagedBuild = effectiveBuildSystem === "Maven" || effectiveBuildSystem === "Gradle";

  const q = search.trim().toLowerCase();
  const matches = (label: string) => !q || label.toLowerCase().includes(q);

  const categories: Array<{ id: ProjectSettingsCategory; label: string }> = [
    { id: "sdk", label: t("projSettings.cat.sdk") },
    { id: "buildpath", label: t("projSettings.cat.buildpath") },
    { id: "compiler", label: t("projSettings.cat.compiler") },
    { id: "maven", label: t("projSettings.cat.maven") },
    { id: "gradle", label: t("projSettings.cat.gradle") },
    { id: "lsp", label: t("projSettings.cat.lsp") },
  ];

  const refreshSummary = async () => {
    const next = await getClasspathSummary().catch(() => null);
    if (next)
      setSummary(next);
  };

  const applyConfig = async (closeAfter: boolean) => {
    setBusyAction(closeAfter ? "save" : "apply");
    setNotice(null);
    try {
      const res = await setProjectConfig(draft);
      setSavedSnapshot(structuredClone(res.config));
      onApplied(res.config);

      if (res.restart_required && lspSnapshot?.state === "Running") {
        setNotice({ kind: "warn", text: t("projSettings.notice.restartingLsp") });
        const snap = await lspRestart();
        onLspStatusChange(snap);
        setNotice({ kind: "ok", text: t("projSettings.notice.savedRestarted") });
      } else {
        setNotice({
          kind: "ok",
          text: res.synced ? t("projSettings.notice.savedSynced") : t("projSettings.notice.saved"),
        });
      }

      await refreshSummary();
      if (closeAfter)
        onClose();
    } catch (err) {
      setNotice({ kind: "err", text: String(err) });
    } finally {
      setBusyAction(null);
    }
  };

  const handleAddJarFiles = async () => {
    try {
      const picked = await pickFilesDialog(t("projSettings.pickJarsTitle"), "Java Archives", ["jar", "zip"], true);
      if (picked.length === 0)
        return;
      setDraft((prev) => {
        const existing = new Set(prev.build_path.libraries.map((l) => l.path.toLowerCase()));
        const additions: LibraryEntry[] = [];
        for (const p of picked) {
          const rel = toRelativeIfInside(projectRoot, p);
          if (!existing.has(rel.toLowerCase()) && !existing.has(p.toLowerCase())) {
            additions.push({
              path: rel,
              scope: "compile",
              sources_path: null,
              javadoc_path: null,
              enabled: true,
            });
          }
        }
        return {
          ...prev,
          build_path: {
            ...prev.build_path,
            libraries: [...prev.build_path.libraries, ...additions],
          },
        };
      });
    } catch (err) {
      setNotice({ kind: "err", text: String(err) });
    }
  };

  const handleAddJarFolder = async () => {
    try {
      const dir = await pickDirectoryDialog(t("projSettings.pickLibDirTitle"));
      if (!dir)
        return;
      const rel = toRelativeIfInside(projectRoot, dir);
      setDraft((prev) => {
        if (prev.build_path.libraries.some((l) => l.path.toLowerCase() === rel.toLowerCase()))
          return prev;
        return {
          ...prev,
          build_path: {
            ...prev.build_path,
            libraries: [
              ...prev.build_path.libraries,
              {
                path: rel,
                scope: "compile",
                sources_path: null,
                javadoc_path: null,
                enabled: true,
              },
            ],
          },
        };
      });
    } catch (err) {
      setNotice({ kind: "err", text: String(err) });
    }
  };

  const handleAttachSources = async (index: number) => {
    try {
      const picked = await pickFilesDialog(
        t("projSettings.pickSourcesTitle"),
        "Sources Archive",
        ["jar", "zip"],
        false
      );
      if (picked.length === 0)
        return;
      const rel = toRelativeIfInside(projectRoot, picked[0]);
      setDraft((prev) => ({
        ...prev,
        build_path: {
          ...prev.build_path,
          libraries: prev.build_path.libraries.map((lib, idx) =>
            idx === index ? { ...lib, sources_path: rel } : lib
          ),
        },
      }));
    } catch (err) {
      setNotice({ kind: "err", text: String(err) });
    }
  };

  const updateLibrary = (index: number, patch: Partial<LibraryEntry>) => {
    setDraft((prev) => ({
      ...prev,
      build_path: {
        ...prev.build_path,
        libraries: prev.build_path.libraries.map((lib, idx) =>
          idx === index ? { ...lib, ...patch } : lib
        ),
      },
    }));
  };

  const removeLibrary = (index: number) => {
    setDraft((prev) => ({
      ...prev,
      build_path: {
        ...prev.build_path,
        libraries: prev.build_path.libraries.filter((_, idx) => idx !== index),
      },
    }));
  };

  const handleBrowsePathInto = async (
    kind: "dir" | "file",
    title: string,
    onSelect: (path: string) => void,
    filterName = "All Files",
    extensions: string[] = []
  ) => {
    try {
      if (kind === "dir") {
        const dir = await pickDirectoryDialog(title);
        if (dir)
          onSelect(dir);
      } else {
        const files = await pickFilesDialog(title, filterName, extensions, false);
        if (files[0])
          onSelect(files[0]);
      }
    } catch (err) {
      setNotice({ kind: "err", text: String(err) });
    }
  };

  const handleDetectLombok = async () => {
    try {
      const found = await detectLombokJar();
      if (found) {
        setDraft((prev) => ({ ...prev, lombok_jar: found }));
        setNotice({ kind: "ok", text: t("projSettings.notice.lombokFound", { path: shortFileName(found) }) });
      } else {
        setNotice({ kind: "warn", text: t("projSettings.notice.lombokNotFound") });
      }
    } catch (err) {
      setNotice({ kind: "err", text: String(err) });
    }
  };

  const handleSyncNow = async () => {
    setBusyAction("sync");
    setNotice(null);
    try {
      if (isDirty) {
        const res = await setProjectConfig(draft);
        setSavedSnapshot(structuredClone(res.config));
        onApplied(res.config);
      }
      const ok = await lspSyncProjectConfig();
      await refreshSummary();
      setNotice({
        kind: ok ? "ok" : "warn",
        text: ok ? t("projSettings.notice.syncedNow") : t("projSettings.notice.lspNotRunning"),
      });
    } catch (err) {
      setNotice({ kind: "err", text: String(err) });
    } finally {
      setBusyAction(null);
    }
  };

  const handleRestartLsp = async () => {
    setBusyAction("restart");
    setNotice(null);
    try {
      const snap = await lspRestart();
      onLspStatusChange(snap);
      await refreshSummary();
      setNotice({ kind: "ok", text: t("projSettings.notice.lspRestarted") });
    } catch (err) {
      setNotice({ kind: "err", text: String(err) });
    } finally {
      setBusyAction(null);
    }
  };

  const handleCleanCache = async () => {
    setBusyAction("clean");
    setNotice(null);
    try {
      const snap = await lspCleanWorkspace();
      onLspStatusChange(snap);
      await refreshSummary();
      setNotice({ kind: "ok", text: t("projSettings.notice.cacheCleaned") });
    } catch (err) {
      setNotice({ kind: "err", text: String(err) });
    } finally {
      setBusyAction(null);
    }
  };

  const handleStopGradleDaemon = async () => {
    setBusyAction("gradle-stop");
    setNotice(null);
    try {
      const stopped = await stopGradleDaemon();
      setNotice({
        kind: stopped ? "ok" : "warn",
        text: stopped ? t("projSettings.notice.gradleStopped") : t("projSettings.notice.gradleNoDaemon"),
      });
    } catch (err) {
      setNotice({ kind: "err", text: String(err) });
    } finally {
      setBusyAction(null);
    }
  };

  const handleAddProcessorJar = async () => {
    try {
      const picked = await pickFilesDialog(
        t("projSettings.pickProcessorTitle"),
        "Annotation Processor JAR",
        ["jar"],
        true
      );
      if (picked.length === 0)
        return;
      setDraft((prev) => {
        const cur = new Set(prev.compiler.processor_jars.map((p) => p.toLowerCase()));
        const next = [...prev.compiler.processor_jars];
        for (const p of picked) {
          const rel = toRelativeIfInside(projectRoot, p);
          if (!cur.has(rel.toLowerCase()))
            next.push(rel);
        }
        return {
          ...prev,
          compiler: { ...prev.compiler, processor_jars: next },
        };
      });
    } catch (err) {
      setNotice({ kind: "err", text: String(err) });
    }
  };

  const addPathToList = (
    field: "source_paths" | "test_source_paths" | "resource_paths",
    value: string,
    clear: () => void
  ) => {
    const trimmed = value.trim();
    if (!trimmed)
      return;
    setDraft((prev) => {
      const list = prev.build_path[field];
      if (list.includes(trimmed))
        return prev;
      return {
        ...prev,
        build_path: { ...prev.build_path, [field]: [...list, trimmed] },
      };
    });
    clear();
  };

  const removePathFromList = (
    field: "source_paths" | "test_source_paths" | "resource_paths",
    idx: number
  ) => {
    setDraft((prev) => ({
      ...prev,
      build_path: {
        ...prev.build_path,
        [field]: prev.build_path[field].filter((_, i) => i !== idx),
      },
    }));
  };

  const missingSet = useMemo(
    () => new Set((summary?.missing_paths ?? []).map((m) => m.toLowerCase())),
    [summary]
  );

  return (
    <ModalWindow
      className="settings-bubble-modal project-settings-modal"
      storageKey="project-settings"
      defaultSize={{ width: 880, height: 630 }}
      minSize={{ width: 660, height: 480 }}
      header={
        <>
          <div className="modal-header-left">
            <Tooltip content={t("projSettings.toggleSidebar")} side="bottom">
              <button
                type="button"
                className={`kava-icon-btn sm np-sidebar-toggle ${sidebarOpen ? "open" : ""}`}
                onClick={() => setSidebarOpen((v) => !v)}
                aria-label={t("projSettings.toggleSidebar")}
              >
                <Icon name="nav.sidebar-left" size="sm" />
              </button>
            </Tooltip>
            <div className="proj-header-titles">
              <strong>{t("projSettings.title")}</strong>
              <span className="proj-header-sub">
                {projectName}
                <span className={`proj-build-badge ${effectiveBuildSystem.toLowerCase()}`}>
                  {effectiveBuildSystem}
                </span>
              </span>
            </div>
          </div>
          <div className="settings-header-right">
            <input
              type="text"
              className="settings-search-input"
              placeholder={t("projSettings.searchPlaceholder")}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            <Tooltip content="Cerrar" side="left">
              <button
                type="button"
                className="kava-icon-btn sm modal-close"
                onClick={onClose}
                aria-label="Cerrar"
              >
                <Icon name="action.close" size="sm" />
              </button>
            </Tooltip>
          </div>
        </>
      }
      footer={
        <div className="modal-footer settings-footer">
          <div className="proj-footer-status">
            {needsRestart ? (
              <span className="proj-status-pill warn">{t("projSettings.status.restartRequired")}</span>
            ) : isDirty ? (
              <span className="proj-status-pill dirty">{t("projSettings.status.unsaved")}</span>
            ) : (
              <span className="proj-status-pill clean">{t("projSettings.status.clean")}</span>
            )}
          </div>
          <div className="settings-footer-actions">
            <button type="button" className="kava-btn" onClick={onClose} disabled={busyAction !== null}>
              {t("common.cancel")}
            </button>
            <button
              type="button"
              className="kava-btn"
              onClick={() => applyConfig(false)}
              disabled={!isDirty || busyAction !== null}
            >
              {busyAction === "apply" ? t("projSettings.applying") : t("projSettings.apply")}
            </button>
            <button
              type="button"
              className="kava-btn primary"
              onClick={() => applyConfig(true)}
              disabled={busyAction !== null}
            >
              {busyAction === "save" ? t("projSettings.saving") : t("projSettings.saveClose")}
            </button>
          </div>
        </div>
      }
    >
      <div className="np-shell">
        <aside className={`np-sidebar ${sidebarOpen ? "open" : "collapsed"}`}>
          <div className="np-sidebar-title">{t("projSettings.sections")}</div>
          <div className="np-gen-list">
            {categories.map((cat) => (
              <button
                key={cat.id}
                type="button"
                className={`np-gen-item ${category === cat.id ? "active" : ""}`}
                onClick={() => setCategory(cat.id)}
              >
                <span className="np-gen-name">{cat.label}</span>
              </button>
            ))}
          </div>
        </aside>

        <div className="modal-body modal-form settings-body">
          {notice && (
            <div className={`proj-notice ${notice.kind}`}>{notice.text}</div>
          )}

          {category === "sdk" && (
            <div className="settings-page">
              <h3 className="settings-section-title">{t("projSettings.sdk.heading")}</h3>

              {matches("thumbnail miniatura icono logo imagen avatar") && (
                <div className="form-row">
                  <label>{t("projSettings.thumbnail.label")}</label>
                  <div className="proj-thumb-editor">
                    <ProjectThumbnail
                      name={projectName}
                      thumbnailUrl={thumbnailPreviewUrl}
                      size="lg"
                    />
                    <div className="proj-thumb-meta">
                      <div className="proj-thumb-path">
                        {draft.thumbnail ?? t("projSettings.thumbnail.autoMonogram")}
                      </div>
                      <div className="proj-thumb-actions">
                        <button
                          type="button"
                          onClick={async () => {
                            try {
                              const picked = await pickFilesDialog(
                                t("projSettings.thumbnail.pickTitle"),
                                "Images",
                                ["png", "svg", "webp", "jpg", "jpeg", "ico"],
                                false
                              );
                              if (!picked || picked.length === 0)
                                return;
                              const res = await setProjectThumbnailFromFile(picked[0]);
                              setDraft((prev) => ({ ...prev, thumbnail: res.path }));
                              setThumbnailPreviewUrl(res.data_url);
                            } catch (e) {
                              setNotice({ kind: "err", text: String(e) });
                            }
                          }}
                        >
                          {t("projSettings.thumbnail.choose")}
                        </button>
                        <button
                          type="button"
                          onClick={async () => {
                            try {
                              const res = await detectProjectThumbnail();
                              if (!res.path) {
                                setNotice({
                                  kind: "warn",
                                  text: t("projSettings.thumbnail.notFound"),
                                });
                                return;
                              }
                              setDraft((prev) => ({ ...prev, thumbnail: res.path }));
                              setThumbnailPreviewUrl(res.data_url);
                              setNotice({
                                kind: "ok",
                                text: t("projSettings.thumbnail.detected", { path: res.path }),
                              });
                            } catch (e) {
                              setNotice({ kind: "err", text: String(e) });
                            }
                          }}
                        >
                          {t("projSettings.thumbnail.detect")}
                        </button>
                        {draft.thumbnail && (
                          <button
                            type="button"
                            onClick={() => {
                              setDraft((prev) => ({ ...prev, thumbnail: null }));
                              setThumbnailPreviewUrl(null);
                            }}
                          >
                            {t("projSettings.thumbnail.reset")}
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                </div>
              )}

              {matches("jdk sdk java home") && (
                <div className="form-row">
                  <label>{t("projSettings.sdk.projectJdk")}</label>
                  <div className="proj-path-row">
                    <select
                      value={draft.jdk_path ?? ""}
                      onChange={(e) =>
                        setDraft((prev) => ({ ...prev, jdk_path: e.target.value || null }))
                      }
                    >
                      <option value="">{t("projSettings.sdk.autoJdk")}</option>
                      {jdks.map((jdk) => (
                        <option key={jdk.path} value={jdk.path}>
                          JDK {jdk.major_version} — {jdk.name}
                        </option>
                      ))}
                      {draft.jdk_path &&
                        !jdks.some((j) => j.path.toLowerCase() === draft.jdk_path?.toLowerCase()) && (
                          <option value={draft.jdk_path}>{draft.jdk_path}</option>
                        )}
                    </select>
                    <button
                      type="button"
                      className="kava-btn sm"
                      onClick={() =>
                        handleBrowsePathInto("dir", t("projSettings.sdk.pickJdk"), (dir) =>
                          setDraft((prev) => ({ ...prev, jdk_path: dir }))
                        )
                      }
                    >
                      {t("common.browse")}
                    </button>
                    <button
                      type="button"
                      className="kava-btn sm"
                      onClick={() => listJdks().then(setJdks).catch(() => {})}
                      title={t("projSettings.sdk.refreshJdks")}
                    >
                      ↻
                    </button>
                  </div>
                </div>
              )}

              {matches("nivel lenguaje language level version java") && (
                <div className="form-row-2">
                  <div className="form-row">
                    <label>{t("projSettings.sdk.languageLevel")}</label>
                    <select
                      value={draft.language_level ?? ""}
                      onChange={(e) =>
                        setDraft((prev) => ({
                          ...prev,
                          language_level: e.target.value ? Number(e.target.value) : null,
                        }))
                      }
                    >
                      <option value="">{t("projSettings.sdk.sdkDefault")}</option>
                      {JAVA_VERSIONS.map((v) => (
                        <option key={v} value={v}>
                          Java {v}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="form-row">
                    <label>{t("projSettings.sdk.encoding")}</label>
                    <select
                      value={draft.source_encoding}
                      onChange={(e) =>
                        setDraft((prev) => ({ ...prev, source_encoding: e.target.value }))
                      }
                    >
                      {ENCODINGS.map((enc) => (
                        <option key={enc} value={enc}>
                          {enc}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
              )}

              {matches("sistema compilacion build system maven gradle plain") && (
                <div className="form-row">
                  <label>{t("projSettings.sdk.buildSystem")}</label>
                  <div className="kava-segmented">
                    {(
                      [
                        { id: null, label: `${t("projSettings.sdk.auto")} (${summary?.build_system ?? "Plain"})` },
                        { id: "Plain", label: "Plain" },
                        { id: "Maven", label: "Maven" },
                        { id: "Gradle", label: "Gradle" },
                      ] as Array<{ id: BuildSystem | null; label: string }>
                    ).map((opt) => (
                      <button
                        key={String(opt.id)}
                        type="button"
                        className={`kava-seg-item ${draft.build_system_override === opt.id ? "active" : ""}`}
                        onClick={() =>
                          setDraft((prev) => ({ ...prev, build_system_override: opt.id }))
                        }
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              <div className="proj-info-card">
                <div className="proj-info-row">
                  <span>{t("projSettings.sdk.workspaceRoot")}</span>
                  <code>{projectRoot}</code>
                </div>
                <div className="proj-info-row">
                  <span>{t("projSettings.sdk.resolvedJars")}</span>
                  <strong>{summary?.compile_jars.length ?? 0} compile / {summary?.runtime_jars.length ?? 0} runtime</strong>
                </div>
                <div className="proj-info-row">
                  <span>{t("projSettings.sdk.outputDir")}</span>
                  <code>{draft.build_path.output_path || ".kava/classes"}</code>
                </div>
              </div>
            </div>
          )}

          {category === "buildpath" && (
            <div className="settings-page">
              <div className="proj-section-head">
                <h3 className="settings-section-title">{t("projSettings.bp.heading")}</h3>
                <div className="kava-segmented">
                  <button
                    type="button"
                    className={`kava-seg-item ${bpTab === "libraries" ? "active" : ""}`}
                    onClick={() => setBpTab("libraries")}
                  >
                    {t("projSettings.bp.tabLibraries")} ({draft.build_path.libraries.length})
                  </button>
                  <button
                    type="button"
                    className={`kava-seg-item ${bpTab === "paths" ? "active" : ""}`}
                    onClick={() => setBpTab("paths")}
                  >
                    {t("projSettings.bp.tabPaths")}
                  </button>
                  <button
                    type="button"
                    className={`kava-seg-item ${bpTab === "excludes" ? "active" : ""}`}
                    onClick={() => setBpTab("excludes")}
                  >
                    {t("projSettings.bp.tabExcludes")}
                  </button>
                </div>
              </div>

              {isManagedBuild && (
                <div className="proj-managed-banner">
                  <span>
                    {t("projSettings.bp.managedHint", { system: effectiveBuildSystem })}
                  </span>
                  <div className="proj-managed-actions">
                    {onOpenFile && (
                      <button
                        type="button"
                        className="kava-btn sm"
                        onClick={() => {
                          const manifest =
                            effectiveBuildSystem === "Maven"
                              ? `${projectRoot}\\pom.xml`
                              : `${projectRoot}\\build.gradle`;
                          onOpenFile(manifest);
                          onClose();
                        }}
                      >
                        {effectiveBuildSystem === "Maven" ? "pom.xml" : "build.gradle"}
                      </button>
                    )}
                    <button
                      type="button"
                      className="kava-btn sm primary"
                      onClick={handleSyncNow}
                      disabled={busyAction !== null}
                    >
                      {t("projSettings.bp.syncNow")}
                    </button>
                  </div>
                </div>
              )}

              {bpTab === "libraries" && (
                <>
                  <SwitchRow
                    label={t("projSettings.bp.autoScan")}
                    hint={t("projSettings.bp.autoScanHint")}
                    checked={draft.build_path.auto_scan_lib_dirs}
                    onChange={(v) =>
                      setDraft((prev) => ({
                        ...prev,
                        build_path: { ...prev.build_path, auto_scan_lib_dirs: v },
                      }))
                    }
                  />

                  <div className="proj-toolbar-row">
                    <button type="button" className="kava-btn sm primary" onClick={handleAddJarFiles}>
                      + {t("projSettings.bp.addJars")}
                    </button>
                    <button type="button" className="kava-btn sm" onClick={handleAddJarFolder}>
                      + {t("projSettings.bp.addFolder")}
                    </button>
                    <button
                      type="button"
                      className="kava-btn sm"
                      onClick={handleSyncNow}
                      disabled={busyAction !== null}
                    >
                      ↻ {t("projSettings.bp.syncLsp")}
                    </button>
                  </div>

                  <div className="proj-lib-list">
                    {draft.build_path.libraries.length === 0 ? (
                      <div className="proj-empty-box">{t("projSettings.bp.noManualLibs")}</div>
                    ) : (
                      draft.build_path.libraries.map((lib, idx) => {
                        const isMissing = missingSet.has(lib.path.toLowerCase());
                        return (
                          <div
                            key={`${lib.path}-${idx}`}
                            className={`proj-lib-row ${!lib.enabled ? "disabled" : ""} ${isMissing ? "missing" : ""}`}
                          >
                            <input
                              type="checkbox"
                              checked={lib.enabled}
                              onChange={(e) => updateLibrary(idx, { enabled: e.target.checked })}
                              title={t("projSettings.bp.toggleLib")}
                            />
                            <div className="proj-lib-meta">
                              <div className="proj-lib-name">
                                <strong>{shortFileName(lib.path)}</strong>
                                {isMissing && (
                                  <span className="proj-lib-badge missing">
                                    {t("projSettings.bp.missing")}
                                  </span>
                                )}
                                {lib.sources_path && (
                                  <span className="proj-lib-badge src" title={lib.sources_path}>
                                    SRC
                                  </span>
                                )}
                              </div>
                              <div className="proj-lib-path" title={lib.path}>
                                {lib.path}
                              </div>
                            </div>
                            <select
                              className="proj-scope-select"
                              value={lib.scope}
                              onChange={(e) =>
                                updateLibrary(idx, { scope: e.target.value as LibraryScope })
                              }
                            >
                              <option value="compile">Compile</option>
                              <option value="runtime">Runtime</option>
                              <option value="test">Test</option>
                              <option value="provided">Provided</option>
                            </select>
                            <button
                              type="button"
                              className="kava-btn sm"
                              onClick={() => handleAttachSources(idx)}
                              title={t("projSettings.bp.attachSourcesTooltip")}
                            >
                              {lib.sources_path ? t("projSettings.bp.changeSources") : t("projSettings.bp.attachSources")}
                            </button>
                            <button
                              type="button"
                              className="kava-btn sm danger"
                              onClick={() => removeLibrary(idx)}
                              title={t("projSettings.bp.removeLib")}
                            >
                              ×
                            </button>
                          </div>
                        );
                      })
                    )}
                  </div>

                  {summary && summary.compile_jars.length > 0 && (
                    <div className="proj-resolved-summary">
                      <span>
                        {t("projSettings.bp.resolvedCount", {
                          count: String(summary.compile_jars.length),
                        })}
                      </span>
                    </div>
                  )}
                </>
              )}

              {bpTab === "paths" && (
                <>
                  <div className="form-row">
                    <label>{t("projSettings.bp.outputPath")}</label>
                    <div className="proj-path-row">
                      <input
                        type="text"
                        placeholder=".kava/classes"
                        value={draft.build_path.output_path ?? ""}
                        onChange={(e) =>
                          setDraft((prev) => ({
                            ...prev,
                            build_path: {
                              ...prev.build_path,
                              output_path: e.target.value.trim() || null,
                            },
                          }))
                        }
                      />
                      <button
                        type="button"
                        className="kava-btn sm"
                        onClick={() =>
                          handleBrowsePathInto("dir", t("projSettings.bp.pickOutputDir"), (dir) =>
                            setDraft((prev) => ({
                              ...prev,
                              build_path: {
                                ...prev.build_path,
                                output_path: toRelativeIfInside(projectRoot, dir),
                              },
                            }))
                          )
                        }
                      >
                        {t("common.browse")}
                      </button>
                    </div>
                  </div>

                  {(
                    [
                      {
                        field: "source_paths" as const,
                        label: t("projSettings.bp.sourcePaths"),
                        placeholder: "src",
                        val: newSourcePath,
                        setVal: setNewSourcePath,
                      },
                      {
                        field: "test_source_paths" as const,
                        label: t("projSettings.bp.testSourcePaths"),
                        placeholder: "src/test/java",
                        val: newTestPath,
                        setVal: setNewTestPath,
                      },
                      {
                        field: "resource_paths" as const,
                        label: t("projSettings.bp.resourcePaths"),
                        placeholder: "src/main/resources",
                        val: newResourcePath,
                        setVal: setNewResourcePath,
                      },
                    ]
                  ).map((grp) => (
                    <div key={grp.field} className="form-row">
                      <label>{grp.label}</label>
                      <div className="proj-path-row">
                        <input
                          type="text"
                          placeholder={grp.placeholder}
                          value={grp.val}
                          onChange={(e) => grp.setVal(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") {
                              e.preventDefault();
                              addPathToList(grp.field, grp.val, () => grp.setVal(""));
                            }
                          }}
                        />
                        <button
                          type="button"
                          className="kava-btn sm"
                          onClick={() => addPathToList(grp.field, grp.val, () => grp.setVal(""))}
                        >
                          +
                        </button>
                        <button
                          type="button"
                          className="kava-btn sm"
                          onClick={() =>
                            handleBrowsePathInto("dir", grp.label, (dir) =>
                              addPathToList(grp.field, toRelativeIfInside(projectRoot, dir), () => {})
                            )
                          }
                        >
                          {t("common.browse")}
                        </button>
                      </div>
                      <div className="proj-chip-list">
                        {draft.build_path[grp.field].map((item, idx) => (
                          <span key={`${item}-${idx}`} className="proj-chip">
                            <code>{item}</code>
                            <button
                              type="button"
                              onClick={() => removePathFromList(grp.field, idx)}
                            >
                              ×
                            </button>
                          </span>
                        ))}
                      </div>
                    </div>
                  ))}
                </>
              )}

              {bpTab === "excludes" && (
                <div className="form-row">
                  <label>{t("projSettings.bp.excludePatterns")}</label>
                  <div className="proj-path-row">
                    <input
                      type="text"
                      placeholder="**/*-sources.jar"
                      value={newExclude}
                      onChange={(e) => setNewExclude(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && newExclude.trim()) {
                          e.preventDefault();
                          const val = newExclude.trim();
                          setDraft((prev) => ({
                            ...prev,
                            build_path: {
                              ...prev.build_path,
                              exclude_patterns: prev.build_path.exclude_patterns.includes(val)
                                ? prev.build_path.exclude_patterns
                                : [...prev.build_path.exclude_patterns, val],
                            },
                          }));
                          setNewExclude("");
                        }
                      }}
                    />
                    <button
                      type="button"
                      className="kava-btn sm"
                      onClick={() => {
                        const val = newExclude.trim();
                        if (!val)
                          return;
                        setDraft((prev) => ({
                          ...prev,
                          build_path: {
                            ...prev.build_path,
                            exclude_patterns: prev.build_path.exclude_patterns.includes(val)
                              ? prev.build_path.exclude_patterns
                              : [...prev.build_path.exclude_patterns, val],
                          },
                        }));
                        setNewExclude("");
                      }}
                    >
                      + {t("projSettings.add")}
                    </button>
                  </div>
                  <div className="proj-chip-list">
                    {draft.build_path.exclude_patterns.map((pat, idx) => (
                      <span key={`${pat}-${idx}`} className="proj-chip">
                        <code>{pat}</code>
                        <button
                          type="button"
                          onClick={() =>
                            setDraft((prev) => ({
                              ...prev,
                              build_path: {
                                ...prev.build_path,
                                exclude_patterns: prev.build_path.exclude_patterns.filter(
                                  (_, i) => i !== idx
                                ),
                              },
                            }))
                          }
                        >
                          ×
                        </button>
                      </span>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

          {category === "compiler" && (
            <div className="settings-page">
              <h3 className="settings-section-title">{t("projSettings.compiler.heading")}</h3>

              {matches("release target javac version") && (
                <div className="form-row-2">
                  <div className="form-row">
                    <label>{t("projSettings.compiler.release")}</label>
                    <select
                      value={draft.compiler.release ?? ""}
                      onChange={(e) =>
                        setDraft((prev) => ({
                          ...prev,
                          compiler: {
                            ...prev.compiler,
                            release: e.target.value ? Number(e.target.value) : null,
                          },
                        }))
                      }
                    >
                      <option value="">{t("projSettings.compiler.inheritLanguageLevel")}</option>
                      {JAVA_VERSIONS.map((v) => (
                        <option key={v} value={v}>
                          --release {v}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="form-row">
                    <label>{t("projSettings.compiler.nullAnalysis")}</label>
                    <select
                      value={draft.compiler.null_analysis_mode}
                      onChange={(e) =>
                        setDraft((prev) => ({
                          ...prev,
                          compiler: { ...prev.compiler, null_analysis_mode: e.target.value },
                        }))
                      }
                    >
                      <option value="disabled">{t("projSettings.compiler.nullDisabled")}</option>
                      <option value="interactive">{t("projSettings.compiler.nullInteractive")}</option>
                      <option value="automatic">{t("projSettings.compiler.nullAutomatic")}</option>
                    </select>
                  </div>
                </div>
              )}

              <div className="proj-switch-grid">
                <SwitchRow
                  label={t("projSettings.compiler.parameters")}
                  checked={draft.compiler.parameters}
                  onChange={(v) =>
                    setDraft((prev) => ({
                      ...prev,
                      compiler: { ...prev.compiler, parameters: v },
                    }))
                  }
                />
                <SwitchRow
                  label={t("projSettings.compiler.debugInfo")}
                  checked={draft.compiler.debug_info}
                  onChange={(v) =>
                    setDraft((prev) => ({
                      ...prev,
                      compiler: { ...prev.compiler, debug_info: v },
                    }))
                  }
                />
                <SwitchRow
                  label={t("projSettings.compiler.enablePreview")}
                  checked={draft.compiler.enable_preview}
                  onChange={(v) =>
                    setDraft((prev) => ({
                      ...prev,
                      compiler: { ...prev.compiler, enable_preview: v },
                    }))
                  }
                />
                <SwitchRow
                  label={t("projSettings.compiler.deprecation")}
                  checked={draft.compiler.deprecation_warnings}
                  onChange={(v) =>
                    setDraft((prev) => ({
                      ...prev,
                      compiler: { ...prev.compiler, deprecation_warnings: v },
                    }))
                  }
                />
                <SwitchRow
                  label={t("projSettings.compiler.unchecked")}
                  checked={draft.compiler.unchecked_warnings}
                  onChange={(v) =>
                    setDraft((prev) => ({
                      ...prev,
                      compiler: { ...prev.compiler, unchecked_warnings: v },
                    }))
                  }
                />
              </div>

              <div className="form-row">
                <label>{t("projSettings.compiler.extraArgs")}</label>
                <input
                  type="text"
                  placeholder="-Xlint:all -Werror"
                  value={draft.compiler.extra_javac_args.join(" ")}
                  onChange={(e) =>
                    setDraft((prev) => ({
                      ...prev,
                      compiler: { ...prev.compiler, extra_javac_args: splitArgs(e.target.value) },
                    }))
                  }
                />
              </div>

              <h3 className="settings-section-title">{t("projSettings.compiler.apHeading")}</h3>
              <SwitchRow
                label={t("projSettings.compiler.apEnabled")}
                checked={draft.compiler.annotation_processing_enabled}
                onChange={(v) =>
                  setDraft((prev) => ({
                    ...prev,
                    compiler: { ...prev.compiler, annotation_processing_enabled: v },
                  }))
                }
              />

              <div className="form-row">
                <label>{t("projSettings.compiler.lombokJar")}</label>
                <div className="proj-path-row">
                  <input
                    type="text"
                    placeholder="lombok.jar"
                    value={draft.lombok_jar ?? ""}
                    onChange={(e) =>
                      setDraft((prev) => ({ ...prev, lombok_jar: e.target.value.trim() || null }))
                    }
                  />
                  <button
                    type="button"
                    className="kava-btn sm"
                    onClick={() =>
                      handleBrowsePathInto(
                        "file",
                        "Lombok JAR",
                        (f) => setDraft((prev) => ({ ...prev, lombok_jar: f })),
                        "JAR",
                        ["jar"]
                      )
                    }
                  >
                    {t("common.browse")}
                  </button>
                  <button type="button" className="kava-btn sm" onClick={handleDetectLombok}>
                    {t("projSettings.compiler.autoDetect")}
                  </button>
                </div>
              </div>

              <div className="form-row">
                <label>{t("projSettings.compiler.processorJars")}</label>
                <div className="proj-toolbar-row">
                  <button type="button" className="kava-btn sm" onClick={handleAddProcessorJar}>
                    + {t("projSettings.compiler.addProcessorJar")}
                  </button>
                </div>
                <div className="proj-chip-list">
                  {draft.compiler.processor_jars.map((jar, idx) => (
                    <span key={`${jar}-${idx}`} className="proj-chip">
                      <code title={jar}>{shortFileName(jar)}</code>
                      <button
                        type="button"
                        onClick={() =>
                          setDraft((prev) => ({
                            ...prev,
                            compiler: {
                              ...prev.compiler,
                              processor_jars: prev.compiler.processor_jars.filter((_, i) => i !== idx),
                            },
                          }))
                        }
                      >
                        ×
                      </button>
                    </span>
                  ))}
                </div>
              </div>
            </div>
          )}

          {category === "maven" && (
            <div className="settings-page">
              <div className="proj-section-head">
                <h3 className="settings-section-title">Maven</h3>
                <button
                  type="button"
                  className="kava-btn sm primary"
                  onClick={handleSyncNow}
                  disabled={busyAction !== null}
                >
                  ↻ {t("projSettings.maven.syncNow")}
                </button>
              </div>

              <div className="proj-switch-grid">
                <SwitchRow
                  label={t("projSettings.maven.useWrapper")}
                  checked={draft.maven.use_wrapper}
                  onChange={(v) =>
                    setDraft((prev) => ({ ...prev, maven: { ...prev.maven, use_wrapper: v } }))
                  }
                />
                <SwitchRow
                  label={t("projSettings.maven.offline")}
                  checked={draft.maven.offline}
                  onChange={(v) =>
                    setDraft((prev) => ({ ...prev, maven: { ...prev.maven, offline: v } }))
                  }
                />
                <SwitchRow
                  label={t("projSettings.maven.skipTests")}
                  checked={draft.maven.skip_tests}
                  onChange={(v) =>
                    setDraft((prev) => ({ ...prev, maven: { ...prev.maven, skip_tests: v } }))
                  }
                />
                <SwitchRow
                  label={t("projSettings.maven.downloadSources")}
                  checked={draft.maven.download_sources}
                  onChange={(v) =>
                    setDraft((prev) => ({ ...prev, maven: { ...prev.maven, download_sources: v } }))
                  }
                />
                <SwitchRow
                  label={t("projSettings.maven.downloadJavadoc")}
                  checked={draft.maven.download_javadoc}
                  onChange={(v) =>
                    setDraft((prev) => ({ ...prev, maven: { ...prev.maven, download_javadoc: v } }))
                  }
                />
              </div>

              <div className="form-row">
                <label>{t("projSettings.maven.executable")}</label>
                <div className="proj-path-row">
                  <input
                    type="text"
                    placeholder="mvn (PATH)"
                    value={draft.maven.executable_path ?? ""}
                    onChange={(e) =>
                      setDraft((prev) => ({
                        ...prev,
                        maven: { ...prev.maven, executable_path: e.target.value.trim() || null },
                      }))
                    }
                  />
                  <button
                    type="button"
                    className="kava-btn sm"
                    onClick={() =>
                      handleBrowsePathInto(
                        "file",
                        "Maven Executable",
                        (f) =>
                          setDraft((prev) => ({
                            ...prev,
                            maven: { ...prev.maven, executable_path: f },
                          })),
                        "Executable",
                        ["cmd", "bat", "exe"]
                      )
                    }
                  >
                    {t("common.browse")}
                  </button>
                </div>
              </div>

              <div className="form-row-2">
                <div className="form-row">
                  <label>{t("projSettings.maven.userSettings")}</label>
                  <div className="proj-path-row">
                    <input
                      type="text"
                      placeholder="~/.m2/settings.xml"
                      value={draft.maven.user_settings_path ?? ""}
                      onChange={(e) =>
                        setDraft((prev) => ({
                          ...prev,
                          maven: { ...prev.maven, user_settings_path: e.target.value.trim() || null },
                        }))
                      }
                    />
                    <button
                      type="button"
                      className="kava-btn sm"
                      onClick={() =>
                        handleBrowsePathInto(
                          "file",
                          "Maven settings.xml",
                          (f) =>
                            setDraft((prev) => ({
                              ...prev,
                              maven: { ...prev.maven, user_settings_path: f },
                            })),
                          "XML",
                          ["xml"]
                        )
                      }
                    >
                      {t("common.browse")}
                    </button>
                  </div>
                </div>

                <div className="form-row">
                  <label>{t("projSettings.maven.globalSettings")}</label>
                  <div className="proj-path-row">
                    <input
                      type="text"
                      placeholder="settings.xml"
                      value={draft.maven.global_settings_path ?? ""}
                      onChange={(e) =>
                        setDraft((prev) => ({
                          ...prev,
                          maven: {
                            ...prev.maven,
                            global_settings_path: e.target.value.trim() || null,
                          },
                        }))
                      }
                    />
                    <button
                      type="button"
                      className="kava-btn sm"
                      onClick={() =>
                        handleBrowsePathInto(
                          "file",
                          "Global settings.xml",
                          (f) =>
                            setDraft((prev) => ({
                              ...prev,
                              maven: { ...prev.maven, global_settings_path: f },
                            })),
                          "XML",
                          ["xml"]
                        )
                      }
                    >
                      {t("common.browse")}
                    </button>
                  </div>
                </div>
              </div>

              <div className="form-row">
                <label>{t("projSettings.maven.localRepo")}</label>
                <div className="proj-path-row">
                  <input
                    type="text"
                    placeholder="~/.m2/repository"
                    value={draft.maven.local_repository ?? ""}
                    onChange={(e) =>
                      setDraft((prev) => ({
                        ...prev,
                        maven: { ...prev.maven, local_repository: e.target.value.trim() || null },
                      }))
                    }
                  />
                  <button
                    type="button"
                    className="kava-btn sm"
                    onClick={() =>
                      handleBrowsePathInto("dir", t("projSettings.maven.localRepo"), (d) =>
                        setDraft((prev) => ({
                          ...prev,
                          maven: { ...prev.maven, local_repository: d },
                        }))
                      )
                    }
                  >
                    {t("common.browse")}
                  </button>
                </div>
              </div>

              <div className="form-row-2">
                <div className="form-row">
                  <label>{t("projSettings.maven.profiles")}</label>
                  <input
                    type="text"
                    placeholder="dev, local"
                    value={draft.maven.active_profiles.join(", ")}
                    onChange={(e) =>
                      setDraft((prev) => ({
                        ...prev,
                        maven: { ...prev.maven, active_profiles: splitTokens(e.target.value) },
                      }))
                    }
                  />
                </div>
                <div className="form-row">
                  <label>MAVEN_OPTS</label>
                  <input
                    type="text"
                    placeholder="-Xmx512m"
                    value={draft.maven.vm_options}
                    onChange={(e) =>
                      setDraft((prev) => ({
                        ...prev,
                        maven: { ...prev.maven, vm_options: e.target.value },
                      }))
                    }
                  />
                </div>
              </div>

              <div className="form-row">
                <label>{t("projSettings.maven.extraArgs")}</label>
                <input
                  type="text"
                  placeholder="-U -T 1C"
                  value={draft.maven.extra_args.join(" ")}
                  onChange={(e) =>
                    setDraft((prev) => ({
                      ...prev,
                      maven: { ...prev.maven, extra_args: splitArgs(e.target.value) },
                    }))
                  }
                />
              </div>
            </div>
          )}

          {category === "gradle" && (
            <div className="settings-page">
              <div className="proj-section-head">
                <h3 className="settings-section-title">Gradle</h3>
                <div className="proj-toolbar-row">
                  <button
                    type="button"
                    className="kava-btn sm"
                    onClick={handleStopGradleDaemon}
                    disabled={busyAction !== null}
                  >
                    {t("projSettings.gradle.stopDaemon")}
                  </button>
                  <button
                    type="button"
                    className="kava-btn sm primary"
                    onClick={handleSyncNow}
                    disabled={busyAction !== null}
                  >
                    ↻ {t("projSettings.gradle.syncNow")}
                  </button>
                </div>
              </div>

              <div className="proj-switch-grid">
                <SwitchRow
                  label={t("projSettings.gradle.useWrapper")}
                  checked={draft.gradle.use_wrapper}
                  onChange={(v) =>
                    setDraft((prev) => ({ ...prev, gradle: { ...prev.gradle, use_wrapper: v } }))
                  }
                />
                <SwitchRow
                  label={t("projSettings.gradle.autoImport")}
                  checked={draft.gradle.auto_import}
                  onChange={(v) =>
                    setDraft((prev) => ({ ...prev, gradle: { ...prev.gradle, auto_import: v } }))
                  }
                />
                <SwitchRow
                  label={t("projSettings.gradle.offline")}
                  checked={draft.gradle.offline}
                  onChange={(v) =>
                    setDraft((prev) => ({ ...prev, gradle: { ...prev.gradle, offline: v } }))
                  }
                />
                <SwitchRow
                  label={t("projSettings.gradle.downloadSources")}
                  checked={draft.gradle.download_sources}
                  onChange={(v) =>
                    setDraft((prev) => ({
                      ...prev,
                      gradle: { ...prev.gradle, download_sources: v },
                    }))
                  }
                />
                <SwitchRow
                  label={t("projSettings.gradle.stopOnClose")}
                  checked={draft.gradle.stop_daemon_on_close}
                  onChange={(v) =>
                    setDraft((prev) => ({
                      ...prev,
                      gradle: { ...prev.gradle, stop_daemon_on_close: v },
                    }))
                  }
                />
              </div>

              <div className="form-row-2">
                <div className="form-row">
                  <label>Gradle Home</label>
                  <div className="proj-path-row">
                    <input
                      type="text"
                      placeholder="C:\gradle"
                      value={draft.gradle.gradle_home ?? ""}
                      onChange={(e) =>
                        setDraft((prev) => ({
                          ...prev,
                          gradle: { ...prev.gradle, gradle_home: e.target.value.trim() || null },
                        }))
                      }
                    />
                    <button
                      type="button"
                      className="kava-btn sm"
                      onClick={() =>
                        handleBrowsePathInto("dir", "Gradle Home", (d) =>
                          setDraft((prev) => ({
                            ...prev,
                            gradle: { ...prev.gradle, gradle_home: d },
                          }))
                        )
                      }
                    >
                      {t("common.browse")}
                    </button>
                  </div>
                </div>

                <div className="form-row">
                  <label>GRADLE_USER_HOME</label>
                  <div className="proj-path-row">
                    <input
                      type="text"
                      placeholder="~/.gradle"
                      value={draft.gradle.gradle_user_home ?? ""}
                      onChange={(e) =>
                        setDraft((prev) => ({
                          ...prev,
                          gradle: {
                            ...prev.gradle,
                            gradle_user_home: e.target.value.trim() || null,
                          },
                        }))
                      }
                    />
                    <button
                      type="button"
                      className="kava-btn sm"
                      onClick={() =>
                        handleBrowsePathInto("dir", "GRADLE_USER_HOME", (d) =>
                          setDraft((prev) => ({
                            ...prev,
                            gradle: { ...prev.gradle, gradle_user_home: d },
                          }))
                        )
                      }
                    >
                      {t("common.browse")}
                    </button>
                  </div>
                </div>
              </div>

              <div className="form-row-2">
                <div className="form-row">
                  <label>{t("projSettings.gradle.jvmArgs")}</label>
                  <input
                    type="text"
                    placeholder="-Xmx1024m"
                    value={draft.gradle.jvm_arguments}
                    onChange={(e) =>
                      setDraft((prev) => ({
                        ...prev,
                        gradle: { ...prev.gradle, jvm_arguments: e.target.value },
                      }))
                    }
                  />
                </div>
                <div className="form-row">
                  <label>{t("projSettings.gradle.extraArgs")}</label>
                  <input
                    type="text"
                    placeholder="--parallel --build-cache"
                    value={draft.gradle.extra_args.join(" ")}
                    onChange={(e) =>
                      setDraft((prev) => ({
                        ...prev,
                        gradle: { ...prev.gradle, extra_args: splitArgs(e.target.value) },
                      }))
                    }
                  />
                </div>
              </div>
            </div>
          )}

          {category === "lsp" && (
            <div className="settings-page">
              <h3 className="settings-section-title">{t("projSettings.lsp.heading")}</h3>

              <div className="proj-info-card">
                <div className="proj-info-row">
                  <span>{t("projSettings.lsp.status")}</span>
                  <strong>
                    {lspSnapshot?.state ?? "Stopped"}
                    {lspSnapshot?.pid ? ` (PID ${lspSnapshot.pid})` : ""}
                  </strong>
                </div>
                <div className="proj-info-row">
                  <span>{t("projSettings.lsp.activeJdk")}</span>
                  <code>{lspSnapshot?.jdk_used ?? "—"}</code>
                </div>
                <div className="proj-toolbar-row">
                  <button
                    type="button"
                    className="kava-btn sm"
                    onClick={handleRestartLsp}
                    disabled={busyAction !== null}
                  >
                    {busyAction === "restart" ? t("projSettings.working") : t("projSettings.lsp.restart")}
                  </button>
                  <button
                    type="button"
                    className="kava-btn sm danger"
                    onClick={handleCleanCache}
                    disabled={busyAction !== null}
                  >
                    {busyAction === "clean" ? t("projSettings.working") : t("projSettings.lsp.cleanCache")}
                  </button>
                </div>
              </div>

              <div className="form-row">
                <label>{t("projSettings.lsp.memoryProfile")}</label>
                <div className="kava-segmented">
                  {(
                    [
                      { id: "Light", label: "Light (512 MB)" },
                      { id: "Balanced", label: "Balanced (896 MB)" },
                      { id: "Large", label: "Large (1.4 GB)" },
                    ] as Array<{ id: MemoryProfile; label: string }>
                  ).map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      className={`kava-seg-item ${draft.memory_profile === opt.id ? "active" : ""}`}
                      onClick={() => setDraft((prev) => ({ ...prev, memory_profile: opt.id }))}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="form-row">
                <label>JDT.LS Home</label>
                <div className="proj-path-row">
                  <input
                    type="text"
                    placeholder="Auto (runtime/jdtls)"
                    value={draft.jdtls_home ?? ""}
                    onChange={(e) =>
                      setDraft((prev) => ({ ...prev, jdtls_home: e.target.value.trim() || null }))
                    }
                  />
                  <button
                    type="button"
                    className="kava-btn sm"
                    onClick={() =>
                      handleBrowsePathInto("dir", "JDT.LS Home", (d) =>
                        setDraft((prev) => ({ ...prev, jdtls_home: d }))
                      )
                    }
                  >
                    {t("common.browse")}
                  </button>
                </div>
              </div>

              <div className="form-row">
                <label>java-debug JAR</label>
                <div className="proj-path-row">
                  <input
                    type="text"
                    placeholder="Auto (runtime/jdtls/bundles)"
                    value={draft.java_debug_jar ?? ""}
                    onChange={(e) =>
                      setDraft((prev) => ({
                        ...prev,
                        java_debug_jar: e.target.value.trim() || null,
                      }))
                    }
                  />
                  <button
                    type="button"
                    className="kava-btn sm"
                    onClick={() =>
                      handleBrowsePathInto(
                        "file",
                        "java-debug plugin JAR",
                        (f) => setDraft((prev) => ({ ...prev, java_debug_jar: f })),
                        "JAR",
                        ["jar"]
                      )
                    }
                  >
                    {t("common.browse")}
                  </button>
                </div>
              </div>

              <div className="form-row">
                <label>{t("projSettings.lsp.importExclusions")}</label>
                <div className="proj-path-row">
                  <input
                    type="text"
                    placeholder="**/generated/**"
                    value={newImportExcl}
                    onChange={(e) => setNewImportExcl(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && newImportExcl.trim()) {
                        e.preventDefault();
                        const val = newImportExcl.trim();
                        setDraft((prev) => ({
                          ...prev,
                          import_exclusions: prev.import_exclusions.includes(val)
                            ? prev.import_exclusions
                            : [...prev.import_exclusions, val],
                        }));
                        setNewImportExcl("");
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="kava-btn sm"
                    onClick={() => {
                      const val = newImportExcl.trim();
                      if (!val)
                        return;
                      setDraft((prev) => ({
                        ...prev,
                        import_exclusions: prev.import_exclusions.includes(val)
                          ? prev.import_exclusions
                          : [...prev.import_exclusions, val],
                      }));
                      setNewImportExcl("");
                    }}
                  >
                    + {t("projSettings.add")}
                  </button>
                </div>
                <div className="proj-chip-list">
                  {draft.import_exclusions.map((pat, idx) => (
                    <span key={`${pat}-${idx}`} className="proj-chip">
                      <code>{pat}</code>
                      <button
                        type="button"
                        onClick={() =>
                          setDraft((prev) => ({
                            ...prev,
                            import_exclusions: prev.import_exclusions.filter((_, i) => i !== idx),
                          }))
                        }
                      >
                        ×
                      </button>
                    </span>
                  ))}
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </ModalWindow>
  );
}
