import { useEffect, useState } from "react";
import {
  deleteRunConfig,
  DetectedMainClass,
  detectMainClasses,
  JdkInstallation,
  listJdks,
  RunConfiguration,
  RunKind,
  saveRunConfig,
} from "../api/tauri";
import { Icon } from "../icons/Icon";
import { Tooltip } from "./Tooltip";
import { ModalWindow } from "./ModalWindow";
import { t } from "../i18n";

interface RunConfigModalProps {
  configs: RunConfiguration[];
  selectedId: string | null;
  initialDraft?: RunConfiguration | null;
  onClose: () => void;
  onChanged: (next: RunConfiguration[], selectId?: string) => void;
}

type KindType = RunKind["type"];

function emptyConfig(): RunConfiguration {
  return {
    id: "",
    name: "New Java Config",
    kind: { type: "MainClass", main_class: "", project_name: null, classpath: [] },
    jdk_path: null,
    vm_options: [],
    program_args: [],
    env: {},
    working_dir: null,
  };
}

export function RunConfigModal({
  configs,
  selectedId,
  initialDraft,
  onClose,
  onChanged,
}: RunConfigModalProps) {
  const initial = initialDraft ?? configs.find((c) => c.id === selectedId) ?? configs[0] ?? emptyConfig();
  const [draft, setDraft] = useState<RunConfiguration>(initial);
  const [jdks, setJdks] = useState<JdkInstallation[]>([]);
  const [mainClasses, setMainClasses] = useState<DetectedMainClass[]>([]);
  const [envText, setEnvText] = useState(() =>
    Object.entries(initial.env)
      .map(([k, v]) => `${k}=${v}`)
      .join("\n")
  );
  const [vmText, setVmText] = useState(() => initial.vm_options.join(" "));
  const [argsText, setArgsText] = useState(() => initial.program_args.join(" "));
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    listJdks().then(setJdks).catch(() => {});
    detectMainClasses().then(setMainClasses).catch(() => {});
  }, []);

  const selectConfig = (cfg: RunConfiguration) => {
    setDraft(cfg);
    setEnvText(
      Object.entries(cfg.env)
        .map(([k, v]) => `${k}=${v}`)
        .join("\n")
    );
    setVmText(cfg.vm_options.join(" "));
    setArgsText(cfg.program_args.join(" "));
    setError(null);
  };

  const changeKindType = (nextType: KindType) => {
    let kind: RunKind;
    if (nextType === "MainClass")
      kind = { type: "MainClass", main_class: "", project_name: null, classpath: [] };
    else if (nextType === "JUnit")
      kind = { type: "JUnit", target: "" };
    else if (nextType === "MavenTask")
      kind = { type: "MavenTask", goals: ["compile"] };
    else if (nextType === "GradleTask")
      kind = { type: "GradleTask", tasks: ["run"] };
    else
      kind = { type: "RemoteAttach", host: "127.0.0.1", port: 5005 };
    setDraft((prev) => ({ ...prev, kind }));
  };

  const handleSave = async () => {
    setError(null);
    const parsedEnv: Record<string, string> = {};
    for (const rawLine of envText.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line)
        continue;
      const eq = line.indexOf("=");
      if (eq > 0)
        parsedEnv[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
    }

    const payload: RunConfiguration = {
      ...draft,
      name: draft.name.trim() || "Unnamed",
      vm_options: vmText.trim() ? vmText.trim().split(/\s+/) : [],
      program_args: argsText.trim() ? argsText.trim().split(/\s+/) : [],
      env: parsedEnv,
      working_dir: draft.working_dir?.trim() ? draft.working_dir.trim() : null,
    };

    try {
      const next = await saveRunConfig(payload);
      const saved = next.find((c) => c.name === payload.name) ?? next[next.length - 1];
      onChanged(next, saved?.id);
      onClose();
    } catch (e) {
      setError(String(e));
    }
  };

  const handleDelete = async () => {
    if (!draft.id)
      return;
    const next = await deleteRunConfig(draft.id);
    onChanged(next, next[0]?.id);
    if (next.length > 0)
      selectConfig(next[0]);
    else
      selectConfig(emptyConfig());
  };

  return (
    <ModalWindow
      header={
        <>
          <strong>{t("runConfig.title")}</strong>
          <div className="modal-actions">
            <Tooltip content={t("common.new")} side="bottom">
              <button
                type="button"
                className="kava-icon-btn sm"
                onClick={() => selectConfig(emptyConfig())}
                aria-label={t("common.new")}
              >
                <Icon name="action.add" size="sm" />
              </button>
            </Tooltip>
            <Tooltip content="Cerrar" side="left">
              <button
                type="button"
                className="kava-icon-btn sm"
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
        <div className="modal-footer">
          {draft.id && (
            <button className="btn-reject" onClick={handleDelete}>
              {t("common.delete")}
            </button>
          )}
          <div className="spacer" />
          <button onClick={onClose}>{t("common.cancel")}</button>
          <button className="btn-approve" onClick={handleSave}>
            {t("common.save")}
          </button>
        </div>
      }
    >
      <div className="modal-body">
          <div className="config-list">
            {configs.map((c) => (
              <div
                key={c.id}
                className={`config-item ${c.id === draft.id ? "active" : ""}`}
                onClick={() => selectConfig(c)}
              >
                <div>{c.name}</div>
                <span className="config-kind-badge">{c.kind.type}</span>
              </div>
            ))}
            {configs.length === 0 && (
              <div className="empty-hint">{t("runConfig.emptyList")}</div>
            )}
          </div>

          <div className="config-form">
            <label>
              {t("runConfig.name")}
              <input
                value={draft.name}
                onChange={(e) => setDraft({ ...draft, name: e.target.value })}
              />
            </label>

            <label>
              {t("runConfig.type")}
              <select
                value={draft.kind.type}
                onChange={(e) => changeKindType(e.target.value as KindType)}
              >
                <option value="MainClass">Main Class (Java)</option>
                <option value="JUnit">JUnit Test</option>
                <option value="MavenTask">Maven Task</option>
                <option value="GradleTask">Gradle Task</option>
                <option value="RemoteAttach">Remote JVM Attach</option>
              </select>
            </label>

            {draft.kind.type === "MainClass" && (
              <>
                <label>
                  {t("runConfig.mainClass")}
                  <input
                    value={draft.kind.main_class}
                    placeholder="com.example.Main"
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        kind: {
                          type: "MainClass",
                          main_class: e.target.value,
                          project_name:
                            draft.kind.type === "MainClass" ? draft.kind.project_name : null,
                          classpath: draft.kind.type === "MainClass" ? draft.kind.classpath : [],
                        },
                      })
                    }
                  />
                </label>
                {mainClasses.length > 0 && (
                  <div className="detected-mains">
                    {mainClasses.map((m) => (
                      <button
                        key={m.main_class}
                        type="button"
                        onClick={() =>
                          setDraft({
                            ...draft,
                            name: draft.id ? draft.name : m.main_class.split(".").pop() || m.main_class,
                            kind: {
                              type: "MainClass",
                              main_class: m.main_class,
                              project_name: m.project_name,
                              classpath: [],
                            },
                          })
                        }
                      >
                        {t("runConfig.useMain", { main: m.main_class })}
                      </button>
                    ))}
                  </div>
                )}
              </>
            )}

            {draft.kind.type === "JUnit" && (
              <label>
                Test Target (Class or Class#method)
                <input
                  value={draft.kind.target}
                  placeholder="com.example.AppTest#testRun"
                  onChange={(e) =>
                    setDraft({ ...draft, kind: { type: "JUnit", target: e.target.value } })
                  }
                />
              </label>
            )}

            {draft.kind.type === "MavenTask" && (
              <label>
                Maven Goals (space separated)
                <input
                  value={draft.kind.goals.join(" ")}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      kind: {
                        type: "MavenTask",
                        goals: e.target.value.trim() ? e.target.value.trim().split(/\s+/) : [],
                      },
                    })
                  }
                />
              </label>
            )}

            {draft.kind.type === "GradleTask" && (
              <label>
                Gradle Tasks (space separated)
                <input
                  value={draft.kind.tasks.join(" ")}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      kind: {
                        type: "GradleTask",
                        tasks: e.target.value.trim() ? e.target.value.trim().split(/\s+/) : [],
                      },
                    })
                  }
                />
              </label>
            )}

            {draft.kind.type === "RemoteAttach" && (
              <div className="inline-row">
                <label>
                  Host
                  <input
                    value={draft.kind.host}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        kind: {
                          type: "RemoteAttach",
                          host: e.target.value,
                          port: draft.kind.type === "RemoteAttach" ? draft.kind.port : 5005,
                        },
                      })
                    }
                  />
                </label>
                <label>
                  Port
                  <input
                    type="number"
                    value={draft.kind.port}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        kind: {
                          type: "RemoteAttach",
                          host: draft.kind.type === "RemoteAttach" ? draft.kind.host : "127.0.0.1",
                          port: Number(e.target.value) || 5005,
                        },
                      })
                    }
                  />
                </label>
              </div>
            )}

            <label>
              JDK Override
              <select
                value={draft.jdk_path ?? ""}
                onChange={(e) =>
                  setDraft({ ...draft, jdk_path: e.target.value || null })
                }
              >
                <option value="">Project Default</option>
                {jdks.map((j) => (
                  <option key={j.path} value={j.path}>
                    {j.name} (Java {j.major_version})
                  </option>
                ))}
              </select>
            </label>

            <label>
              VM Options
              <input
                value={vmText}
                placeholder="-Xmx512m -Denv=dev"
                onChange={(e) => setVmText(e.target.value)}
              />
            </label>

            <label>
              Program Arguments
              <input
                value={argsText}
                placeholder="--port 8080"
                onChange={(e) => setArgsText(e.target.value)}
              />
            </label>

            <label>
              Working Directory (optional)
              <input
                value={draft.working_dir ?? ""}
                placeholder="Workspace root"
                onChange={(e) => setDraft({ ...draft, working_dir: e.target.value || null })}
              />
            </label>

            <label>
              Environment Variables (KEY=VALUE per line)
              <textarea
                rows={3}
                value={envText}
                onChange={(e) => setEnvText(e.target.value)}
              />
            </label>

            {error && <div className="form-error">{error}</div>}
          </div>
        </div>
    </ModalWindow>
  );
}
