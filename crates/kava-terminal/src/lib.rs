pub mod stacktrace;

use std::collections::{HashMap, VecDeque};
use std::io::{Read, Write};
use std::path::Path;
use std::sync::Arc;

use anyhow::Context;
use parking_lot::Mutex;
use portable_pty::{native_pty_system, CommandBuilder, MasterPty, PtySize};
use serde::{Deserialize, Serialize};

pub use stacktrace::{parse_stacktrace_links, resolve_stacktrace_path, StacktraceLink};

pub type TerminalTabId = u64;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WindowsShell {
    PowerShell5,
    Cmd,
}

impl WindowsShell {
    pub fn command_name(self) -> &'static str {
        match self {
            Self::PowerShell5 => "powershell.exe",
            Self::Cmd => "cmd.exe",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::PowerShell5 => "PowerShell",
            Self::Cmd => "CMD",
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct TerminalLimits {
    /// Maximum scrollback lines retained per tab to cap WebView2/Rust memory.
    pub max_scrollback_lines: usize,
}

impl Default for TerminalLimits {
    fn default() -> Self {
        Self {
            max_scrollback_lines: 5_000,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TerminalTabInfo {
    pub id: TerminalTabId,
    pub shell: WindowsShell,
    pub title: String,
}

struct TerminalTab {
    info: TerminalTabInfo,
    master: Box<dyn MasterPty + Send>,
    writer: Box<dyn Write + Send>,
    child: Box<dyn portable_pty::Child + Send + Sync>,
    scrollback: Arc<Mutex<VecDeque<String>>>,
}

/// Manages multiple ConPTY Windows terminal tabs with bounded scrollback buffers.
pub struct TerminalManager {
    next_id: TerminalTabId,
    limits: TerminalLimits,
    tabs: HashMap<TerminalTabId, TerminalTab>,
}

impl Default for TerminalManager {
    fn default() -> Self {
        Self::new(TerminalLimits::default())
    }
}

impl TerminalManager {
    pub fn new(limits: TerminalLimits) -> Self {
        Self {
            next_id: 0,
            limits,
            tabs: HashMap::new(),
        }
    }

    pub fn spawn_tab(
        &mut self,
        shell: WindowsShell,
        cwd: &Path,
        cols: u16,
        rows: u16,
        on_output: Arc<dyn Fn(TerminalTabId, String) + Send + Sync>,
    ) -> anyhow::Result<TerminalTabInfo> {
        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(PtySize {
                rows: rows.max(4),
                cols: cols.max(20),
                pixel_width: 0,
                pixel_height: 0,
            })
            .context("failed to open Windows ConPTY")?;

        let mut cmd = CommandBuilder::new(shell.command_name());
        if matches!(shell, WindowsShell::PowerShell5) {
            cmd.arg("-NoLogo");
        }
        if cwd.exists() {
            cmd.cwd(cwd);
        }

        let child = pair
            .slave
            .spawn_command(cmd)
            .context("failed to spawn shell process")?;
        drop(pair.slave);

        let mut reader = pair
            .master
            .try_clone_reader()
            .context("failed to clone PTY reader")?;
        let writer = pair
            .master
            .take_writer()
            .context("failed to take PTY writer")?;

        self.next_id += 1;
        let tab_id = self.next_id;
        let info = TerminalTabInfo {
            id: tab_id,
            shell,
            title: format!("{} #{}", shell.label(), tab_id),
        };

        let scrollback = Arc::new(Mutex::new(VecDeque::with_capacity(256)));
        let scrollback_ref = Arc::clone(&scrollback);
        let max_lines = self.limits.max_scrollback_lines.max(1);

        std::thread::Builder::new()
            .name(format!("kava-pty-reader-{tab_id}"))
            .spawn(move || {
                let mut buf = [0u8; 4096];
                let mut pending = String::new();
                loop {
                    match reader.read(&mut buf) {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            let chunk = String::from_utf8_lossy(&buf[..n]).into_owned();
                            {
                                let mut sb = scrollback_ref.lock();
                                pending.push_str(&chunk);
                                while let Some(pos) = pending.find('\n') {
                                    let line = pending[..=pos].to_string();
                                    pending.drain(..=pos);
                                    if sb.len() >= max_lines {
                                        sb.pop_front();
                                    }
                                    sb.push_back(line);
                                }
                            }
                            on_output(tab_id, chunk);
                        }
                    }
                }
            })
            .context("failed to spawn PTY reader thread")?;

        self.tabs.insert(
            tab_id,
            TerminalTab {
                info: info.clone(),
                master: pair.master,
                writer,
                child,
                scrollback,
            },
        );

        Ok(info)
    }

    pub fn write_input(&mut self, tab_id: TerminalTabId, data: &str) -> anyhow::Result<()> {
        let tab = self
            .tabs
            .get_mut(&tab_id)
            .with_context(|| format!("terminal tab {tab_id} not found"))?;
        tab.writer.write_all(data.as_bytes())?;
        tab.writer.flush()?;
        Ok(())
    }

    pub fn resize(&mut self, tab_id: TerminalTabId, cols: u16, rows: u16) -> anyhow::Result<()> {
        let tab = self
            .tabs
            .get_mut(&tab_id)
            .with_context(|| format!("terminal tab {tab_id} not found"))?;
        tab.master.resize(PtySize {
            rows: rows.max(4),
            cols: cols.max(20),
            pixel_width: 0,
            pixel_height: 0,
        })?;
        Ok(())
    }

    pub fn close_tab(&mut self, tab_id: TerminalTabId) -> bool {
        if let Some(mut tab) = self.tabs.remove(&tab_id) {
            let _ = tab.child.kill();
            true
        } else {
            false
        }
    }

    pub fn list_tabs(&self) -> Vec<TerminalTabInfo> {
        let mut list: Vec<_> = self.tabs.values().map(|t| t.info.clone()).collect();
        list.sort_by_key(|t| t.id);
        list
    }

    pub fn get_scrollback(&self, tab_id: TerminalTabId) -> Vec<String> {
        self.tabs
            .get(&tab_id)
            .map(|t| t.scrollback.lock().iter().cloned().collect())
            .unwrap_or_default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_standard_inner_and_module_stacktraces() {
        let output = "\
Exception in thread \"main\" java.lang.NullPointerException: boom\n\
\tat com.kava.app.Runner.execute(Runner.java:42)\n\
\tat com.kava.app.Runner$Helper.<init>(Runner.java:88)\n\
\tat java.base/java.lang.Thread.run(Thread.java:1583)\n\
plain log line without trace\n";

        let links = parse_stacktrace_links(output);
        assert_eq!(links.len(), 3);
        assert_eq!(links[0].file_name, "Runner.java");
        assert_eq!(links[0].line, 42);
        assert_eq!(links[0].package_hint.as_deref(), Some("com.kava.app"));

        assert_eq!(links[1].file_name, "Runner.java");
        assert_eq!(links[1].line, 88);
        assert_eq!(links[1].package_hint.as_deref(), Some("com.kava.app"));

        assert_eq!(links[2].file_name, "Thread.java");
        assert_eq!(links[2].line, 1583);
        assert_eq!(links[2].package_hint.as_deref(), Some("java.lang"));
    }

    #[test]
    fn ignores_non_stacktrace_and_resolves_maven_layout() {
        assert!(parse_stacktrace_links("Build succeeded in 120ms").is_empty());

        let dir = tempfile::tempdir().unwrap();
        let java_dir = dir.path().join("src").join("main").join("java").join("com").join("kava");
        std::fs::create_dir_all(&java_dir).unwrap();
        let target = java_dir.join("Main.java");
        std::fs::write(&target, "public class Main {}").unwrap();

        let link = StacktraceLink {
            file_name: "Main.java".into(),
            line: 10,
            package_hint: Some("com.kava".into()),
            raw_match: "at com.kava.Main.main(Main.java:10)".into(),
        };
        assert_eq!(resolve_stacktrace_path(dir.path(), &link), Some(target));
    }
}
