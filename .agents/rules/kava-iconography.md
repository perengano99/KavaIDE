---
trigger: always_on
---

# KavaIDE Iconography & Icon Buttons Rule

- **Icon-first UI**: Prefer icon-only buttons + `<Tooltip>` (`ui/src/components/Tooltip.tsx`) over text labels in toolbars, panels, `StatusBar`, row actions, and modal headers. Keep text only for primary modal footer actions, menu items (with leading `xs` icon), and form labels.
- **No inline SVGs / Unicode / emojis**: Never hardcode inline `<svg>` or Unicode/emoji glyphs (`×`, `☰`, `↻`, `▶`, `🐞`, `⚙`, `▾`, `▸`) for UI icons. Always use `<Icon name="..." size="..." tone="..." />` from `ui/src/icons/Icon.tsx`.
- **100% Offline SVG Registry**: All icons live in `ui/src/icons/paths.ts` (`viewBox="0 -960 960 960"`) and are typed in `ui/src/icons/types.ts` using canonical namespace IDs (`nav.*`, `action.*`, `search.*`, `editor.*`, `folder.*`, `file.*`, `run.*`, `build.*`, `debug.*`, `git.*`, `term.*`, `diag.*`, `sys.*`, `mcp.*`). Zero external CDNs or web fonts.
- **Adding new icons**:
  1. Extract path `d` from **Google Material Symbols Rounded** (`wght 400`).
  2. If Material Symbols lacks a precise glyph (e.g., Gradle elephant, Maven M, Java cup, Git nodes), author a custom SVG path in `viewBox="0 -960 960 960"` matching Material Symbols Rounded geometry and stroke weight.
- **Sizing & weight**: Use hierarchy sizes `xs` (16px), `sm` (18px), `md` (20px), `lg` (22px). Stroke reinforcement (`paint-order: stroke fill`, rounded caps/joins) is handled by `.kava-icon--*` in `ui/src/styles.css`.
- **Flat icon buttons (no Frutiger frame)**: All icon buttons MUST remain flat/frameless (`background: transparent; border: none; box-shadow: none;`, class `.kava-icon-btn` or equivalent). Never apply Frutiger gradients, borders, or specular inset shadows to icon buttons.
- **Theme contrast**: Use high-contrast `--icon-fg` / `--icon-fg-muted` and semantic `--icon-*` tokens defined in `ui/src/themes/palettes.ts` (adapted for dark and light themes). Apply semantic `tone` props to panel, run/debug, diagnostic, git, and status icons.
- **Accessibility & tooltips**: Every icon-only button MUST be wrapped in `<Tooltip>` (with `shortcut`/`detail` when relevant) and include `aria-label`.
