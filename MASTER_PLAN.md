# KavaIDE — MASTER_PLAN.md

## 1. Objetivo y Alcance
IDE personal Windows-nativo enfocado 100% en Java. Reduce RAM de 4–6 GB (IntelliJ) a ~600 MB–1.6 GB activos (~180–350 MB en reposo/hibernación). Coexistencia nativa humano + agentes IA externos vía servidor MCP embebido sobre buffers `Rope` y AST `tree-house`/Tree-sitter.

- **Nombre / Repo:** `KavaIDE` (GitHub público, `perengano99/KavaIDE`).
- **Licencia:** `Apache-2.0` para código propio; `MPL-2.0` preservada a nivel de archivo en `crates/vendor/helix-*`.
- **Paradigma edición:** No modal (estándar). UI clásica modernizada (árbol de proyecto + editor + paneles inferiores).
- **Distribución objetivo:** Ejecutable Windows nativo standalone (`.exe` release con frontend `ui/dist` embebido vía `custom-protocol` de Tauri v2, sin depender de servidor localhost/Node.js en runtime; instalador NSIS/MSI opcional).
- **Alcance incluido:** Autocompletado, navegación semántica, refactorizaciones automáticas, generación de código, Run/Debug Configurations (estilo IntelliJ), decompilador + navegador `.jar`, diagnósticos en tiempo real, formateo de documento, atajos de edición/herramientas, tareas Maven/Gradle, multi-terminal Windows (PowerShell 5.1/CMD con detección clicable de stacktraces Java), highlights, documentación rápida inteligente, editor/formatter JSON, Git GUI mínima (status, diff, stage, commit, push), sintaxis auxiliar (`xml`, `json`, `yaml`, `properties`, `toml`, `gradle`/`groovy`/`kts`, `md`).
- **Descartado:** DB/SQL client, HTTP client, plugin marketplace, soporte de otros lenguajes generales, agente IA embebido (delegado a agentes externos).

---

## 2. Decisiones Técnicas Críticas (Revisión Requerida)

> [!IMPORTANT]
> **Veredicto no complaciente sobre 3.1 + 3.4 (LSP):** Se mantiene interfaz enchufable `JavaLspBackend` (opción C), **pero MVP arranca con `Eclipse JDT.LS`, NO con `JLS` (`georgewfraser/java-language-server`)**.
>
> **Justificación técnica:**
> 1. **JDK 25 (Temurin 25.0.1 LTS instalado):** `JLS` tiene mantenimiento estancado, usa APIs internas `com.sun.tools.javac.*` y carece de soporte estable para JDK 21/25. `Eclipse JDT.LS >= 1.51.0` soporta JDK 8–25 y corre nativamente sobre tu JDK 25.
> 2. **Depuración avanzada (3.4):** Breakpoints condicionales, evaluación de expresiones, *Hot Code Replace* y attach remoto requieren `java-debug` (OSGi bundle exclusivo de `JDT.LS`). Con `JLS` habría que implementar un adaptador JDWP completo desde cero.
> 3. **Requisitos 1.1:** Decompilador `.class` (`jdt://` + FernFlower/Vineflower), refactorizaciones complejas, generación de código, formateo, Maven (m2e), Gradle (Buildship) y Lombok (`-javaagent`) vienen integrados en `JDT.LS`; en `JLS` faltan o son parciales.
> 4. **Mitigación de RAM:** En JDK 25, Generational ZGC (`-XX:+UseZGC -XX:ZUncommitDelay=30`) devuelve páginas no usadas al OS. Sumado a perfiles `-Xmx` (`512m`/`768m`/`1200m`), hibernación por inactividad y watchdog en Rust, `JDT.LS` entra holgadamente en presupuesto 600 MB–1.6 GB. `JLS`/modo `javac` ligero queda como backend opcional futuro detrás de `JavaLspBackend`.

> [!WARNING]
> **Prerrequisitos faltantes en host local (verificados):**
> - `rustc` / `cargo`: NO instalados (`vswhere.exe`/MSVC sí detectado). Requiere instalar `Rustlang.Rustup` (vía `winget`) para compilar workspace en Fase 2.
> - `gh` (GitHub CLI): NO instalado. Opciones para Fase 2: (A) instalar `GitHub.cli` vía `winget` y autenticar `gh auth login` para crear `perengano99/KavaIDE`, o (B) creas repo vacío público manualmente en GitHub y conecto `origin` vía `git`.

---

## 3. Arquitectura del Sistema

```mermaid
flowchart TB
    subgraph UI["Frontend WebView2 (Tauri v2)"]
        EditorUI["Editor Canvas/DOM + Highlights + Diff Overlay"]
        Panels["Tree / Git Minimal / Run-Debug / Multi-Terminal UI"]
    end

    subgraph Core["Backend Rust (Tauri Core + Cargo Workspace)"]
        Bridge["kava-app (IPC Commands + Event Stream)"]
        DocEngine["kava-editor (helix-core Rope + Transactions + Undo/Diff History)"]
        AST["kava-syntax (tree-house: java, json, xml, yaml, gradle, properties)"]
        MCP["kava-mcp (MCP Server stdio/SSE + On/Off Toggle)"]
        LSP["kava-java-lsp (Trait JavaLspBackend -> JDT.LS + FernFlower)"]
        DAP["kava-dap (java-debug client + Run/Debug Configurations)"]
        PTY["kava-terminal (ConPTY PowerShell/CMD + Stacktrace Linker)"]
        Git["kava-git (git2 / git CLI: status, diff, commit, push)"]
        Watchdog["kava-memguard (RAM Monitor, LSP Hibernation, Gradle Daemon Stop)"]
    end

    subgraph External["Procesos Externos"]
        Agents["Agentes IA Externos (Antigravity / Claude Code / Codex)"]
        JDT["JVM JDT.LS + java-debug + java-test (Temurin JDK 25, ZGC)"]
        Build["Maven / Gradle / Unmanaged javac"]
    end

    UI <-->|"IPC delta-based (sin copiar archivos completos)"| Bridge
    Bridge <--> DocEngine
    Bridge <--> AST
    Bridge <--> PTY
    Bridge <--> Git
    Bridge <--> DAP
    MCP <--> DocEngine
    MCP <--> AST
    MCP <--> LSP
    MCP <--> Build
    Agents <-->|"MCP JSON-RPC"| MCP
    LSP <-->|"LSP JSON-RPC"| JDT
    DAP <-->|"DAP JSON-RPC"| JDT
    Watchdog -.->|"RSS check / ZGC / hibernate / restart"| JDT
    Watchdog -.->|"idle stop"| Build
    Watchdog -.->|"evict inactive AST & Rope / trim terminal"| DocEngine
```

### Principios Arquitectónicos Clave
- **Fuente única de verdad en Rust:** Buffers viven exclusivamente en `helix-core::Rope` dentro de `kava-editor`. Frontend WebView2 recibe solo viewport visible (líneas + spans de highlight + diagnósticos), eliminando duplicación de memoria y serialización pesada por IPC.
- **Concurrencia Humano + Agente:** Toda mutación (teclado UI o herramienta MCP) pasa por `DocumentStore` como `helix_core::Transaction` atómica con versión monotónica (`doc_version`).
  - **Modo por defecto (`Direct`):** MCP aplica transacciones al `Rope` en vivo sin diálogo bloqueante; registra `DiffEntry` en `EditHistory` (autor: `User | Agent`, timestamp, delta inverso) para `Undo` instantáneo o reversión coordinada con agente externo.
  - **Modo alternativo (`Review`):** Toggle rápido en barra superior; cambios MCP se almacenan en buffer staging hasta aprobar/rechazar inline.
  - **Política de permisos:** Delegada al agente externo. Botón visible en status bar (encendido por defecto) activa/desactiva servidor MCP (`kava-mcp`) como *kill switch* inmediato.
- **Selección de JDK multi-versión:** Escaneo automático de `JAVA_HOME` + carpetas estándar Windows (`C:\Program Files\Eclipse Adoptium`, `Java`, `Zulu`, `Microsoft`, `BellSoft`) + selector manual por proyecto (`.kava/project.json`). `JDT.LS` corre siempre en runtime JDK 25 y compila contra JDK target del proyecto (`java.configuration.runtimes`).

---

## 4. Presupuesto y Políticas Activas de RAM

| Componente | Presupuesto Activo | Presupuesto Reposo / Hibernado | Mecanismo de Control |
|---|---|---|---|
| Rust Core + `helix-core` + MCP + PTY | 40–90 MB | 30–60 MB | Evicción de ASTs y buffers de pestañas inactivas (>10 min sin foco, sin dirty state). |
| Tauri WebView2 (Windows) | 120–220 MB | 80–150 MB | Virtualización estricta de editor/árbol, truncado de scrollback terminal (ej. 5,000 líneas por tab), sin librerías UI pesadas. |
| `Eclipse JDT.LS` + `java-debug` | 450–1,100 MB | 0 MB (hibernado) / 180–300 MB (ZGC uncommit) | Perfiles `-Xmx` (`Light: 512m`, `Balanced: 896m`, `Large: 1400m`), `-XX:+UseZGC -XX:ZUncommitDelay=30`, modo lectura sin LSP al abrir. |
| Gradle Daemon / Maven | 0–300 MB (solo bajo demanda) | 0 MB | `gradle --stop` automático tras inactividad; exclusión de `target/`, `build/`, `.gradle/`, `.git/`; sources/Javadoc bajo demanda. |
| **Total objetivo** | **~610 MB – 1.6 GB** | **~110 – 450 MB** | **Watchdog `kava-memguard`**: muestreo RSS cada 10s vía Win32 `GetProcessMemoryInfo`; si LSP excede umbral configurado -> notificación + reinicio limpio preservando buffers. |

---

## 5. Estructura de Carpetas y Cargo Workspace

```text
KavaIDE/
├── Cargo.toml                      # Cargo workspace root (resolver = "2")
├── LICENSE                         # Apache-2.0 (código propio KavaIDE)
├── NOTICE                          # Atribución MPL-2.0 para crates/vendor/helix-*
├── MASTER_PLAN.md                  # Plan Maestro versionado en repo
├── README.md                       # Arquitectura, build y estado del proyecto
├── .gitignore                      # target/, node_modules/, .kava/cache/, etc.
├── crates/
│   ├── vendor/                     # Extracción limpia de Helix (MPL-2.0 preservada)
│   │   ├── helix-stdx/             # Utilidades base requeridas por helix-core
│   │   ├── helix-parsec/           # Parser combinators internos de helix-core
│   │   └── helix-core/             # Rope, Transaction, Selection, LineEnding, indent, syntax
│   │                               # (limpio: sin helix-term/tui/view, solo gramáticas Java/config)
│   ├── kava-editor/                # DocumentStore, edición no-modal, EditHistory (User/Agent),
│   │                               # evicción de buffers inactivos, modos Direct/Review
│   ├── kava-syntax/                # Wrapper tree-house/Tree-sitter: java, json, xml, yaml,
│   │                               # properties, toml, groovy/kts, markdown; outline & AST ranges
│   ├── kava-java-lsp/              # Trait JavaLspBackend + impl JdtLsBackend, decompilador jdt://,
│   │                               # detección de JDKs, gestión Maven/Gradle/Unmanaged
│   ├── kava-dap/                   # Cliente DAP (java-debug), Run/Debug Configurations, HCR, eval
│   ├── kava-mcp/                   # Servidor MCP embebido (toggle on/off, tools Hito 1 y Hito 2)
│   ├── kava-terminal/              # Multi-terminal Windows ConPTY (PowerShell/CMD) + parser stacktrace
│   ├── kava-git/                   # Operaciones Git esenciales (status, diff, stage, commit, push)
│   └── kava-memguard/              # Watchdog RAM Win32, hibernación LSP, stop Gradle Daemon
├── src-tauri/                      # (Hito 1+) Binario Tauri v2, comandos IPC y ciclo de vida ventana
└── ui/                             # (Hito 1+) Frontend ligero (TypeScript + Solid/React + Vite)
```

> [!NOTE]
> **Estrategia de limpieza `helix-core` (6.3 = A):**
> Extraer desde upstream `helix-editor/helix` únicamente `helix-core`, `helix-stdx` y `helix-parsec`. Desacoplar/eliminar dependencia pesada de `helix-loader` (que descarga/compila ~150 gramáticas C de lenguajes irrelevantes) sustituyéndola por un cargador mínimo de gramáticas Java + configs en `kava-syntax` (o stub mínimo dentro de `crates/vendor/`) para compilación rápida en Windows MSVC y binario ligero.

---

## 6. Roadmap por Hitos

### Hito 0: Setup Inicial y Fundamentos *(ejecutar tras aprobación de este plan)*
- Instalar prerrequisitos faltantes (`rustup`/Cargo; opcional `gh` CLI).
- Inicializar repo Git local + crear/conectar repo público `perengano99/KavaIDE` en GitHub.
- Extraer y limpiar `helix-core` (+ `helix-stdx`, `helix-parsec`) bajo `crates/vendor/`, preservando cabeceras MPL-2.0 y archivo `NOTICE`.
- Crear Cargo workspace compilable con crates base (`kava-editor`, `kava-syntax`, `kava-java-lsp`, `kava-dap`, `kava-mcp`, `kava-terminal`, `kava-git`, `kava-memguard` como skeletons limpios).
- Copiar `MASTER_PLAN.md`, `LICENSE` (Apache-2.0), `NOTICE`, `README.md`, `.gitignore`.
- Validar `cargo check --workspace` y `cargo test -p helix-core` + commit/push inicial.

### Hito 1: Shell Tauri + Editor Base + Multi-Terminal + MCP Core
- Inicializar `src-tauri/` (Tauri v2) + `ui/` (layout árbol de proyecto + editor virtualizado + panel inferior).
- Implementar edición estándar no-modal sobre `kava-editor` (`helix-core::Rope` + `Transaction` + `EditHistory` con diffs User/Agent).
- Integrar `kava-syntax` con resaltado Tree-sitter (`java`, `json`, `xml`, `yaml`, `properties`, `toml`, `gradle`, `md`) + formatter JSON nativo.
- Implementar `kava-terminal` multi-tab (PowerShell 5.1 / CMD vía `portable-pty`/ConPTY) con detección regex de stacktraces Java (`at pkg.Class.method(File.java:42)`) y salto directo a archivo/línea.
- Levantar `kava-mcp` (botón On/Off por defecto ON) con **herramientas MCP Hito 1**:
  - `read_structure` (outline de clases/métodos/campos y lectura por rango AST Tree-sitter).
  - `edit_ast_range` / `apply_edit` (edición quirúrgica atómica en `Rope`, modo directo por defecto + registro en historial de diff).
  - `get_diagnostics` y `goto_definition` (puente a `kava-java-lsp`).

### Hito 2: Motor Semántico Java (`JDT.LS`) + Build + Watchdog RAM + MCP Semántico
- Implementar `JavaLspBackend` + `JdtLsBackend`: arranque bajo demanda (modo lectura sin LSP hasta activar/abrir proyecto Java), detección automática de JDKs locales, soporte proyectos planos (default), Maven y Gradle (tareas rápidas en panel lateral).
- Funcionalidades Java: autocompletado, navegación semántica (*definition/implementation/references/type hierarchy*), diagnósticos en tiempo real, Quick Fixes, refactorizaciones automáticas, generación de código, formateo, documentación rápida inteligente (hover/Javadoc), decompilador `.class` (`jdt://`) y explorador de dependencias `.jar`.
- Implementar `kava-memguard`: perfiles `-Xmx`, ZGC uncommit, hibernación LSP por inactividad, watchdog RSS Win32 con reinicio automático, apagado automático de Gradle Daemon, exclusión `target/`/`build/`, evicción de ASTs/buffers inactivos y límite de historial terminal.
- Ampliar `kava-mcp` con **herramientas MCP Hito 2**:
  - Consultas semánticas completas (`find_references`, `type_hierarchy`, `hover_type`, `workspace_symbols`).
  - Ejecución estructurada de build/tests (`run_maven_task`, `run_gradle_task`, `run_tests` devolviendo solo errores/fallos parseados).

### Hito 3: Runner + Depuración Avanzada (DAP) + Git GUI Esencial
- Implementar sistema de **Run/Debug Configurations** (Main class, JUnit, Maven/Gradle task, VM options, env vars, args, selector de JDK) estilo IntelliJ.
- Integrar `kava-dap` conectado a `java-debug`: breakpoints simples y condicionales, step over/into/out, call stack, inspección de variables/watches, evaluación de expresiones al vuelo, *Hot Code Replace* (HCR) y attach a JVM remota.
- Implementar `kava-git` + panel Git mínimo: archivos modificados, diff inline/panel, stage/unstage, commit y push.

### Hito 4: Pulido UX, Atajos, Perfilado y Empaquetado `.exe`
- Sistema completo de keybindings personalizables y Command Palette.
- Refinamiento visual del layout clásico modernizado, temas y accesibilidad.
- Benchmarks de RAM en proyectos reales (<100, ~1,000 y >5,000 archivos Java) y ajuste fino de umbrales `kava-memguard`.
- Compilación y empaquetado final `--release` Windows standalone (`.exe` con `ui/dist` embebido + bundle NSIS/MSI si aplica, validando ejecución independiente fuera de `cargo` y Node.js).

---

## 7. Mitigación de Riesgos Técnicos

| Riesgo | Impacto | Mitigación Concreta |
|---|---|---|
| **Acoplamiento interno de `helix-core`** a `helix-loader` / compilación masiva de 150 gramáticas C | Build lento (>10 min) o fallos en Windows MSVC | Desacoplar `helix-loader` al extraer `helix-core`; compilar solo gramáticas objetivo (8–10) o vía crates `tree-sitter-*` predefinidos. |
| **Desincronización de offsets** entre UI, LSP y agente MCP | Corrupción de código o diagnósticos desplazados | Todo cambio muta `Rope` únicamente en `kava-editor` con `doc_version` monotónico; protocolo MCP exige `expected_version` (o re-resolución por nodo AST) y notifica `textDocument/didChange` incremental a JDT.LS + delta a UI. |
| **Picos de RAM en WebView2 + JDT.LS** superando 1.6 GB | Derrota propósito central del IDE | WebView2 sin estado duplicado (solo viewport); JDT.LS con ZGC uncommit + `-Xmx` por perfil + watchdog Win32 + modo lectura por defecto; `gradle --stop` automático. |
| **Conflictos de licencia Apache-2.0 vs MPL-2.0** | Riesgo legal en repo público | Aislamiento estricto: archivos derivados de Helix viven exclusivamente en `crates/vendor/helix-*` manteniendo cabecera `MPL-2.0`; todo crate `kava-*` nuevo bajo `Apache-2.0` + archivo `NOTICE` en raíz. |
| **Fallo/bloqueo de rutas Windows y ConPTY** | Links de stacktrace rotos o terminal congelada | Normalizar URIs `file:///C:/...` entre Windows y JDT.LS; usar `portable-pty` con ConPTY nativo y buffer circular acotado en hilo dedicado. |

---

## 8. Plan de Ejecución Inmediata (Setup Inicial — Hito 0)

Una vez apruebes este plan:
1. **Tooling:** Instalar `Rustlang.Rustup` vía `winget` (y `GitHub.cli` si autorizas creación automática del repo).
2. **Extracción limpia `helix-core`:** Clonar `helix-editor/helix` (`--depth 1`) en carpeta temporal fuera del repo, extraer `helix-core`, `helix-stdx`, `helix-parsec` a `crates/vendor/`, eliminar residuos TUI/term/gramáticas ajenas, borrar clon temporal.
3. **Workspace KavaIDE:** Generar `Cargo.toml` root, skeletons de los 8 crates `kava-*`, `LICENSE`, `NOTICE`, `README.md`, `.gitignore` y copiar `MASTER_PLAN.md` a raíz.
4. **Verificación automática:**
   - `cargo check --workspace`
   - `cargo test -p helix-core` (pruebas unitarias propias de `helix-core` para validar que la extracción limpia no rompió `Rope`/transacciones).
   - `cargo test --workspace`
5. **Git + GitHub:** `git init`, commit inicial limpio, creación/conexión de repo público `perengano99/KavaIDE` y `git push -u origin main`.
