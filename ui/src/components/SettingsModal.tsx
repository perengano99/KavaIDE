import { useMemo, useState } from "react";
import {
  deleteTheme,
  exportThemeDialog,
  importThemeDialog,
  saveTheme,
  ThemeFile,
} from "../api/tauri";
import { t } from "../i18n";
import { ThemeId } from "../themes/palettes";
import {
  DEFAULT_PREFERENCES,
  deriveDefaultNamespace,
  IdePreferences,
  savePreferences,
} from "../utils/preferences";
import { Icon } from "../icons/Icon";
import { Tooltip } from "./Tooltip";
import { ModalWindow } from "./ModalWindow";
import { ThemeEditorModal } from "./ThemeEditorModal";

export type SettingsCategory = "general" | "appearance" | "editor" | "java";

interface SettingsModalProps {
  preferences: IdePreferences;
  themes: ThemeFile[];
  themeId: ThemeId;
  initialCategory?: SettingsCategory;
  onChangeTheme: (id: ThemeId) => void;
  onThemesChanged: (themes: ThemeFile[], selectId?: string) => void;
  onSaved: (next: IdePreferences) => void;
  onClose: () => void;
}

const SHORTCUTS_LIST: Array<[string, string]> = [
  ["Ctrl+S", "Guardar archivo"],
  ["Ctrl+Space", "Autocompletado LSP"],
  ["Ctrl+Shift+O", "Organizar imports"],
  ["Shift+Alt+F", "Formatear documento"],
  ["Ctrl+/", "Alternar comentario de línea"],
  ["Ctrl+Shift+/", "Alternar comentario de bloque"],
  ["Ctrl+Shift+D", "Autodocumentación Javadoc"],
  ["Ctrl+D", "Duplicar línea / selección"],
  ["Alt+↑ / Alt+↓", "Mover línea arriba / abajo"],
  ["Ctrl+W / Ctrl+Shift+W", "Expandir / contraer selección"],
  ["F12 / Shift+F12", "Ir a definición / Referencias"],
  ["Ctrl+. / Ctrl+K", "Acciones rápidas / Javadoc hover"],
  ["Shift+F10", "Ejecutar configuración seleccionada"],
  ["Shift+F9", "Depurar configuración seleccionada"],
  ["Ctrl+,", "Abrir Opciones (Settings)"],
];

function SwitchRow({
  label,
  checked,
  onChange,
}: {
  label: string;
  checked: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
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
  );
}

export function SettingsModal({
  preferences,
  themes,
  themeId,
  initialCategory = "general",
  onChangeTheme,
  onThemesChanged,
  onSaved,
  onClose,
}: SettingsModalProps) {
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [category, setCategory] = useState<SettingsCategory>(initialCategory);
  const [search, setSearch] = useState("");
  const [draft, setDraft] = useState<IdePreferences>({ ...preferences });
  const [themeNotice, setThemeNotice] = useState<string | null>(null);
  const [editingTheme, setEditingTheme] = useState<{ theme: ThemeFile; isNew: boolean } | null>(null);

  const patchDraft = <K extends keyof IdePreferences>(key: K, value: IdePreferences[K]) => {
    setDraft((prev) => {
      const next = { ...prev, [key]: value };
      const saved = savePreferences(next);
      onSaved(saved);
      return saved;
    });
  };

  const handleSaveClose = () => {
    const saved = savePreferences(draft);
    onSaved(saved);
    onClose();
  };

  const handleReset = () => {
    const saved = savePreferences({ ...DEFAULT_PREFERENCES });
    setDraft(saved);
    onSaved(saved);
  };

  const handleCreateTheme = () => {
    const base = themes.find((th) => th.id === themeId) ?? themes[0];
    if (!base)
      return;
    setEditingTheme({
      isNew: true,
      theme: {
        ...base,
        id: `custom_${Date.now().toString().slice(-4)}`,
        name: "Custom Theme",
        description: "User-defined KavaIDE color theme.",
        colors: { ...base.colors },
      },
    });
  };

  const handleImportTheme = async () => {
    try {
      setThemeNotice(null);
      const imported = await importThemeDialog();
      if (!imported)
        return;
      const next = themes.some((th) => th.id === imported.id)
        ? themes.map((th) => (th.id === imported.id ? imported : th))
        : [...themes, imported];
      onThemesChanged(next, imported.id);
      setThemeNotice(t("welcome.themeImported", { name: imported.name }));
    } catch (err) {
      setThemeNotice(String(err));
    }
  };

  const handleExportTheme = async (id: string) => {
    try {
      setThemeNotice(null);
      const dest = await exportThemeDialog(id);
      if (dest)
        setThemeNotice(t("welcome.themeExported", { path: dest }));
    } catch (err) {
      setThemeNotice(String(err));
    }
  };

  const handleDeleteTheme = async (id: string) => {
    try {
      setThemeNotice(null);
      const next = await deleteTheme(id);
      const fallback = id === themeId ? next[0]?.id : undefined;
      onThemesChanged(next, fallback);
    } catch (err) {
      setThemeNotice(String(err));
    }
  };

  const handleSaveEditedTheme = async (themeDraft: ThemeFile) => {
    const next = await saveTheme(themeDraft);
    onThemesChanged(next, themeDraft.id);
    setEditingTheme(null);
    setThemeNotice(t("welcome.themeSaved", { id: themeDraft.id }));
  };

  const q = search.trim().toLowerCase();
  const matches = (label: string) => !q || label.toLowerCase().includes(q);

  const visibleThemes = useMemo(() => {
    if (!q)
      return themes;
    return themes.filter(
      (th) =>
        th.name.toLowerCase().includes(q) ||
        th.description.toLowerCase().includes(q) ||
        th.id.toLowerCase().includes(q)
    );
  }, [themes, q]);

  const categories: Array<{ id: SettingsCategory; label: string }> = [
    { id: "general", label: t("settings.cat.general") },
    { id: "appearance", label: t("settings.cat.appearance") },
    { id: "editor", label: t("settings.cat.editor") },
    { id: "java", label: t("settings.cat.java") },
  ];

  return (
    <>
      <ModalWindow
        className="settings-bubble-modal"
        storageKey="settings"
        defaultSize={{ width: 780, height: 580 }}
        minSize={{ width: 540, height: 420 }}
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
              <span>{t("settings.title")}</span>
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
          <div className="modal-footer settings-footer">
            <button type="button" onClick={handleReset}>
              {t("settings.resetDefaults")}
            </button>
            <div className="modal-actions">
              <button type="button" onClick={onClose}>
                {t("common.cancel")}
              </button>
              <button type="button" className="btn-primary" onClick={handleSaveClose}>
                {t("common.save")}
              </button>
            </div>
          </div>
        }
      >
        <div className="np-shell">
          <aside className={`np-sidebar ${sidebarOpen ? "" : "collapsed"}`}>
            <input
              type="text"
              className="settings-search-input"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={t("settings.search")}
            />
            <div className="np-gen-list">
              {categories.map((cat) => {
                const catIcon =
                  cat.id === "appearance"
                    ? "nav.theme-palette"
                    : cat.id === "editor"
                    ? "editor.format-code"
                    : cat.id === "java"
                    ? "file.java"
                    : "nav.settings";
                return (
                  <button
                    key={cat.id}
                    type="button"
                    className={`np-gen-item ${category === cat.id ? "active" : ""}`}
                    onClick={() => setCategory(cat.id)}
                  >
                    <Icon name={catIcon} size="xs" />
                    <span>{cat.label}</span>
                  </button>
                );
              })}
            </div>
          </aside>

          <div className="np-main-pane settings-main-pane">
            {category === "general" && (
              <div className="settings-section-stack">
                <div className="settings-group">
                  <div className="settings-group-title">{t("settings.general.projectDefaults")}</div>
                  <label className="np-field">
                    <span>{t("preferences.defaultBasePackage")}</span>
                    <input
                      type="text"
                      value={draft.defaultBasePackage}
                      onChange={(e) =>
                        setDraft((prev) => ({ ...prev, defaultBasePackage: e.target.value }))
                      }
                      onBlur={() => patchDraft("defaultBasePackage", draft.defaultBasePackage)}
                      placeholder="com.example"
                    />
                  </label>
                  <div className="np-preview-hint">
                    {t("preferences.namespacePreview", {
                      preview: deriveDefaultNamespace(draft.defaultBasePackage, "MyProject"),
                    })}
                  </div>
                </div>

                <div className="settings-group">
                  <div className="settings-group-title">{t("settings.general.shortcuts")}</div>
                  <div className="settings-shortcuts-list">
                    {SHORTCUTS_LIST.filter(
                      ([keyCombo, desc]) => matches(keyCombo) || matches(desc)
                    ).map(([keyCombo, desc]) => (
                      <div key={keyCombo} className="settings-shortcut-row">
                        <span>{desc}</span>
                        <kbd className="settings-kbd">{keyCombo}</kbd>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            )}

            {category === "appearance" && (
              <div className="settings-section-stack">
                <div className="settings-group">
                  <div className="settings-group-title">{t("settings.appearance.typography")}</div>
                  <div className="settings-row-split">
                    <label className="np-field">
                      <span>{t("settings.appearance.fontSize", { size: draft.fontSize })}</span>
                      <div className="kava-segmented">
                        {[12, 13, 14, 15, 16].map((sz) => (
                          <button
                            key={sz}
                            type="button"
                            className={`kava-seg-item ${draft.fontSize === sz ? "active" : ""}`}
                            onClick={() => patchDraft("fontSize", sz)}
                          >
                            {sz}px
                          </button>
                        ))}
                      </div>
                    </label>
                    <SwitchRow
                      label={t("settings.appearance.showMinimap")}
                      checked={draft.showMinimap}
                      onChange={(v) => patchDraft("showMinimap", v)}
                    />
                  </div>
                </div>

                <div className="settings-group">
                  <div className="settings-group-header">
                    <div className="settings-group-title">{t("settings.appearance.themes")}</div>
                    <div className="settings-theme-toolbar">
                      <button type="button" className="btn-primary" onClick={handleCreateTheme}>
                        {t("welcome.newTheme")}
                      </button>
                      <button type="button" onClick={handleImportTheme}>
                        {t("common.import")}
                      </button>
                    </div>
                  </div>
                  {themeNotice && (
                    <div className="welcome-notice" onClick={() => setThemeNotice(null)}>
                      {themeNotice}
                    </div>
                  )}
                  <div className="settings-theme-grid">
                    {visibleThemes.map((theme) => (
                      <div
                        key={theme.id}
                        className={`theme-card ${themeId === theme.id ? "active" : ""}`}
                        onClick={() => onChangeTheme(theme.id)}
                      >
                        <div className="theme-card-top">
                          <span className="theme-card-title">{theme.name}</span>
                          <span className="theme-swatches">
                            <span className="theme-swatch-dot" style={{ background: theme.colors.background }} />
                            <span className="theme-swatch-dot" style={{ background: theme.colors.surface }} />
                            <span className="theme-swatch-dot" style={{ background: theme.colors.accent_primary }} />
                            <span className="theme-swatch-dot" style={{ background: theme.colors.accent_secondary }} />
                          </span>
                        </div>
                        <div className="theme-card-desc">{theme.description}</div>
                        <div className="theme-card-footer">
                          <span className="theme-file-badge">{theme.id}.kavatheme.json</span>
                          <div className="theme-card-actions" onClick={(e) => e.stopPropagation()}>
                            <Tooltip content={t("common.export")} side="top">
                              <button
                                type="button"
                                className="kava-icon-btn sm"
                                onClick={() => handleExportTheme(theme.id)}
                                aria-label={t("common.export")}
                              >
                                <Icon name="action.external-link" size="sm" />
                              </button>
                            </Tooltip>
                            <Tooltip content={t("common.edit")} side="top">
                              <button
                                type="button"
                                className="kava-icon-btn sm"
                                onClick={() => setEditingTheme({ theme, isNew: false })}
                                aria-label={t("common.edit")}
                              >
                                <Icon name="action.edit" size="sm" />
                              </button>
                            </Tooltip>
                            {themes.length > 1 && (
                              <Tooltip content={t("common.delete")} side="top">
                                <button
                                  type="button"
                                  className="kava-icon-btn sm"
                                  onClick={() => handleDeleteTheme(theme.id)}
                                  aria-label={t("common.delete")}
                                >
                                  <Icon name="action.delete" size="sm" tone="err" />
                                </button>
                              </Tooltip>
                            )}
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            )}

            {category === "editor" && (
              <div className="settings-section-stack">
                <div className="settings-group">
                  <div className="settings-group-title">{t("settings.editor.formatting")}</div>
                  <div className="settings-row-split">
                    <div className="np-field">
                      <span>{t("settings.editor.tabSize")}</span>
                      <div className="kava-segmented">
                        {[2, 4, 8].map((sz) => (
                          <button
                            key={sz}
                            type="button"
                            className={`kava-seg-item ${draft.tabSize === sz ? "active" : ""}`}
                            onClick={() => patchDraft("tabSize", sz)}
                          >
                            {sz}
                          </button>
                        ))}
                      </div>
                    </div>
                    <SwitchRow
                      label={t("settings.editor.insertSpaces")}
                      checked={draft.insertSpaces}
                      onChange={(v) => patchDraft("insertSpaces", v)}
                    />
                  </div>
                </div>

                <div className="settings-group">
                  <div className="settings-group-title">{t("settings.editor.highlights")}</div>
                  {matches(t("settings.editor.highlightActiveLine")) && (
                    <SwitchRow
                      label={t("settings.editor.highlightActiveLine")}
                      checked={draft.highlightActiveLine}
                      onChange={(v) => patchDraft("highlightActiveLine", v)}
                    />
                  )}
                  {matches(t("settings.editor.highlightOccurrences")) && (
                    <SwitchRow
                      label={t("settings.editor.highlightOccurrences")}
                      checked={draft.highlightOccurrences}
                      onChange={(v) => patchDraft("highlightOccurrences", v)}
                    />
                  )}
                  {matches(t("settings.editor.highlightMatchingBrackets")) && (
                    <SwitchRow
                      label={t("settings.editor.highlightMatchingBrackets")}
                      checked={draft.highlightMatchingBrackets}
                      onChange={(v) => patchDraft("highlightMatchingBrackets", v)}
                    />
                  )}
                  {matches(t("settings.editor.rainbowBrackets")) && (
                    <SwitchRow
                      label={t("settings.editor.rainbowBrackets")}
                      checked={draft.rainbowBrackets}
                      onChange={(v) => patchDraft("rainbowBrackets", v)}
                    />
                  )}
                </div>

                <div className="settings-group">
                  <div className="settings-group-title">{t("settings.editor.qol")}</div>
                  {matches(t("settings.editor.inlineDiagnostics")) && (
                    <SwitchRow
                      label={t("settings.editor.inlineDiagnostics")}
                      checked={draft.inlineDiagnostics}
                      onChange={(v) => patchDraft("inlineDiagnostics", v)}
                    />
                  )}
                  {matches(t("settings.editor.stickyScroll")) && (
                    <SwitchRow
                      label={t("settings.editor.stickyScroll")}
                      checked={draft.stickyScroll}
                      onChange={(v) => patchDraft("stickyScroll", v)}
                    />
                  )}
                  {matches(t("settings.editor.breadcrumbs")) && (
                    <SwitchRow
                      label={t("settings.editor.breadcrumbs")}
                      checked={draft.breadcrumbs}
                      onChange={(v) => patchDraft("breadcrumbs", v)}
                    />
                  )}
                  {matches(t("settings.editor.indentGuides")) && (
                    <SwitchRow
                      label={t("settings.editor.indentGuides")}
                      checked={draft.indentGuides}
                      onChange={(v) => patchDraft("indentGuides", v)}
                    />
                  )}
                </div>

                <div className="settings-group">
                  <div className="settings-group-title">{t("settings.editor.folding")}</div>
                  {matches(t("settings.editor.codeFolding")) && (
                    <SwitchRow
                      label={t("settings.editor.codeFolding")}
                      checked={draft.codeFolding}
                      onChange={(v) => patchDraft("codeFolding", v)}
                    />
                  )}
                  {draft.codeFolding && matches(t("settings.editor.foldImportsByDefault")) && (
                    <SwitchRow
                      label={t("settings.editor.foldImportsByDefault")}
                      checked={draft.foldImportsByDefault}
                      onChange={(v) => patchDraft("foldImportsByDefault", v)}
                    />
                  )}
                  {draft.codeFolding && matches(t("settings.editor.foldCommentsByDefault")) && (
                    <SwitchRow
                      label={t("settings.editor.foldCommentsByDefault")}
                      checked={draft.foldCommentsByDefault}
                      onChange={(v) => patchDraft("foldCommentsByDefault", v)}
                    />
                  )}
                </div>

                <div className="settings-group">
                  <div className="settings-group-title">{t("settings.editor.typing")}</div>
                  {matches(t("settings.editor.autoClosePairs")) && (
                    <SwitchRow
                      label={t("settings.editor.autoClosePairs")}
                      checked={draft.autoClosePairs}
                      onChange={(v) => patchDraft("autoClosePairs", v)}
                    />
                  )}
                  {matches(t("settings.editor.autoIndent")) && (
                    <SwitchRow
                      label={t("settings.editor.autoIndent")}
                      checked={draft.autoIndent}
                      onChange={(v) => patchDraft("autoIndent", v)}
                    />
                  )}
                  {matches(t("settings.editor.autoJavadoc")) && (
                    <SwitchRow
                      label={t("settings.editor.autoJavadoc")}
                      checked={draft.autoJavadoc}
                      onChange={(v) => patchDraft("autoJavadoc", v)}
                    />
                  )}
                  {matches(t("settings.editor.postfixCompletion")) && (
                    <SwitchRow
                      label={t("settings.editor.postfixCompletion")}
                      checked={draft.postfixCompletion}
                      onChange={(v) => patchDraft("postfixCompletion", v)}
                    />
                  )}
                </div>
              </div>
            )}

            {category === "java" && (
              <div className="settings-section-stack">
                <div className="settings-group">
                  <div className="settings-group-title">{t("settings.java.completion")}</div>
                  <SwitchRow
                    label={t("settings.java.autoComplete")}
                    checked={draft.autoComplete}
                    onChange={(v) => patchDraft("autoComplete", v)}
                  />
                  <div className="np-field">
                    <span>{t("settings.java.autoCompleteDelay", { ms: draft.autoCompleteDelayMs })}</span>
                    <div className="kava-segmented">
                      {[100, 180, 300, 500].map((ms) => (
                        <button
                          key={ms}
                          type="button"
                          className={`kava-seg-item ${draft.autoCompleteDelayMs === ms ? "active" : ""}`}
                          onClick={() => patchDraft("autoCompleteDelayMs", ms)}
                        >
                          {ms} ms
                        </button>
                      ))}
                    </div>
                  </div>
                  <SwitchRow
                    label={t("settings.java.autoImportOnCompletion")}
                    checked={draft.autoImportOnCompletion}
                    onChange={(v) => patchDraft("autoImportOnCompletion", v)}
                  />
                  <SwitchRow
                    label={t("settings.java.inlayHints")}
                    checked={draft.inlayHints}
                    onChange={(v) => patchDraft("inlayHints", v)}
                  />
                </div>

                <div className="settings-group">
                  <div className="settings-group-title">{t("settings.java.saveActions")}</div>
                  <SwitchRow
                    label={t("settings.java.organizeImportsOnSave")}
                    checked={draft.organizeImportsOnSave}
                    onChange={(v) => patchDraft("organizeImportsOnSave", v)}
                  />
                  <SwitchRow
                    label={t("settings.java.formatOnSave")}
                    checked={draft.formatOnSave}
                    onChange={(v) => patchDraft("formatOnSave", v)}
                  />
                </div>
              </div>
            )}
          </div>
        </div>
      </ModalWindow>

      {editingTheme && (
        <ThemeEditorModal
          initial={editingTheme.theme}
          isNew={editingTheme.isNew}
          onClose={() => setEditingTheme(null)}
          onSave={handleSaveEditedTheme}
        />
      )}
    </>
  );
}
