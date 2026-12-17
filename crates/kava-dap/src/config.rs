use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum RunKind {
    MainClass {
        main_class: String,
        #[serde(default)]
        project_name: Option<String>,
        #[serde(default)]
        classpath: Vec<String>,
    },
    JUnit {
        target: String,
    },
    MavenTask {
        goals: Vec<String>,
    },
    GradleTask {
        tasks: Vec<String>,
    },
    RemoteAttach {
        host: String,
        port: u16,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RunConfiguration {
    pub id: String,
    pub name: String,
    pub kind: RunKind,
    #[serde(default)]
    pub jdk_path: Option<PathBuf>,
    #[serde(default)]
    pub vm_options: Vec<String>,
    #[serde(default)]
    pub program_args: Vec<String>,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    #[serde(default)]
    pub working_dir: Option<PathBuf>,
}

pub fn run_configs_path(workspace_root: &Path) -> PathBuf {
    workspace_root.join(".kava").join("run-configs.json")
}

pub fn load_run_configs(workspace_root: &Path) -> Vec<RunConfiguration> {
    let path = run_configs_path(workspace_root);
    let Ok(raw) = std::fs::read_to_string(path) else {
        return Vec::new();
    };
    serde_json::from_str(&raw).unwrap_or_default()
}

pub fn save_run_configs(workspace_root: &Path, configs: &[RunConfiguration]) -> anyhow::Result<()> {
    let path = run_configs_path(workspace_root);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let json = serde_json::to_string_pretty(configs)?;
    std::fs::write(path, json)?;
    Ok(())
}

pub fn upsert_run_config(
    workspace_root: &Path,
    mut config: RunConfiguration,
) -> anyhow::Result<Vec<RunConfiguration>> {
    if config.id.trim().is_empty() {
        let ts = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0);
        config.id = format!("cfg-{ts}");
    }
    let mut all = load_run_configs(workspace_root);
    if let Some(existing) = all.iter_mut().find(|c| c.id == config.id) {
        *existing = config;
    } else {
        all.push(config);
    }
    save_run_configs(workspace_root, &all)?;
    Ok(all)
}

pub fn delete_run_config(workspace_root: &Path, id: &str) -> anyhow::Result<Vec<RunConfiguration>> {
    let mut all = load_run_configs(workspace_root);
    all.retain(|c| c.id != id);
    save_run_configs(workspace_root, &all)?;
    Ok(all)
}
