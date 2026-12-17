import { useState } from "react";
import { ThemeColors, ThemeFile, ThemeFonts } from "../api/tauri";
import { t } from "../i18n";
import { DEFAULT_THEME_FONTS } from "../themes/palettes";
import { Icon } from "../icons/Icon";
import { Tooltip } from "./Tooltip";
import { ModalWindow } from "./ModalWindow";

interface ThemeEditorModalProps {
  initial: ThemeFile;
  isNew: boolean;
  onClose: () => void;
  onSave: (theme: ThemeFile) => Promise<void>;
}

const COLOR_KEYS: (keyof ThemeColors)[] = [
  "background",
  "surface",
  "elevated_bubble",
  "border",
  "text_primary",
  "text_secondary",
  "accent_primary",
  "accent_secondary",
  "logo_cobalt",
  "logo_teal",
];

export function ThemeEditorModal({
  initial,
  isNew,
  onClose,
  onSave,
}: ThemeEditorModalProps) {
  const [draft, setDraft] = useState<ThemeFile>(() => ({
    ...initial,
    colors: { ...initial.colors },
    fonts: {
      ui: initial.fonts?.ui ?? DEFAULT_THEME_FONTS.ui,
      console: initial.fonts?.console ?? DEFAULT_THEME_FONTS.console,
    },
  }));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const updateColor = (key: keyof ThemeColors, value: string) => {
    setDraft((prev) => ({
      ...prev,
      colors: { ...prev.colors, [key]: value },
    }));
  };

  const updateFont = (key: keyof ThemeFonts, value: string) => {
    setDraft((prev) => ({
      ...prev,
      fonts: {
        ui: prev.fonts?.ui ?? DEFAULT_THEME_FONTS.ui,
        console: prev.fonts?.console ?? DEFAULT_THEME_FONTS.console,
        [key]: value,
      },
    }));
  };

  const handleSubmit = async () => {
    if (!draft.name.trim()) {
      setError(t("themeEditor.err.nameRequired"));
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const normalizedId = (draft.id.trim() || draft.name)
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, "_")
        .replace(/^_+|_+$/g, "");
      await onSave({
        ...draft,
        id: normalizedId || "custom_theme",
        name: draft.name.trim(),
        description: draft.description.trim(),
      });
    } catch (err) {
      setError(String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <ModalWindow
      className="theme-editor-modal"
      header={
        <>
          <span>
            {isNew
              ? t("themeEditor.newTitle")
              : t("themeEditor.editTitle", { id: initial.id })}
          </span>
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
          <button type="button" onClick={onClose} disabled={saving}>
            {t("common.cancel")}
          </button>
          <button
            type="button"
            className="btn-primary"
            onClick={handleSubmit}
            disabled={saving}
          >
            {saving ? t("themeEditor.saving") : t("themeEditor.saveFile")}
          </button>
        </div>
      }
    >
      <div className="modal-body theme-editor-body">
          <div className="theme-meta-grid">
            <label className="np-field">
              <span>{t("themeEditor.name")}</span>
              <input
                type="text"
                value={draft.name}
                onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                placeholder="Mi tema personalizado"
                autoFocus
              />
            </label>

            <label className="np-field">
              <span>{t("themeEditor.id")}</span>
              <input
                type="text"
                value={draft.id}
                disabled={!isNew}
                onChange={(e) => setDraft({ ...draft, id: e.target.value })}
                placeholder="mi_tema"
              />
            </label>
          </div>

          <div className="theme-meta-grid">
            <label className="np-field">
              <span>{t("themeEditor.description")}</span>
              <input
                type="text"
                value={draft.description}
                onChange={(e) => setDraft({ ...draft, description: e.target.value })}
                placeholder="..."
              />
            </label>

            <div className="np-field">
              <span>{t("themeEditor.baseMode")}</span>
              <div className="np-kind-group">
                {(["dark", "light"] as const).map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    className={`np-kind-btn ${draft.color_scheme === mode ? "active" : ""}`}
                    onClick={() => setDraft({ ...draft, color_scheme: mode })}
                  >
                    {mode === "dark" ? t("themeEditor.dark") : t("themeEditor.light")}
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div className="theme-meta-grid">
            <label className="np-field">
              <span>{t("themeEditor.fontUi")}</span>
              <input
                type="text"
                value={draft.fonts?.ui ?? DEFAULT_THEME_FONTS.ui}
                onChange={(e) => updateFont("ui", e.target.value)}
              />
            </label>

            <label className="np-field">
              <span>{t("themeEditor.fontConsole")}</span>
              <input
                type="text"
                value={draft.fonts?.console ?? DEFAULT_THEME_FONTS.console}
                onChange={(e) => updateFont("console", e.target.value)}
              />
            </label>
          </div>

          <div className="theme-colors-grid">
            {COLOR_KEYS.map((key) => {
              const val = draft.colors[key];
              const pickerVal = /^#[0-9a-fA-F]{6}$/.test(val) ? val : "#000000";
              return (
                <label key={key} className="theme-color-row">
                  <span>{t(`themeEditor.color.${key}`)}</span>
                  <div className="theme-color-inputs">
                    <input
                      type="color"
                      value={pickerVal}
                      onChange={(e) => updateColor(key, e.target.value)}
                    />
                    <input
                      type="text"
                      value={val}
                      onChange={(e) => updateColor(key, e.target.value)}
                      maxLength={9}
                    />
                  </div>
                </label>
              );
            })}
          </div>

          {error && <div className="welcome-error">{error}</div>}
      </div>
    </ModalWindow>
  );
}
