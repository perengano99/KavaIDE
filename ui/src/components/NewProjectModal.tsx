import { useEffect, useState } from "react";
import {
  createProject,
  JdkInstallation,
  listExternalGenerators,
  listJdks,
  MemoryProfile,
  OpenWorkspaceResult,
  pickFolderDialog,
  ProjectTemplateKind,
} from "../api/tauri";
import { t } from "../i18n";
import {
  ExternalGeneratorDef,
  parseExternalGenerators,
} from "../utils/generators";
import {
  deriveDefaultNamespace,
  normalizeBasePackage,
} from "../utils/preferences";
import { Icon } from "../icons/Icon";
import { Tooltip } from "./Tooltip";
import { ModalWindow } from "./ModalWindow";

interface NewProjectModalProps {
  defaultBasePackage: string;
  onClose: () => void;
  onCreated: (res: OpenWorkspaceResult) => void;
}

type BuiltinGeneratorId = "java" | "empty";

export function NewProjectModal({
  defaultBasePackage,
  onClose,
  onCreated,
}: NewProjectModalProps) {
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [selectedGenerator, setSelectedGenerator] = useState<string>("java");
  const [externalGenerators, setExternalGenerators] = useState<ExternalGeneratorDef[]>([]);
  const [extValues, setExtValues] = useState<Record<string, string>>({});

  const [name, setName] = useState("untitled");
  const [location, setLocation] = useState("");
  const [buildKind, setBuildKind] = useState<Exclude<ProjectTemplateKind, "Empty">>("Plain");
  const [createGit, setCreateGit] = useState(false);
  const [addMainClass, setAddMainClass] = useState(true);

  const [jdks, setJdks] = useState<JdkInstallation[]>([]);
  const [selectedJdk, setSelectedJdk] = useState("");
  const [javaVersion, setJavaVersion] = useState(21);
  const [memoryProfile, setMemoryProfile] = useState<MemoryProfile>("Balanced");

  const [showAdvanced, setShowAdvanced] = useState(false);
  const [groupId, setGroupId] = useState(() => normalizeBasePackage(defaultBasePackage));
  const [artifactId, setArtifactId] = useState("");
  const [version, setVersion] = useState("1.0-SNAPSHOT");
  const [gradleDsl, setGradleDsl] = useState<"groovy" | "kotlin">("groovy");
  const [namespaceInput, setNamespaceInput] = useState(() =>
    deriveDefaultNamespace(defaultBasePackage, "untitled")
  );
  const [namespaceTouched, setNamespaceTouched] = useState(false);

  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    listJdks()
      .then((found) => {
        setJdks(found);
        if (found.length > 0) {
          const preferred = found.find((j) => j.major_version >= 21) ?? found[0];
          setSelectedJdk(preferred.path);
          setJavaVersion(preferred.major_version);
        }
      })
      .catch(() => {});

    listExternalGenerators()
      .then((xmls) => setExternalGenerators(parseExternalGenerators(xmls)))
      .catch(() => {});
  }, []);

  const activeExternal = externalGenerators.find((g) => g.id === selectedGenerator) ?? null;
  const effectiveCategory: BuiltinGeneratorId = activeExternal
    ? activeExternal.baseKind === "Empty"
      ? "empty"
      : "java"
    : selectedGenerator === "empty"
    ? "empty"
    : "java";

  const handleSelectGenerator = (id: string) => {
    setSelectedGenerator(id);
    const ext = externalGenerators.find((g) => g.id === id);
    if (!ext)
      return;
    if (ext.baseKind !== "Empty")
      setBuildKind(ext.baseKind);
    const defaults: Record<string, string> = {};
    for (const field of ext.fields)
      defaults[field.id] = field.defaultValue;
    setExtValues(defaults);
  };

  const handleNameChange = (nextName: string) => {
    setName(nextName);
    if (!namespaceTouched)
      setNamespaceInput(deriveDefaultNamespace(defaultBasePackage, nextName));
  };

  const handleBrowse = async () => {
    try {
      const dir = await pickFolderDialog();
      if (dir)
        setLocation(dir);
    } catch (err) {
      setError(String(err));
    }
  };

  const handleJdkChange = (path: string) => {
    setSelectedJdk(path);
    const match = jdks.find((j) => j.path === path);
    if (match)
      setJavaVersion(match.major_version);
  };

  const handleCreate = async () => {
    const trimmedName = name.trim();
    const trimmedLoc = location.trim();
    if (!trimmedName) {
      setError(t("newProject.err.nameRequired"));
      return;
    }
    if (!trimmedLoc) {
      setError(t("newProject.err.locationRequired"));
      return;
    }
    setCreating(true);
    setError(null);
    try {
      const kind: ProjectTemplateKind = activeExternal
        ? activeExternal.baseKind
        : effectiveCategory === "empty"
        ? "Empty"
        : buildKind;
      const cleanNamespace = namespaceInput.trim() || undefined;
      const res = await createProject({
        parent_dir: trimmedLoc,
        name: trimmedName,
        kind,
        create_git: createGit,
        add_sample_code: kind !== "Empty" && addMainClass,
        jdk_path: selectedJdk || undefined,
        java_version: javaVersion,
        group_id: kind === "Plain" || kind === "Empty" ? undefined : groupId.trim() || normalizeBasePackage(defaultBasePackage),
        artifact_id: kind === "Plain" || kind === "Empty" ? undefined : artifactId.trim() || undefined,
        version: kind === "Plain" || kind === "Empty" ? undefined : version.trim() || "1.0-SNAPSHOT",
        package_name: kind !== "Empty" ? cleanNamespace : undefined,
        gradle_dsl: kind === "Gradle" ? gradleDsl : undefined,
        memory_profile: memoryProfile,
      });
      onCreated(res);
    } catch (err) {
      setError(String(err));
    } finally {
      setCreating(false);
    }
  };

  const previewSep = location.endsWith("\\") || location.endsWith("/") ? "" : "\\";
  const targetPreview = location.trim()
    ? `${location.trim()}${previewSep}${name.trim() || "untitled"}`
    : `${t("newProject.selectLocation")}\\${name.trim() || "untitled"}`;

  const derivedArtifact =
    artifactId.trim() ||
    (name.trim() || "untitled")
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-");

  return (
    <ModalWindow
      className="np-bubble-modal"
      storageKey="new-project"
      defaultSize={{ width: 676, height: 616 }}
      minSize={{ width: 460, height: 420 }}
      header={
        <>
          <div className="np-header-left">
            <Tooltip content={t("newProject.toggleGenerators")} side="bottom">
              <button
                type="button"
                className="kava-icon-btn sm np-side-toggle-btn"
                onClick={() => setSidebarOpen((v) => !v)}
                aria-label={t("newProject.toggleGenerators")}
              >
                <Icon name="nav.sidebar-left" size="sm" />
              </button>
            </Tooltip>
            <span>{t("newProject.title")}</span>
          </div>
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
        </>
      }
      footer={
        <div className="modal-footer np-footer">
          <button type="button" onClick={onClose} disabled={creating}>
            {t("common.cancel")}
          </button>
          <button
            type="button"
            className="btn-primary"
            onClick={handleCreate}
            disabled={creating}
          >
            {creating ? t("newProject.creating") : t("newProject.submit")}
          </button>
        </div>
      }
    >
      <div className="np-shell">
        <aside className={`np-sidebar ${sidebarOpen ? "" : "collapsed"}`}>
          <div className="np-sidebar-title">{t("newProject.generators")}</div>
          <div className="np-gen-list">
            <button
              type="button"
              className={`np-gen-item ${selectedGenerator === "java" ? "active" : ""}`}
              onClick={() => handleSelectGenerator("java")}
            >
              {t("newProject.category.java")}
            </button>
            <button
              type="button"
              className={`np-gen-item ${selectedGenerator === "empty" ? "active" : ""}`}
              onClick={() => handleSelectGenerator("empty")}
            >
              {t("newProject.category.empty")}
            </button>
            {externalGenerators.map((gen) => (
              <button
                key={gen.id}
                type="button"
                className={`np-gen-item ${selectedGenerator === gen.id ? "active" : ""}`}
                onClick={() => handleSelectGenerator(gen.id)}
                title={gen.description || gen.name}
              >
                {gen.name}
              </button>
            ))}
          </div>
          <div className="np-sidebar-hint">{t("newProject.externalGeneratorsHint")}</div>
        </aside>

        <div className="np-main-pane">
          <div className="np-grid-2">
            <label className="np-field">
              <span>{t("newProject.name")}</span>
              <input
                type="text"
                value={name}
                onChange={(e) => handleNameChange(e.target.value)}
                placeholder="untitled"
                autoFocus
              />
            </label>

            <label className="np-field">
              <span>{t("newProject.location")}</span>
              <div className="np-location-row">
                <input
                  type="text"
                  value={location}
                  onChange={(e) => setLocation(e.target.value)}
                  placeholder="C:\Users\...\Projects"
                />
                <button type="button" onClick={handleBrowse}>
                  {t("common.browse")}
                </button>
              </div>
            </label>
          </div>

          <div className="np-preview-hint" title={targetPreview}>
            {t("newProject.targetPrefix")} {targetPreview}
            {effectiveCategory === "java" && namespaceInput.trim()
              ? `  •  ${t("newProject.packagePrefix")} ${namespaceInput.trim()}`
              : ""}
          </div>

          {activeExternal && activeExternal.fields.length > 0 && (
            <div className="np-grid-2">
              {activeExternal.fields.map((field) => {
                const val = extValues[field.id] ?? field.defaultValue;
                if (field.type === "toggle")
                  return (
                    <label
                      key={field.id}
                      className={`kava-switch ${val === "true" ? "active" : ""}`}
                    >
                      <input
                        type="checkbox"
                        checked={val === "true"}
                        onChange={(e) =>
                          setExtValues((prev) => ({
                            ...prev,
                            [field.id]: e.target.checked ? "true" : "false",
                          }))
                        }
                      />
                      <span className="kava-switch-track">
                        <span className="kava-switch-thumb" />
                      </span>
                      <span>{field.label}</span>
                    </label>
                  );
                if (field.type === "select")
                  return (
                    <label key={field.id} className="np-field">
                      <span>{field.label}</span>
                      <select
                        value={val}
                        onChange={(e) =>
                          setExtValues((prev) => ({ ...prev, [field.id]: e.target.value }))
                        }
                      >
                        {field.options.map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                    </label>
                  );
                return (
                  <label key={field.id} className="np-field">
                    <span>{field.label}</span>
                    <input
                      type="text"
                      value={val}
                      onChange={(e) =>
                        setExtValues((prev) => ({ ...prev, [field.id]: e.target.value }))
                      }
                    />
                  </label>
                );
              })}
            </div>
          )}

          {effectiveCategory === "java" && !activeExternal && (
            <div className="np-grid-2">
              <div className="np-field">
                <span>{t("newProject.buildSystem")}</span>
                <div className="np-segmented">
                  {(["Plain", "Maven", "Gradle"] as const).map((k) => (
                    <button
                      key={k}
                      type="button"
                      className={`np-seg-btn ${buildKind === k ? "active" : ""}`}
                      onClick={() => setBuildKind(k)}
                    >
                      {k}
                    </button>
                  ))}
                </div>
              </div>

              <label className="np-field">
                <span>{t("newProject.jdk")}</span>
                <select
                  value={selectedJdk}
                  onChange={(e) => handleJdkChange(e.target.value)}
                >
                  {jdks.length === 0 && <option value="">{t("newProject.jdkDefault")}</option>}
                  {jdks.map((jdk) => (
                    <option key={jdk.path} value={jdk.path}>
                      {jdk.name} (Java {jdk.major_version})
                    </option>
                  ))}
                </select>
              </label>
            </div>
          )}

          {effectiveCategory === "java" && buildKind === "Maven" && (
            <div className="np-grid-2">
              <label className="np-field">
                <span>{t("newProject.javaVersion")}</span>
                <select
                  value={javaVersion}
                  onChange={(e) => setJavaVersion(Number(e.target.value))}
                >
                  {[8, 11, 17, 21, 25].map((v) => (
                    <option key={v} value={v}>
                      Java {v}
                    </option>
                  ))}
                </select>
              </label>

              <label className="np-field">
                <span>{t("newProject.version")}</span>
                <input
                  type="text"
                  value={version}
                  onChange={(e) => setVersion(e.target.value)}
                  placeholder="1.0-SNAPSHOT"
                />
              </label>
            </div>
          )}

          {effectiveCategory === "java" && buildKind === "Gradle" && (
            <div className="np-grid-2">
              <div className="np-field">
                <span>{t("newProject.gradleDsl")}</span>
                <div className="np-segmented">
                  {(["groovy", "kotlin"] as const).map((dsl) => (
                    <button
                      key={dsl}
                      type="button"
                      className={`np-seg-btn ${gradleDsl === dsl ? "active" : ""}`}
                      onClick={() => setGradleDsl(dsl)}
                    >
                      {dsl === "groovy" ? "Groovy" : "Kotlin"}
                    </button>
                  ))}
                </div>
              </div>

              <label className="np-field">
                <span>{t("newProject.javaVersion")}</span>
                <select
                  value={javaVersion}
                  onChange={(e) => setJavaVersion(Number(e.target.value))}
                >
                  {[8, 11, 17, 21, 25].map((v) => (
                    <option key={v} value={v}>
                      Java {v}
                    </option>
                  ))}
                </select>
              </label>
            </div>
          )}

          <div className="np-chips-row">
            <label className={`kava-switch ${createGit ? "active" : ""}`}>
              <input
                type="checkbox"
                checked={createGit}
                onChange={(e) => setCreateGit(e.target.checked)}
              />
              <span className="kava-switch-track">
                <span className="kava-switch-thumb" />
              </span>
              <span>{t("newProject.createGit")}</span>
            </label>

            {effectiveCategory === "java" && (
              <label className={`kava-switch ${addMainClass ? "active" : ""}`}>
                <input
                  type="checkbox"
                  checked={addMainClass}
                  onChange={(e) => setAddMainClass(e.target.checked)}
                />
                <span className="kava-switch-track">
                  <span className="kava-switch-thumb" />
                </span>
                <span>{t("newProject.addMainClass")}</span>
              </label>
            )}
          </div>

          {effectiveCategory === "java" && (
            <div className="np-advanced-wrap">
              <button
                type="button"
                className="np-advanced-toggle"
                onClick={() => setShowAdvanced((v) => !v)}
              >
                <span>{showAdvanced ? "▾" : "▸"} {t("newProject.advancedSettings")}</span>
                <span className="np-advanced-line" />
              </button>

              {showAdvanced && (
                <div className="np-grid-2">
                  <label className="np-field">
                    <span>{t("newProject.namespace")}</span>
                    <input
                      type="text"
                      value={namespaceInput}
                      onChange={(e) => {
                        setNamespaceTouched(true);
                        setNamespaceInput(e.target.value);
                      }}
                      placeholder={deriveDefaultNamespace(defaultBasePackage, name)}
                    />
                  </label>

                  <label className="np-field">
                    <span>{t("newProject.heapProfile")}</span>
                    <select
                      value={memoryProfile}
                      onChange={(e) => setMemoryProfile(e.target.value as MemoryProfile)}
                    >
                      <option value="Light">{t("runConfig.heapLight")}</option>
                      <option value="Balanced">{t("runConfig.heapBalanced")}</option>
                      <option value="Large">{t("runConfig.heapLarge")}</option>
                    </select>
                  </label>

                  {buildKind !== "Plain" && (
                    <>
                      <label className="np-field">
                        <span>{t("newProject.groupId")}</span>
                        <input
                          type="text"
                          value={groupId}
                          onChange={(e) => setGroupId(e.target.value)}
                          placeholder={normalizeBasePackage(defaultBasePackage)}
                        />
                      </label>
                      <label className="np-field">
                        <span>{t("newProject.artifactId")}</span>
                        <input
                          type="text"
                          value={artifactId}
                          onChange={(e) => setArtifactId(e.target.value)}
                          placeholder={derivedArtifact}
                        />
                      </label>
                    </>
                  )}

                  {buildKind === "Gradle" && (
                    <label className="np-field">
                      <span>{t("newProject.version")}</span>
                      <input
                        type="text"
                        value={version}
                        onChange={(e) => setVersion(e.target.value)}
                        placeholder="1.0-SNAPSHOT"
                      />
                    </label>
                  )}

                  {buildKind === "Plain" && (
                    <label className="np-field">
                      <span>{t("newProject.javaVersion")}</span>
                      <select
                        value={javaVersion}
                        onChange={(e) => setJavaVersion(Number(e.target.value))}
                      >
                        {[8, 11, 17, 21, 25].map((v) => (
                          <option key={v} value={v}>
                            Java {v}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
                </div>
              )}
            </div>
          )}

          {error && <div className="welcome-error">{error}</div>}
        </div>
      </div>
    </ModalWindow>
  );
}
