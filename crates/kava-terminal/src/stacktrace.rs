use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use regex::Regex;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StacktraceLink {
    pub file_name: String,
    pub line: u32,
    pub package_hint: Option<String>,
    pub raw_match: String,
}

static STACKTRACE_AT_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"at\s+(?:[\w.$]+/)?([\w.$]+)\.(?:<init>|<clinit>|[\w$]+)\(([A-Za-z0-9_$.]+\.java):(\d+)\)")
        .expect("valid stacktrace regex")
});

static JAVAC_LINE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"([A-Za-z0-9_./\\$-]+\.java):(\d+):").expect("valid javac regex")
});

/// Extracts clickable Java stacktrace and compiler file:line references from terminal text.
pub fn parse_stacktrace_links(text: &str) -> Vec<StacktraceLink> {
    let mut links = Vec::new();
    let mut covered_ranges = Vec::new();

    for cap in STACKTRACE_AT_RE.captures_iter(text) {
        let Some(full) = cap.get(0) else {
            continue;
        };
        let fqn_class = cap.get(1).map(|m| m.as_str()).unwrap_or("");
        let file_name = cap.get(2).map(|m| m.as_str()).unwrap_or("");
        let line = cap
            .get(3)
            .and_then(|m| m.as_str().parse::<u32>().ok())
            .unwrap_or(1);

        let package_hint = fqn_class
            .rsplit_once('.')
            .map(|(pkg, _)| pkg.to_string())
            .filter(|p| !p.is_empty());

        covered_ranges.push(full.start()..full.end());
        links.push(StacktraceLink {
            file_name: file_name.to_string(),
            line,
            package_hint,
            raw_match: full.as_str().to_string(),
        });
    }

    for cap in JAVAC_LINE_RE.captures_iter(text) {
        let Some(full) = cap.get(0) else {
            continue;
        };
        if covered_ranges
            .iter()
            .any(|r| full.start() >= r.start && full.end() <= r.end)
        {
            continue;
        }
        let raw_file = cap.get(1).map(|m| m.as_str()).unwrap_or("");
        let line = cap
            .get(2)
            .and_then(|m| m.as_str().parse::<u32>().ok())
            .unwrap_or(1);
        links.push(StacktraceLink {
            file_name: raw_file.replace('\\', "/"),
            line,
            package_hint: None,
            raw_match: full.as_str().trim_end_matches(':').to_string(),
        });
    }

    links
}

/// Resolves a `StacktraceLink` against conventional Java project directories in `workspace_root`.
pub fn resolve_stacktrace_path(workspace_root: &Path, link: &StacktraceLink) -> Option<PathBuf> {
    let direct_rel = workspace_root.join(&link.file_name);
    if direct_rel.is_file() {
        return Some(direct_rel);
    }

    let base_name = Path::new(&link.file_name)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(&link.file_name);

    let mut roots = vec![
        workspace_root.join("src").join("main").join("java"),
        workspace_root.join("src").join("test").join("java"),
        workspace_root.join("src"),
        workspace_root.to_path_buf(),
    ];

    if let Some(ref pkg) = link.package_hint {
        let pkg_rel: PathBuf = pkg.split('.').collect();
        for root in &roots {
            let candidate = root.join(&pkg_rel).join(base_name);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }

    for root in roots.drain(..) {
        let candidate = root.join(base_name);
        if candidate.is_file() {
            return Some(candidate);
        }
    }

    find_file_recursive(workspace_root, base_name, 0)
}

fn find_file_recursive(dir: &Path, target_name: &str, depth: usize) -> Option<PathBuf> {
    if depth > 10 {
        return None;
    }
    let entries = std::fs::read_dir(dir).ok()?;
    for entry in entries.flatten() {
        let path = entry.path();
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if path.is_dir() {
            if matches!(
                name_str.as_ref(),
                "target" | "build" | ".gradle" | ".git" | "node_modules"
            ) {
                continue;
            }
            if let Some(found) = find_file_recursive(&path, target_name, depth + 1) {
                return Some(found);
            }
        } else if name_str == target_name {
            return Some(path);
        }
    }
    None
}
