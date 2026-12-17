import { ThemeFile, ThemeFonts } from "../api/tauri";

export type ThemeId = string;

export const DEFAULT_THEME_FONTS: ThemeFonts = {
  ui: "'Atkinson Hyperlegible Next', system-ui, -apple-system, sans-serif",
  console: "'Monaspace Neon', 'Cascadia Code', Consolas, monospace",
};

export const DEFAULT_THEMES: ThemeFile[] = [
  {
    id: "kava_dark",
    name: "Kava Dark (Tema Oscuro Clásico)",
    description:
      "Base oscura equilibrada en azul noche y pizarra con contraste óptimo para desarrollo continuo.",
    color_scheme: "dark",
    colors: {
      background: "#0B0D16",
      surface: "#131726",
      elevated_bubble: "#1D2338",
      border: "#2C344E",
      text_primary: "#E2E8F0",
      text_secondary: "#8892B0",
      accent_primary: "#122CA3",
      accent_secondary: "#0E9E9D",
      logo_cobalt: "#122CA3",
      logo_teal: "#0E9E9D",
    },
    fonts: { ...DEFAULT_THEME_FONTS },
  },
  {
    id: "kava_orchid",
    name: "Kava Orchid Skype IDE (Tema Púrpura / Orquídea)",
    description:
      "Tonos ciruela profunda, violeta y rosa orquídea con degradados vibrantes táctiles estilo Skype.",
    color_scheme: "dark",
    colors: {
      background: "#15121F",
      surface: "#1E1A2C",
      elevated_bubble: "#29233B",
      border: "#3D3554",
      text_primary: "#F2EEF7",
      text_secondary: "#AFA7C2",
      accent_primary: "#B5659E",
      accent_secondary: "#7E6BA8",
      logo_cobalt: "#122CA3",
      logo_teal: "#0E9E9D",
    },
    fonts: { ...DEFAULT_THEME_FONTS },
  },
  {
    id: "kava_carbon",
    name: "Kava Carbon Skype IDE (Tema Negros y Grises)",
    description:
      "Negros carbón, grafito y acero con acentos mínimos reservados para el icono y estados en vivo.",
    color_scheme: "dark",
    colors: {
      background: "#0A0A0C",
      surface: "#141518",
      elevated_bubble: "#202226",
      border: "#2E3138",
      text_primary: "#F1F3F5",
      text_secondary: "#8E94A0",
      accent_primary: "#122CA3",
      accent_secondary: "#202226",
      logo_cobalt: "#122CA3",
      logo_teal: "#0E9E9D",
    },
    fonts: { ...DEFAULT_THEME_FONTS },
  },
  {
    id: "kava_mist",
    name: "Kava Mist Skype IDE (Tema Claro Niebla)",
    description:
      "Tema claro de bajo deslumbramiento en tonos niebla, piedra y pizarra suave, libre de blancos puros.",
    color_scheme: "light",
    colors: {
      background: "#E9ECEA",
      surface: "#DCE2E0",
      elevated_bubble: "#F1F3F2",
      border: "#C5CECC",
      text_primary: "#232B35",
      text_secondary: "#5B6773",
      accent_primary: "#122CA3",
      accent_secondary: "#0E9E9D",
      logo_cobalt: "#122CA3",
      logo_teal: "#0E9E9D",
    },
    fonts: { ...DEFAULT_THEME_FONTS },
  },
  {
    id: "kava_paper",
    name: "Kava Paper Skype IDE (Tema Claro Beige / Papel)",
    description:
      "Tema claro cálido en tonos pergamino, arena y lino que reduce la fatiga visual con estética orgánica.",
    color_scheme: "light",
    colors: {
      background: "#EFE9DC",
      surface: "#E4DBCA",
      elevated_bubble: "#F7F3EA",
      border: "#CFC4B0",
      text_primary: "#2B2621",
      text_secondary: "#6B6257",
      accent_primary: "#122CA3",
      accent_secondary: "#0E9E9D",
      logo_cobalt: "#122CA3",
      logo_teal: "#0E9E9D",
    },
    fonts: { ...DEFAULT_THEME_FONTS },
  },
];

const THEME_STORAGE_KEY = "kavaide.theme";

export function shortThemeName(name: string): string {
  const idx = name.indexOf("(");
  if (idx > 0)
    return name.slice(0, idx).trim();
  return name;
}

function parseHexRgb(hex: string): [number, number, number] | null {
  const clean = hex.trim().replace(/^#/, "");
  if (!/^[0-9a-fA-F]{6}$/.test(clean))
    return null;
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16),
  ];
}

function mixHex(a: string, b: string, weightB: number): string {
  const ra = parseHexRgb(a);
  const rb = parseHexRgb(b);
  if (!ra || !rb)
    return a;
  const wA = 1 - weightB;
  const r = Math.round(ra[0] * wA + rb[0] * weightB);
  const g = Math.round(ra[1] * wA + rb[1] * weightB);
  const bl = Math.round(ra[2] * wA + rb[2] * weightB);
  return `#${[r, g, bl].map((v) => v.toString(16).padStart(2, "0")).join("")}`;
}

function relLuminance(hex: string): number {
  const rgb = parseHexRgb(hex);
  if (!rgb)
    return 0;
  const lin = rgb.map((c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
}

export function loadSavedThemeId(): ThemeId {
  try {
    const raw = localStorage.getItem(THEME_STORAGE_KEY);
    if (raw && raw.trim())
      return raw;
  } catch {
    // ignore storage access issues
  }
  return "kava_dark";
}

export function applyThemeFile(theme: ThemeFile): ThemeFile {
  const { colors } = theme;
  const fonts = {
    ui: theme.fonts?.ui?.trim() || DEFAULT_THEME_FONTS.ui,
    console: theme.fonts?.console?.trim() || DEFAULT_THEME_FONTS.console,
  };
  const isLight = theme.color_scheme === "light" || relLuminance(colors.background) > 0.45;
  const accentLum = relLuminance(colors.accent_primary);
  const accentFg = isLight
    ? accentLum > 0.45
      ? mixHex(colors.accent_primary, "#000000", 0.35)
      : colors.accent_primary
    : accentLum < 0.16
    ? mixHex(colors.accent_primary, "#ffffff", 0.42)
    : colors.accent_primary;

  const accentOnFill = accentLum > 0.45 ? "#11141a" : "#ffffff";
  const accentFillHover = isLight
    ? mixHex(colors.accent_primary, "#ffffff", 0.12)
    : mixHex(colors.accent_primary, "#ffffff", 0.14);

  const selectedBg = isLight
    ? mixHex(colors.surface, colors.accent_primary, 0.18)
    : mixHex(colors.surface, colors.accent_primary, 0.20);
  const hoverBg = isLight
    ? mixHex(colors.surface, "#000000", 0.06)
    : colors.elevated_bubble;
  const codeBg = isLight
    ? colors.elevated_bubble
    : mixHex(colors.background, "#000000", 0.28);
  const statusBarBg = isLight
    ? mixHex(colors.surface, "#000000", 0.05)
    : mixHex(colors.background, "#000000", 0.2);

  const syntax = isLight
    ? {
        keyword: "#8b2fc9",
        type: "#8a5a00",
        fn: "#122ca3",
        str: "#226f37",
        constVal: "#a14c12",
        comment: "#6b7280",
        op: "#0c7c7b",
        prop: "#b4232c",
        variable: colors.text_primary,
      }
    : {
        keyword: accentLum > 0.2 ? colors.accent_primary : "#c678dd",
        type: "#e5c07b",
        fn: "#61afef",
        str: "#98c379",
        constVal: "#d19a66",
        comment: "#6c7689",
        op: "#56b6c2",
        prop: "#e06c75",
        variable: "#abb2bf",
      };

  const vars: Record<string, string> = {
    "color-scheme": isLight ? "light" : "dark",
    "--font-ui": fonts.ui,
    "--font-console": fonts.console,
    "--bg": colors.background,
    "--panel": colors.surface,
    "--panel-alt": colors.elevated_bubble,
    "--border": colors.border,
    "--text": colors.text_primary,
    "--muted": colors.text_secondary,
    "--accent": accentFg,
    "--accent-primary": colors.accent_primary,
    "--accent-secondary": colors.accent_secondary,
    "--accent-fill": colors.accent_primary,
    "--accent-fill-hover": accentFillHover,
    "--accent-on-fill": accentOnFill,
    "--logo-cobalt": colors.logo_cobalt,
    "--logo-teal": colors.logo_teal,
    "--selected-bg": selectedBg,
    "--hover-bg": hoverBg,
    "--code-bg": codeBg,
    "--statusbar-bg": statusBarBg,
    "--ok": isLight ? "#197a38" : "#3fb950",
    "--warn": isLight ? "#9c6500" : "#e5c07b",
    "--err": isLight ? "#c92a2a" : "#f85149",
    "--warn-bg": isLight ? "rgba(156, 101, 0, 0.12)" : "rgba(229, 192, 123, 0.14)",
    "--warn-border": isLight ? "#c99b3b" : "#7a6128",
    "--ok-bg": isLight ? "rgba(25, 122, 56, 0.12)" : "rgba(63, 185, 80, 0.14)",
    "--err-bg": isLight ? "rgba(201, 42, 42, 0.12)" : "rgba(248, 81, 73, 0.14)",
    "--err-text": isLight ? "#8f1919" : "#ffb4ae",
    "--shadow": isLight
      ? "0 10px 26px rgba(35, 43, 53, 0.18)"
      : "0 10px 28px rgba(0, 0, 0, 0.62)",
    "--tok-keyword": syntax.keyword,
    "--tok-type": syntax.type,
    "--tok-function": syntax.fn,
    "--tok-string": syntax.str,
    "--tok-constant": syntax.constVal,
    "--tok-comment": syntax.comment,
    "--tok-operator": syntax.op,
    "--tok-property": syntax.prop,
    "--tok-variable": syntax.variable,
    "--icon-fg": isLight ? "#0f172a" : "#f8fafc",
    "--icon-fg-muted": isLight ? "#334155" : "#cbd5e1",
    "--icon-run": isLight ? "#157a33" : "#56e36a",
    "--icon-debug": isLight ? "#b54708" : "#ffb946",
    "--icon-stop": isLight ? "#c61a24" : "#ff6b63",
    "--icon-warn": isLight ? "#9a5b00" : "#ffd166",
    "--icon-err": isLight ? "#c61a24" : "#ff6b63",
    "--icon-info": isLight ? "#0550ae" : "#79c0ff",
    "--icon-java": isLight ? "#b53f00" : "#ff9b54",
    "--icon-folder": isLight ? "#3e4c59" : "#b0bdd6",
    "--icon-folder-src": isLight ? "#0550ae" : "#79c0ff",
    "--icon-folder-test": isLight ? "#157a33" : "#56e36a",
    "--icon-folder-res": isLight ? "#6e40c9" : "#d2a8ff",
    "--icon-git-mod": isLight ? "#9a5b00" : "#ffd166",
    "--icon-git-add": isLight ? "#157a33" : "#56e36a",
    "--icon-git-del": isLight ? "#c61a24" : "#ff6b63",
    "--icon-git-ren": isLight ? "#0550ae" : "#79c0ff",
    "--icon-mcp-on": isLight ? "#007a7a" : "#22d3d1",
    "--icon-agent-direct": isLight ? "#b54708" : "#ffb946",
    "--icon-agent-review": isLight ? "#0550ae" : "#79c0ff",
  };

  const root = document.documentElement;
  for (const [key, val] of Object.entries(vars))
    root.style.setProperty(key, val);

  root.dataset.theme = theme.id;
  try {
    localStorage.setItem(THEME_STORAGE_KEY, theme.id);
  } catch {
    // ignore storage access issues
  }
  return theme;
}
