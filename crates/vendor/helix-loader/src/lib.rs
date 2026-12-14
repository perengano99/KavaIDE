// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.
//
// Minimal cleaned subset of Helix's `helix-loader` for KavaIDE.

pub mod config;
pub mod grammar;
pub mod workspace_trust;

use etcetera::base_strategy::{choose_base_strategy, BaseStrategy};
use helix_stdx::env::current_working_dir;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

static RUNTIME_DIRS: LazyLock<Vec<PathBuf>> = LazyLock::new(prioritize_runtime_dirs);

fn prioritize_runtime_dirs() -> Vec<PathBuf> {
    const RT_DIR: &str = "runtime";
    let mut rt_dirs = Vec::new();

    if let Ok(dir) = std::env::var("KAVA_RUNTIME") {
        rt_dirs.push(PathBuf::from(dir));
    }

    if let Ok(dir) = std::env::var("CARGO_MANIFEST_DIR") {
        let manifest = PathBuf::from(dir);
        for ancestor in manifest.ancestors() {
            let candidate = ancestor.join(RT_DIR);
            if candidate.exists() {
                rt_dirs.push(candidate);
                break;
            }
        }
    }

    rt_dirs.push(config_dir().join(RT_DIR));

    if let Some(exe_rt_dir) = std::env::current_exe()
        .ok()
        .and_then(|p| std::fs::canonicalize(p).ok())
        .and_then(|p| p.parent().map(|d| d.join(RT_DIR)))
    {
        rt_dirs.push(exe_rt_dir);
    }

    rt_dirs
}

pub fn runtime_dirs() -> &'static [PathBuf] {
    &RUNTIME_DIRS
}

fn find_runtime_file(rel_path: &Path) -> Option<PathBuf> {
    RUNTIME_DIRS.iter().find_map(|rt_dir| {
        let path = rt_dir.join(rel_path);
        path.exists().then_some(path)
    })
}

pub fn runtime_file(rel_path: impl AsRef<Path>) -> PathBuf {
    find_runtime_file(rel_path.as_ref()).unwrap_or_else(|| {
        RUNTIME_DIRS
            .last()
            .map(|dir| dir.join(rel_path))
            .unwrap_or_default()
    })
}

pub fn config_dir() -> PathBuf {
    let strategy = choose_base_strategy().expect("Unable to find config directory");
    strategy.config_dir().join("kava-ide")
}

pub fn lang_config_file() -> PathBuf {
    config_dir().join("languages.toml")
}

pub fn workspace_lang_config_file() -> PathBuf {
    find_workspace().0.join(".kava").join("languages.toml")
}

pub fn merge_toml_values(left: toml::Value, right: toml::Value, merge_depth: usize) -> toml::Value {
    use toml::Value;

    fn get_name(v: &Value) -> Option<&str> {
        v.get("name").and_then(Value::as_str)
    }

    match (left, right) {
        (Value::Array(mut left_items), Value::Array(right_items)) => {
            if merge_depth > 0 {
                left_items.reserve(right_items.len());
                for rvalue in right_items {
                    let lvalue = get_name(&rvalue)
                        .and_then(|rname| left_items.iter().position(|v| get_name(v) == Some(rname)))
                        .map(|lpos| left_items.remove(lpos));
                    let mvalue = match lvalue {
                        Some(lvalue) => merge_toml_values(lvalue, rvalue, merge_depth - 1),
                        None => rvalue,
                    };
                    left_items.push(mvalue);
                }
                Value::Array(left_items)
            } else {
                Value::Array(right_items)
            }
        }
        (Value::Table(mut left_map), Value::Table(right_map)) => {
            if merge_depth > 0 {
                for (rname, rvalue) in right_map {
                    match left_map.remove(&rname) {
                        Some(lvalue) => {
                            let merged = merge_toml_values(lvalue, rvalue, merge_depth - 1);
                            left_map.insert(rname, merged);
                        }
                        None => {
                            left_map.insert(rname, rvalue);
                        }
                    }
                }
                Value::Table(left_map)
            } else {
                Value::Table(right_map)
            }
        }
        (_, value) => value,
    }
}

/// Finds the current Java/Git workspace folder starting upward from CWD.
pub fn find_workspace() -> (PathBuf, bool) {
    find_workspace_in(current_working_dir())
}

pub fn find_workspace_in(dir: impl AsRef<Path>) -> (PathBuf, bool) {
    let dir = dir.as_ref();
    const MARKERS: &[&str] = &[
        ".git",
        ".kava",
        "pom.xml",
        "build.gradle",
        "build.gradle.kts",
        "settings.gradle",
        "settings.gradle.kts",
    ];

    for ancestor in dir.ancestors() {
        if MARKERS.iter().any(|m| ancestor.join(m).exists()) {
            return (ancestor.to_owned(), false);
        }
    }

    (dir.to_owned(), true)
}
