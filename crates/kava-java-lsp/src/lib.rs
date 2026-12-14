use std::path::PathBuf;

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum MemoryProfile {
    /// Small projects (<100 files): -Xmx512m
    Light,
    /// Typical projects (100-1,000 files): -Xmx896m
    Balanced,
    /// Large multi-module repos (>1,000 files): -Xmx1400m
    Large,
}

impl MemoryProfile {
    pub fn max_heap_mb(self) -> u32 {
        match self {
            Self::Light => 512,
            Self::Balanced => 896,
            Self::Large => 1400,
        }
    }

    /// Recommended JDK 25 Generational ZGC flags that return idle memory back to Windows.
    pub fn jvm_args(self) -> Vec<String> {
        vec![
            format!("-Xmx{}m", self.max_heap_mb()),
            "-XX:+UseZGC".to_string(),
            "-XX:ZUncommitDelay=30".to_string(),
        ]
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum BuildSystem {
    Plain,
    Maven,
    Gradle,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JdkInstallation {
    pub name: String,
    pub path: PathBuf,
    pub major_version: u16,
}

/// Pluggable Java LSP abstraction. MVP uses Eclipse JDT.LS; lightweight backends remain pluggable.
pub trait JavaLspBackend: Send + Sync {
    fn backend_id(&self) -> &'static str;
    fn is_running(&self) -> bool;
    fn hibernate(&mut self) -> anyhow::Result<()>;
}
