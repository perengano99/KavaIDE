# KavaIDE

Lightweight, Windows-native Java IDE built on Rust (`helix-core` + `tree-house`) and Tauri, designed for low RAM usage (~600 MB–1.6 GB active, ~110–450 MB idle) and native coexistence with external AI agents via an embedded MCP server.

## Architecture Overview

- **`crates/vendor/`** (`MPL-2.0`): Cleanly extracted subset of Helix (`helix-core`, `helix-stdx`, `helix-parsec`, minimal `helix-loader`) scoped strictly to Java and auxiliary config languages (`java`, `json`, `xml`, `yaml`, `properties`, `groovy`, `kotlin`, `toml`, `markdown`).
- **`crates/kava-editor`**: Non-modal buffer engine backed by `helix-core::Rope`, atomic `Transaction` concurrency, `Direct` / `Review` agent edit modes, and per-author diff history.
- **`crates/kava-syntax`**: Incremental Tree-sitter / `tree-house` structural outline, highlights, and AST-range indexing.
- **`crates/kava-java-lsp`**: Pluggable `JavaLspBackend` trait starting with Eclipse `JDT.LS` (JDK 8–25, Generational ZGC uncommit, FernFlower decompiler, Maven/Gradle/Unmanaged).
- **`crates/kava-dap`**: Advanced Java debugging (`java-debug`: conditional breakpoints, expression evaluation, Hot Code Replace, remote attach) and Run/Debug Configurations.
- **`crates/kava-mcp`**: Embedded Streamable HTTP MCP server (status-bar toggle, enabled by default) exposing token-efficient AST, Rope, LSP, and build tools to external agents ([setup & tools](docs/MCP_SETUP.md), [agent skill](.agents/skills/kava-ide/SKILL.md)).
- **`crates/kava-terminal`**: Multi-tab Windows ConPTY (PowerShell 5.1 / CMD) with clickable Java stacktrace detection.
- **`crates/kava-git`**: Essential Git integration (`status`, `diff`, `stage`, `commit`, `push`).
- **`crates/kava-memguard`**: Active memory watchdog (Win32 RSS monitor, LSP hibernation, `-Xmx` profiles, idle Gradle Daemon shutdown, inactive AST/buffer eviction).

See [`MASTER_PLAN.md`](MASTER_PLAN.md) for the complete technical design and milestone roadmap.

## Build & Verify (Milestone 0)

```powershell
cargo check --workspace
cargo test -p kava-editor
```

## Licensing

- Original KavaIDE code: **Apache-2.0** (`LICENSE`).
- Extracted Helix core crates under `crates/vendor/` and queries under `runtime/queries/`: **MPL-2.0** (`crates/vendor/LICENSE-MPL-2.0` and `NOTICE`).
