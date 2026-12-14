use std::collections::BTreeMap;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum RunKind {
    MainClass { main_class: String },
    JUnit { target: String },
    MavenTask { goals: Vec<String> },
    GradleTask { tasks: Vec<String> },
    RemoteAttach { host: String, port: u16 },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RunConfiguration {
    pub name: String,
    pub kind: RunKind,
    pub jdk_path: Option<PathBuf>,
    pub vm_options: Vec<String>,
    pub program_args: Vec<String>,
    pub env: BTreeMap<String, String>,
}
