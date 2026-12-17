import { Icon } from "../icons/Icon";
import { Tooltip } from "./Tooltip";
import { useEffect, useState } from "react";
import {
  BuildOverview,
  BuildTaskResult,
  detectBuildSystem,
  JarEntryInfo,
  JdkInstallation,
  listJarEntries,
  listJdks,
  listProjectJars,
  lspClassFileContents,
  ProjectConfig,
  runBuildTask,
} from "../api/tauri";

interface JavaSidePanelProps {
  mode: "build" | "gradle" | "maven" | "deps";
  workspaceRoot: string;
  projectConfig: ProjectConfig;
  onSaveJdk: (jdkPath: string | null) => void;
  onOpenLocation: (path: string, line: number) => void;
  onRunBuildTask?: (task: string) => Promise<void> | void;
  onOpenProjectSettings?: (category: "sdk" | "buildpath") => void;
}

export function JavaSidePanel({
  mode,
  workspaceRoot,
  projectConfig,
  onSaveJdk,
  onOpenLocation,
  onRunBuildTask,
  onOpenProjectSettings,
}: JavaSidePanelProps) {
  // TODO(phase-2): migrate Maven and Deps panels to dedicated modular panels under ui/src/panels/registry.ts.
  const [jdks, setJdks] = useState<JdkInstallation[]>([]);
  const [buildInfo, setBuildInfo] = useState<BuildOverview | null>(null);
  const [runningTask, setRunningTask] = useState<string | null>(null);
  const [customTask, setCustomTask] = useState("");
  const [buildResult, setBuildResult] = useState<BuildTaskResult | null>(null);

  const [jars, setJars] = useState<string[]>([]);
  const [expandedJar, setExpandedJar] = useState<string | null>(null);
  const [jarEntries, setJarEntries] = useState<JarEntryInfo[]>([]);
  const [decompiledSource, setDecompiledSource] = useState<string | null>(null);

  useEffect(() => {
    if (mode === "deps")
      listProjectJars().then(setJars).catch(() => setJars([]));
    else {
      if (mode === "build")
        listJdks().then(setJdks).catch(() => setJdks([]));
      detectBuildSystem().then(setBuildInfo).catch(() => setBuildInfo(null));
    }
  }, [mode, workspaceRoot]);

  const handleRunTask = async (task: string) => {
    if ((mode === "gradle" || mode === "maven") && onRunBuildTask) {
      await onRunBuildTask(task);
      return;
    }
    setRunningTask(task);
    try {
      const res = await runBuildTask(task);
      setBuildResult(res);
    } finally {
      setRunningTask(null);
    }
  };

  const handleExpandJar = async (jarPath: string) => {
    if (expandedJar === jarPath) {
      setExpandedJar(null);
      setJarEntries([]);
      return;
    }
    setExpandedJar(jarPath);
    const entries = await listJarEntries(jarPath).catch(() => []);
    setJarEntries(entries.filter((e) => !e.is_inner).slice(0, 120));
  };

  const handleInspectClass = async (entry: JarEntryInfo) => {
    const fqn = entry.package_name
      ? `${entry.package_name}.${entry.class_name}`
      : entry.class_name;
    const jdtUri = `jdt://contents/${entry.internal_path}`;
    const src = await lspClassFileContents(jdtUri).catch(() => null);
    setDecompiledSource(
      src ?? `// ${fqn}\n// Start JDT.LS to decompile bytecode via FernFlower/jdt://.`
    );
  };

  if (mode === "build") {
    return (
      <div className="side-panel-content">
        <div className="panel-section">
          <div className="panel-label">Project JDK</div>
          {onOpenProjectSettings && (
            <button
              type="button"
              className="kava-btn sm"
              style={{ marginBottom: 6, width: "100%" }}
              onClick={() => onOpenProjectSettings("sdk")}
            >
              Configuración del proyecto…
            </button>
          )}
          <select
            className="panel-select"
            value={projectConfig.jdk_path ?? ""}
            onChange={(e) => onSaveJdk(e.target.value || null)}
          >
            <option value="">Auto (Newest detected)</option>
            {jdks.map((jdk) => (
              <option key={jdk.path} value={jdk.path}>
                JDK {jdk.major_version} — {jdk.name}
              </option>
            ))}
          </select>
        </div>

        <div className="panel-section">
          <div className="panel-label">
            Build System: {buildInfo?.build_system ?? "Plain"}
          </div>
          {buildInfo?.build_system === "Plain" && (
            <div className="task-list">
              {(buildInfo.tasks ?? []).map((t) => (
                <button
                  key={t.id}
                  disabled={runningTask !== null}
                  onClick={() => handleRunTask(t.task)}
                >
                  {runningTask === t.task ? `Running ${t.label}...` : t.label}
                </button>
              ))}
            </div>
          )}
        </div>

        {buildResult && (
          <div className="panel-section">
            <div className={`build-summary ${buildResult.success ? "ok" : "err"}`}>
              {buildResult.summary}
            </div>
            {buildResult.errors.map((err, idx) => (
              <div
                key={idx}
                className="build-error-row"
                onClick={() => {
                  if (err.path && err.line)
                    onOpenLocation(err.path, err.line);
                }}
              >
                {err.path ? `${err.path}:${err.line ?? 1} ` : ""}
                {err.message}
              </div>
            ))}
            {buildResult.test_failures.map((tf, idx) => (
              <div key={idx} className="build-error-row">
                {tf.class_name}.{tf.test_name}: {tf.message}
              </div>
            ))}
          </div>
        )}
      </div>
    );
  }

  if (mode === "gradle" || mode === "maven") {
    const label = mode === "gradle" ? "Gradle Tasks" : "Maven Goals";
    return (
      <div className="side-panel-content">
        <div className="panel-section">
          <div className="panel-label">{label}</div>
          <div className="task-list">
            {(buildInfo?.tasks ?? []).map((t) => (
              <button key={t.id} onClick={() => handleRunTask(t.task)}>
                {t.label}
              </button>
            ))}
          </div>
          <form
            className="custom-task-row"
            style={{ display: "flex", gap: 4, marginTop: 8 }}
            onSubmit={(e) => {
              e.preventDefault();
              const trimmed = customTask.trim();
              if (trimmed) {
                void handleRunTask(trimmed);
                setCustomTask("");
              }
            }}
          >
            <input
              type="text"
              className="panel-select"
              style={{ flex: 1, minWidth: 0 }}
              placeholder={mode === "gradle" ? "Task (e.g. runClient)" : "Goal (e.g. clean package)"}
              value={customTask}
              onChange={(e) => setCustomTask(e.target.value)}
            />
            <Tooltip content="Ejecutar tarea" side="top">
              <button
                type="submit"
                className="kava-icon-btn sm"
                disabled={!customTask.trim()}
                aria-label="Ejecutar tarea"
              >
                <Icon name="run.play" size="sm" tone="run" />
              </button>
            </Tooltip>
          </form>
        </div>
      </div>
    );
  }

  return (
    <div className="side-panel-content">
      <div className="panel-label">Project JARs ({jars.length})</div>
      {onOpenProjectSettings && (
        <button
          type="button"
          className="kava-btn sm"
          style={{ marginBottom: 8, width: "100%" }}
          onClick={() => onOpenProjectSettings("buildpath")}
        >
          Configurar Build Path…
        </button>
      )}
      {jars.length === 0 && (
        <div className="empty-hint">No .jar files in root/lib/libs/dependencies.</div>
      )}
      {jars.map((jar) => {
        const shortName = jar.split(/[\\/]/).pop() ?? jar;
        return (
          <div key={jar} className="jar-group">
            <div className="tree-row" onClick={() => handleExpandJar(jar)}>
              <span className="tree-icon">
                <Icon
                  name="action.chevron-right"
                  size="xs"
                  rotate={expandedJar === jar ? 90 : 0}
                  tone="muted"
                />
              </span>
              <span>{shortName}</span>
            </div>
            {expandedJar === jar && (
              <div className="jar-entries">
                {jarEntries.map((entry) => (
                  <div
                    key={entry.internal_path}
                    className="jar-entry"
                    onClick={() => handleInspectClass(entry)}
                  >
                    {entry.package_name ? `${entry.package_name}.` : ""}
                    {entry.class_name}
                  </div>
                ))}
              </div>
            )}
          </div>
        );
      })}
      {decompiledSource && (
        <pre className="decompiled-preview">{decompiledSource}</pre>
      )}
    </div>
  );
}
