---
name: kava-ide
description: >
  Token-efficient Java IDE workflow for KavaIDE MCP (`kava-ide` Streamable HTTP).
  Use when editing, navigating, diagnosing, or testing a Java/Maven/Gradle project
  opened in KavaIDE via AST-level Rope tools instead of reading whole files.
---

# KavaIDE MCP Workflow (Token-Saving)

## 1. Project & Window Gate

1. Call `workspace_status` once first.
2. If `workspace_open == false` (Home screen): call `create_project` or `import_project` to open a project.
3. If `workspace_open == true`: work **strictly inside `workspace_root`**. `create_project` and `import_project` are blocked while a project is open.
4. `delete_project` requires `confirm: true` and never deletes the active open project.

## 2. Token-Saving Code Loop

1. Locate without full-file reads: `workspace_symbols(query)` or `read_structure(path)` (AST outline, supports workspace-relative paths).
2. Read targeted slice only:
   - `read_structure(path, symbol="Class.method")` -> symbol source + `doc_version` (omits redundant outline).
   - `read_structure(path, start_line, end_line)` -> 0-based inclusive slice for imports, `pom.xml`, `build.gradle`, configs.
3. Manage files inside workspace: `create_file(path, content, overwrite?)`, `delete_file(path)`.
4. Edit atomically on live `Rope`:
   - Prefer `edit_ast_range(path, symbol, replacement, expected_version, save=true)`.
   - Use `apply_edit(path, start_char, end_char, replacement, expected_version, save=true)` for imports or non-Java files.
   - Pass `save: true` before Maven/Gradle builds.
5. Verify cheaply: `get_diagnostics(path)` -> `run_tests(filter)` / `run_maven_task(task)` / `run_gradle_task(task)` (parsed errors only).
6. Run in IDE console (streams live to Run/Gradle/Maven tab): `run_console_task(task)` or `run_configuration(config_id|name)`.
7. Project & Run Configs: `get_project_config`, `update_project_config(patch)`, `list_run_configs`, `upsert_run_config(config)`.
8. Semantic navigation (0-based `line`/`character`): `goto_definition`, `find_references`, `hover_type`, `type_hierarchy` instead of grep.

## 3. Human + Agent Cowork

- `get_edit_history(path, since_version?, limit?)` shows `User` vs `Agent` line-range edits and active `Agent` UI highlights without re-reading the file.
- `undo_edit(path)` / `redo_edit(path)` revert or reapply the latest edit group (`User` or `Agent`) in sync with KavaIDE UI.
- `VersionConflict`: call `read_structure(path, symbol=...)` to refresh `doc_version` and re-apply.
- `outcome.status == "staged"`: `Review` mode active; ask user to approve/reject in UI.
- `lsp_backend == "stub-uninitialized"`: JDT.LS stopped/hibernated; ask user to click `LSP` in status bar.
