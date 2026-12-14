use kava_editor::AgentEditMode;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpServerConfig {
    /// Enabled by default; controlled from KavaIDE's status-bar toggle.
    pub enabled: bool,
    pub edit_mode: AgentEditMode,
}

impl Default for McpServerConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            edit_mode: AgentEditMode::Direct,
        }
    }
}
