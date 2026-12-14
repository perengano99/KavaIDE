use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct MemoryPolicy {
    /// Start in read-only mode without launching the Java LSP until activated.
    pub lazy_lsp_start: bool,
    /// Hibernate LSP after this many idle seconds.
    pub lsp_hibernate_after_secs: u64,
    /// Restart LSP cleanly if its working set RSS exceeds this limit (in MiB).
    pub lsp_watchdog_limit_mb: u64,
    /// Run `gradle --stop` after this many idle seconds.
    pub gradle_daemon_idle_secs: u64,
    /// Evict ASTs and clean Rope buffers for unfocused tabs after this many seconds.
    pub inactive_tab_evict_secs: u64,
}

impl Default for MemoryPolicy {
    fn default() -> Self {
        Self {
            lazy_lsp_start: true,
            lsp_hibernate_after_secs: 900,
            lsp_watchdog_limit_mb: 1_536,
            gradle_daemon_idle_secs: 600,
            inactive_tab_evict_secs: 600,
        }
    }
}
