use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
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

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum WatchdogAction {
    HibernateLsp,
    RestartLsp { rss_mb: u64, limit_mb: u64 },
    StopGradleDaemon,
    EvictInactiveDocs { max_idle_ms: u64 },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MemorySnapshot {
    pub core_rss_mb: u64,
    pub lsp_rss_mb: Option<u64>,
    pub total_rss_mb: u64,
    pub lsp_limit_mb: u64,
    pub open_docs: usize,
    pub evicted_total: u64,
    pub last_action: Option<String>,
}

/// Tracks process RAM, idle timers, and emits corrective actions for KavaIDE.
#[derive(Debug)]
pub struct MemoryGuard {
    policy: MemoryPolicy,
    last_lsp_activity_ms: u64,
    last_gradle_activity_ms: Option<u64>,
    evicted_total: u64,
    last_action: Option<String>,
}

impl Default for MemoryGuard {
    fn default() -> Self {
        Self::new(MemoryPolicy::default())
    }
}

impl MemoryGuard {
    pub fn new(policy: MemoryPolicy) -> Self {
        let now = now_ms();
        Self {
            policy,
            last_lsp_activity_ms: now,
            last_gradle_activity_ms: None,
            evicted_total: 0,
            last_action: None,
        }
    }

    pub fn policy(&self) -> MemoryPolicy {
        self.policy
    }

    pub fn set_policy(&mut self, policy: MemoryPolicy) {
        self.policy = policy;
    }

    pub fn touch_lsp(&mut self) {
        self.last_lsp_activity_ms = now_ms();
    }

    pub fn touch_gradle(&mut self) {
        self.last_gradle_activity_ms = Some(now_ms());
    }

    pub fn record_eviction(&mut self, count: usize) {
        if count > 0 {
            self.evicted_total += count as u64;
            self.last_action = Some(format!("Evicted {count} inactive clean buffer(s)"));
        }
    }

    pub fn record_action_label(&mut self, label: impl Into<String>) {
        self.last_action = Some(label.into());
    }

    pub fn evaluate_tick(
        &mut self,
        lsp_running: bool,
        lsp_pid: Option<u32>,
        open_docs: usize,
    ) -> (MemorySnapshot, Vec<WatchdogAction>) {
        let core_rss_mb = read_process_rss_mb(std::process::id()).unwrap_or(0);
        let lsp_rss_mb = if lsp_running {
            lsp_pid.and_then(read_process_rss_mb)
        } else {
            None
        };
        self.evaluate_tick_with_metrics(now_ms(), core_rss_mb, lsp_running, lsp_rss_mb, open_docs)
    }

    fn evaluate_tick_with_metrics(
        &mut self,
        reference_now_ms: u64,
        core_rss_mb: u64,
        lsp_running: bool,
        lsp_rss_mb: Option<u64>,
        open_docs: usize,
    ) -> (MemorySnapshot, Vec<WatchdogAction>) {
        let mut actions = Vec::new();

        if lsp_running {
            if let Some(rss) = lsp_rss_mb {
                if self.policy.lsp_watchdog_limit_mb > 0 && rss > self.policy.lsp_watchdog_limit_mb {
                    actions.push(WatchdogAction::RestartLsp {
                        rss_mb: rss,
                        limit_mb: self.policy.lsp_watchdog_limit_mb,
                    });
                    self.last_action = Some(format!(
                        "LSP RSS {rss} MiB exceeded {} MiB; restarting",
                        self.policy.lsp_watchdog_limit_mb
                    ));
                    self.last_lsp_activity_ms = reference_now_ms;
                }
            }

            if self.policy.lsp_hibernate_after_secs > 0
                && !actions
                    .iter()
                    .any(|a| matches!(a, WatchdogAction::RestartLsp { .. }))
            {
                let idle_ms = reference_now_ms.saturating_sub(self.last_lsp_activity_ms);
                if idle_ms >= self.policy.lsp_hibernate_after_secs * 1000 {
                    actions.push(WatchdogAction::HibernateLsp);
                    self.last_action = Some("Hibernating idle Java LSP".to_string());
                }
            }
        }

        if let Some(gradle_ts) = self.last_gradle_activity_ms {
            if self.policy.gradle_daemon_idle_secs > 0 {
                let idle_ms = reference_now_ms.saturating_sub(gradle_ts);
                if idle_ms >= self.policy.gradle_daemon_idle_secs * 1000 {
                    actions.push(WatchdogAction::StopGradleDaemon);
                    self.last_gradle_activity_ms = None;
                    self.last_action = Some("Stopping idle Gradle Daemon".to_string());
                }
            }
        }

        if open_docs > 1 && self.policy.inactive_tab_evict_secs > 0 {
            actions.push(WatchdogAction::EvictInactiveDocs {
                max_idle_ms: self.policy.inactive_tab_evict_secs * 1000,
            });
        }

        let snapshot = MemorySnapshot {
            core_rss_mb,
            lsp_rss_mb,
            total_rss_mb: core_rss_mb + lsp_rss_mb.unwrap_or(0),
            lsp_limit_mb: self.policy.lsp_watchdog_limit_mb,
            open_docs,
            evicted_total: self.evicted_total,
            last_action: self.last_action.clone(),
        };
        (snapshot, actions)
    }
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Reads process working-set RSS in MiB using Win32 `K32GetProcessMemoryInfo`.
#[cfg(windows)]
pub fn read_process_rss_mb(pid: u32) -> Option<u64> {
    use std::mem::{size_of, zeroed};
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::ProcessStatus::{
        K32GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS,
    };
    use windows_sys::Win32::System::Threading::{
        OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_VM_READ,
    };

    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ, 0, pid);
        if handle.is_null() {
            return None;
        }
        let mut counters: PROCESS_MEMORY_COUNTERS = zeroed();
        counters.cb = size_of::<PROCESS_MEMORY_COUNTERS>() as u32;
        let ok = K32GetProcessMemoryInfo(handle, &mut counters, counters.cb);
        let _ = CloseHandle(handle);
        if ok == 0 {
            return None;
        }
        Some((counters.WorkingSetSize as u64) / (1024 * 1024))
    }
}

#[cfg(not(windows))]
pub fn read_process_rss_mb(_pid: u32) -> Option<u64> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_current_process_working_set() {
        let mb = read_process_rss_mb(std::process::id()).unwrap();
        assert!(mb > 0);
    }

    #[test]
    fn watchdog_triggers_restart_hibernate_gradle_stop_and_eviction() {
        let policy = MemoryPolicy {
            lazy_lsp_start: true,
            lsp_hibernate_after_secs: 60,
            lsp_watchdog_limit_mb: 1000,
            gradle_daemon_idle_secs: 30,
            inactive_tab_evict_secs: 45,
        };
        let mut guard = MemoryGuard::new(policy);
        let base = now_ms();
        guard.last_lsp_activity_ms = base;
        guard.last_gradle_activity_ms = Some(base);

        // RSS spike triggers RestartLsp instead of HibernateLsp
        let (snap1, actions1) =
            guard.evaluate_tick_with_metrics(base + 10_000, 60, true, Some(1200), 3);
        assert_eq!(snap1.total_rss_mb, 1260);
        assert!(actions1.iter().any(|a| matches!(a, WatchdogAction::RestartLsp { rss_mb: 1200, .. })));
        assert!(actions1.iter().any(|a| matches!(a, WatchdogAction::EvictInactiveDocs { max_idle_ms: 45_000 })));

        // Idle LSP + idle Gradle trigger HibernateLsp + StopGradleDaemon
        let (_snap2, actions2) =
            guard.evaluate_tick_with_metrics(base + 80_000, 50, true, Some(400), 1);
        assert!(actions2.iter().any(|a| matches!(a, WatchdogAction::HibernateLsp)));
        assert!(actions2.iter().any(|a| matches!(a, WatchdogAction::StopGradleDaemon)));
    }
}
