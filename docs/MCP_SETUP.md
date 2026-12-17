# KavaIDE MCP Setup (`kava-mcp`)

Embedded **Streamable HTTP** (`2025-03-26` / `2025-06-18`) MCP server on `http://127.0.0.1:41900/mcp` (health check: `GET http://127.0.0.1:41900/health`). Active from Home screen and workspace; toggle on/off in Home sidebar or status bar.

## Client Configuration

### Antigravity (`~/.gemini/config/mcp_config.json`)

```json
{
  "mcpServers": {
    "kava-ide": {
      "url": "http://127.0.0.1:41900/mcp",
      "disabled": false
    }
  }
}
```

### Claude Code

```powershell
claude mcp add --transport http kava-ide http://127.0.0.1:41900/mcp
```

### Cursor (`.cursor/mcp.json`) / Codex

```json
{
  "mcpServers": {
    "kava-ide": {
      "url": "http://127.0.0.1:41900/mcp"
    }
  }
}
```

If `127.0.0.1:41900` is busy when KavaIDE starts, it binds an ephemeral localhost port shown in the UI (`MCP: ON (127.0.0.1:<port>)`).

## Exposed Tools (27)

- **Projects (Home / Lifecycle)**: `workspace_status`, `create_project`, `import_project`, `delete_project` (`confirm: true`, closed projects only).
- **Project & Run Configs**: `get_project_config`, `update_project_config`, `list_run_configs`, `upsert_run_config`.
- **Files & AST**: `create_file`, `delete_file`, `read_structure` (outline, `symbol`, or 0-based `start_line`/`end_line`).
- **Rope Editing & Cowork**: `edit_ast_range`, `apply_edit` (`expected_version`, `save=true` default), `get_edit_history` (`User`/`Agent` history + `Agent` marks), `undo_edit`, `redo_edit`.
- **Java LSP, Build & IDE Console**: `get_diagnostics`, `goto_definition`, `find_references`, `type_hierarchy`, `hover_type`, `workspace_symbols`, `run_maven_task`, `run_gradle_task`, `run_tests`, `run_console_task` (live Gradle/Maven console), `run_configuration` (live Run console).

## Agent Skill

Pair with [`.agents/skills/kava-ide/SKILL.md`](../.agents/skills/kava-ide/SKILL.md) to enforce AST-first reads, active-project rules, and cowork attribution.
