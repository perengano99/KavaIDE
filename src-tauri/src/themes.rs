use std::path::{Path, PathBuf};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ThemeColors {
    pub background: String,
    pub surface: String,
    pub elevated_bubble: String,
    pub border: String,
    pub text_primary: String,
    pub text_secondary: String,
    pub accent_primary: String,
    pub accent_secondary: String,
    pub logo_cobalt: String,
    pub logo_teal: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ThemeFonts {
    pub ui: String,
    pub console: String,
}

impl Default for ThemeFonts {
    fn default() -> Self {
        Self {
            ui: "'Atkinson Hyperlegible Next', system-ui, -apple-system, sans-serif".into(),
            console: "'Monaspace Neon', 'Cascadia Code', Consolas, monospace".into(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ThemeFile {
    pub id: String,
    pub name: String,
    pub description: String,
    #[serde(default = "default_color_scheme")]
    pub color_scheme: String,
    pub colors: ThemeColors,
    #[serde(default)]
    pub fonts: ThemeFonts,
}

fn default_color_scheme() -> String {
    "dark".to_string()
}

pub fn themes_dir() -> PathBuf {
    if let Ok(exe) = std::env::current_exe() {
        let mut dir = exe.parent();
        for _ in 0..4 {
            let Some(d) = dir else { break };
            let rt = d.join("runtime");
            if rt.is_dir() {
                return rt.join("themes");
            }
            dir = d.parent();
        }
        if let Some(parent) = exe.parent() {
            return parent.join("runtime").join("themes");
        }
    }
    std::env::current_dir()
        .unwrap_or_else(|_| PathBuf::from("."))
        .join("runtime")
        .join("themes")
}

pub fn sanitize_theme_id(raw: &str) -> String {
    let cleaned: String = raw
        .trim()
        .to_lowercase()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '_' || c == '-' { c } else { '_' })
        .collect();
    let trimmed = cleaned.trim_matches('_').to_string();
    if trimmed.is_empty() {
        "custom_theme".to_string()
    } else {
        trimmed
    }
}

fn builtin_themes() -> Vec<ThemeFile> {
    vec![
        ThemeFile {
            id: "kava_dark".into(),
            name: "Kava Dark (Tema Oscuro Clásico)".into(),
            description: "Base oscura equilibrada en azul noche y pizarra con contraste óptimo para desarrollo continuo.".into(),
            color_scheme: "dark".into(),
            colors: ThemeColors {
                background: "#0B0D16".into(),
                surface: "#131726".into(),
                elevated_bubble: "#1D2338".into(),
                border: "#2C344E".into(),
                text_primary: "#E2E8F0".into(),
                text_secondary: "#8892B0".into(),
                accent_primary: "#122CA3".into(),
                accent_secondary: "#0E9E9D".into(),
                logo_cobalt: "#122CA3".into(),
                logo_teal: "#0E9E9D".into(),
            },
            fonts: ThemeFonts::default(),
        },
        ThemeFile {
            id: "kava_orchid".into(),
            name: "Kava Orchid Skype IDE (Tema Púrpura / Orquídea)".into(),
            description: "Tonos ciruela profunda, violeta y rosa orquídea con degradados vibrantes táctiles estilo Skype.".into(),
            color_scheme: "dark".into(),
            colors: ThemeColors {
                background: "#15121F".into(),
                surface: "#1E1A2C".into(),
                elevated_bubble: "#29233B".into(),
                border: "#3D3554".into(),
                text_primary: "#F2EEF7".into(),
                text_secondary: "#AFA7C2".into(),
                accent_primary: "#B5659E".into(),
                accent_secondary: "#7E6BA8".into(),
                logo_cobalt: "#122CA3".into(),
                logo_teal: "#0E9E9D".into(),
            },
            fonts: ThemeFonts::default(),
        },
        ThemeFile {
            id: "kava_carbon".into(),
            name: "Kava Carbon Skype IDE (Tema Negros y Grises)".into(),
            description: "Negros carbón, grafito y acero con acentos mínimos reservados para el icono y estados en vivo.".into(),
            color_scheme: "dark".into(),
            colors: ThemeColors {
                background: "#0A0A0C".into(),
                surface: "#141518".into(),
                elevated_bubble: "#202226".into(),
                border: "#2E3138".into(),
                text_primary: "#F1F3F5".into(),
                text_secondary: "#8E94A0".into(),
                accent_primary: "#122CA3".into(),
                accent_secondary: "#202226".into(),
                logo_cobalt: "#122CA3".into(),
                logo_teal: "#0E9E9D".into(),
            },
            fonts: ThemeFonts::default(),
        },
        ThemeFile {
            id: "kava_mist".into(),
            name: "Kava Mist Skype IDE (Tema Claro Niebla)".into(),
            description: "Tema claro de bajo deslumbramiento en tonos niebla, piedra y pizarra suave, libre de blancos puros.".into(),
            color_scheme: "light".into(),
            colors: ThemeColors {
                background: "#E9ECEA".into(),
                surface: "#DCE2E0".into(),
                elevated_bubble: "#F1F3F2".into(),
                border: "#C5CECC".into(),
                text_primary: "#232B35".into(),
                text_secondary: "#5B6773".into(),
                accent_primary: "#122CA3".into(),
                accent_secondary: "#0E9E9D".into(),
                logo_cobalt: "#122CA3".into(),
                logo_teal: "#0E9E9D".into(),
            },
            fonts: ThemeFonts::default(),
        },
        ThemeFile {
            id: "kava_paper".into(),
            name: "Kava Paper Skype IDE (Tema Claro Beige / Papel)".into(),
            description: "Tema claro cálido en tonos pergamino, arena y lino que reduce la fatiga visual con estética orgánica.".into(),
            color_scheme: "light".into(),
            colors: ThemeColors {
                background: "#EFE9DC".into(),
                surface: "#E4DBCA".into(),
                elevated_bubble: "#F7F3EA".into(),
                border: "#CFC4B0".into(),
                text_primary: "#2B2621".into(),
                text_secondary: "#6B6257".into(),
                accent_primary: "#122CA3".into(),
                accent_secondary: "#0E9E9D".into(),
                logo_cobalt: "#122CA3".into(),
                logo_teal: "#0E9E9D".into(),
            },
            fonts: ThemeFonts::default(),
        },
    ]
}

fn ensure_seeded(dir: &Path) -> Result<(), String> {
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let has_any = std::fs::read_dir(dir)
        .map_err(|e| e.to_string())?
        .flatten()
        .any(|e| {
            e.file_name()
                .to_string_lossy()
                .ends_with(".kavatheme.json")
        });
    if !has_any {
        for theme in builtin_themes() {
            let file = dir.join(format!("{}.kavatheme.json", theme.id));
            let json = serde_json::to_string_pretty(&theme).map_err(|e| e.to_string())?;
            std::fs::write(file, json).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

pub fn load_all_themes() -> Result<Vec<ThemeFile>, String> {
    let dir = themes_dir();
    ensure_seeded(&dir)?;
    let mut out = Vec::new();
    for entry in std::fs::read_dir(&dir).map_err(|e| e.to_string())?.flatten() {
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().into_owned();
        if !name.ends_with(".kavatheme.json") || !path.is_file() {
            continue;
        }
        if let Ok(raw) = std::fs::read_to_string(&path) {
            if let Ok(theme) = serde_json::from_str::<ThemeFile>(&raw) {
                out.push(theme);
            }
        }
    }
    out.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    Ok(out)
}

pub fn write_theme_file(mut theme: ThemeFile) -> Result<ThemeFile, String> {
    let dir = themes_dir();
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    theme.id = sanitize_theme_id(&theme.id);
    if theme.name.trim().is_empty() {
        theme.name = theme.id.clone();
    }
    let path = dir.join(format!("{}.kavatheme.json", theme.id));
    let json = serde_json::to_string_pretty(&theme).map_err(|e| e.to_string())?;
    std::fs::write(path, json).map_err(|e| e.to_string())?;
    Ok(theme)
}

pub fn remove_theme_file(id: &str) -> Result<(), String> {
    let dir = themes_dir();
    let safe = sanitize_theme_id(id);
    let path = dir.join(format!("{safe}.kavatheme.json"));
    if path.is_file() {
        std::fs::remove_file(path).map_err(|e| e.to_string())?;
    }
    Ok(())
}

pub fn read_theme_from_path(path: &Path) -> Result<ThemeFile, String> {
    let raw = std::fs::read_to_string(path).map_err(|e| e.to_string())?;
    let mut theme: ThemeFile = serde_json::from_str(&raw)
        .map_err(|e| format!("Invalid .kavatheme.json format: {e}"))?;
    if theme.id.trim().is_empty() {
        let stem = path
            .file_stem()
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_else(|| "imported_theme".into());
        theme.id = sanitize_theme_id(stem.trim_end_matches(".kavatheme"));
    } else {
        theme.id = sanitize_theme_id(&theme.id);
    }
    Ok(theme)
}
