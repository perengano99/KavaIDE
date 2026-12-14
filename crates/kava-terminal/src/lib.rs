use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum WindowsShell {
    PowerShell5,
    Cmd,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StacktraceLink {
    pub file_name: String,
    pub line: u32,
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
