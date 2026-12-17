use std::collections::HashSet;
use std::path::{Path, PathBuf};

use crate::{JdkInstallation, ProjectConfig};

/// Scans JAVA_HOME and standard Windows JDK install roots, returning deduplicated JDKs sorted newest-first.
pub fn discover_jdks() -> Vec<JdkInstallation> {
    let mut candidates = Vec::new();
    if let Ok(java_home) = std::env::var("JAVA_HOME") {
        if !java_home.trim().is_empty() {
            candidates.push(PathBuf::from(java_home));
        }
    }

    #[cfg(windows)]
    {
        let roots = [
            r"C:\Program Files\Eclipse Adoptium",
            r"C:\Program Files\Java",
            r"C:\Program Files\Zulu",
            r"C:\Program Files\Microsoft",
            r"C:\Program Files\BellSoft",
        ];
        for root in roots {
            let root_path = Path::new(root);
            if let Ok(entries) = std::fs::read_dir(root_path) {
                for entry in entries.flatten() {
                    let p = entry.path();
                    if p.is_dir() {
                        candidates.push(p);
                    }
                }
            }
        }
    }

    let mut seen = HashSet::new();
    let mut found = Vec::new();
    for dir in candidates {
        let java_exe = dir.join("bin").join(java_executable_name());
        if !java_exe.is_file() {
            continue;
        }
        let canonical = std::fs::canonicalize(&dir).unwrap_or(dir.clone());
        if !seen.insert(canonical.clone()) {
            continue;
        }
        let clean_path = strip_windows_unc_prefix(&canonical);
        let major_version = detect_jdk_major(&clean_path);
        let name = clean_path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| format!("JDK {major_version}"));
        found.push(JdkInstallation {
            name,
            path: clean_path,
            major_version,
        });
    }

    found.sort_by(|a, b| {
        b.major_version
            .cmp(&a.major_version)
            .then_with(|| a.name.cmp(&b.name))
    });
    found
}

pub fn java_executable_name() -> &'static str {
    #[cfg(windows)]
    {
        "java.exe"
    }
    #[cfg(not(windows))]
    {
        "java"
    }
}

fn strip_windows_unc_prefix(path: &Path) -> PathBuf {
    let s = path.to_string_lossy();
    if let Some(stripped) = s.strip_prefix(r"\\?\") {
        PathBuf::from(stripped)
    } else {
        path.to_path_buf()
    }
}

/// Parses `JAVA_VERSION="..."` from `<jdk>/release`, falling back to folder name digits.
pub fn detect_jdk_major(jdk_root: &Path) -> u16 {
    let release_path = jdk_root.join("release");
    if let Ok(content) = std::fs::read_to_string(release_path) {
        if let Some(v) = parse_release_major(&content) {
            return v;
        }
    }
    let dir_name = jdk_root
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    parse_version_token(&dir_name).unwrap_or(0)
}

pub fn parse_release_major(release_content: &str) -> Option<u16> {
    for line in release_content.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("JAVA_VERSION=") {
            let unquoted = rest.trim_matches('"').trim_matches('\'');
            return parse_version_token(unquoted);
        }
    }
    None
}

fn parse_version_token(raw: &str) -> Option<u16> {
    let digits: String = raw
        .chars()
        .skip_while(|c| !c.is_ascii_digit())
        .take_while(|c| c.is_ascii_digit() || *c == '.')
        .collect();
    let mut parts = digits.split('.');
    let first: u16 = parts.next()?.parse().ok()?;
    if first == 1 {
        parts.next().and_then(|s| s.parse().ok()).or(Some(1))
    } else {
        Some(first)
    }
}

fn standalone_runtime_candidates(subpath: &str) -> Vec<PathBuf> {
    let mut out = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        let mut dir = exe.parent();
        for _ in 0..4 {
            let Some(d) = dir else { break };
            out.push(d.join("runtime").join(subpath));
            dir = d.parent();
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        out.push(cwd.join("runtime").join(subpath));
        if let Some(parent) = cwd.parent() {
            out.push(parent.join("runtime").join(subpath));
        }
    }
    out
}

/// Locates an Eclipse JDT.LS installation containing `plugins/org.eclipse.equinox.launcher_*.jar`.
pub fn discover_jdtls(override_path: Option<&Path>) -> Option<PathBuf> {
    let mut roots = Vec::new();
    if let Some(p) = override_path {
        roots.push(p.to_path_buf());
    }
    roots.extend(standalone_runtime_candidates("jdtls"));
    if let Ok(env_path) = std::env::var("JDTLS_HOME") {
        if !env_path.trim().is_empty() {
            roots.push(PathBuf::from(env_path));
        }
    }
    if let Ok(local_app) = std::env::var("LOCALAPPDATA") {
        roots.push(PathBuf::from(local_app).join("KavaIDE").join("jdtls"));
    }
    if let Ok(profile) = std::env::var("USERPROFILE") {
        roots.push(PathBuf::from(profile).join(".kava").join("jdtls"));
    }

    roots.into_iter().find(|r| find_equinox_launcher(r).is_some())
}

pub fn find_equinox_launcher(jdtls_home: &Path) -> Option<PathBuf> {
    let plugins = jdtls_home.join("plugins");
    let entries = std::fs::read_dir(plugins).ok()?;
    for entry in entries.flatten() {
        let p = entry.path();
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with("org.eclipse.equinox.launcher_") && name.ends_with(".jar") {
            return Some(p);
        }
    }
    None
}

pub fn jdtls_install_hint() -> String {
    "Eclipse JDT.LS not found. Extract JDT.LS >= 1.51.0 into `runtime/jdtls` (next to executable/repo) or set `JDTLS_HOME` / `.kava/project.json`."
        .to_string()
}

/// Locates `com.microsoft.java.debug.plugin-*.jar` in override, standalone runtime, env, app bundles, or `<jdtls_home>/bundles`.
pub fn discover_java_debug_jar(override_path: Option<&Path>, jdtls_home: Option<&Path>) -> Option<PathBuf> {
    if let Some(p) = override_path {
        if p.is_file() {
            return Some(p.to_path_buf());
        }
        if let Some(found) = find_java_debug_in_dir(p) {
            return Some(found);
        }
    }
    if let Ok(env_path) = std::env::var("JAVA_DEBUG_JAR") {
        let p = PathBuf::from(env_path.trim());
        if p.is_file() {
            return Some(p);
        }
        if let Some(found) = find_java_debug_in_dir(&p) {
            return Some(found);
        }
    }

    let mut dirs = Vec::new();
    if let Some(jdtls) = jdtls_home {
        dirs.push(jdtls.join("bundles"));
    }
    dirs.extend(standalone_runtime_candidates("jdtls/bundles"));
    dirs.extend(standalone_runtime_candidates("bundles"));
    if let Ok(local_app) = std::env::var("LOCALAPPDATA") {
        dirs.push(PathBuf::from(local_app).join("KavaIDE").join("bundles"));
    }
    if let Ok(profile) = std::env::var("USERPROFILE") {
        dirs.push(PathBuf::from(profile).join(".kava").join("bundles"));
    }

    dirs.into_iter().find_map(|d| find_java_debug_in_dir(&d))
}

fn find_java_debug_in_dir(dir: &Path) -> Option<PathBuf> {
    let entries = std::fs::read_dir(dir).ok()?;
    for entry in entries.flatten() {
        let p = entry.path();
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with("com.microsoft.java.debug.plugin-") && name.ends_with(".jar") && p.is_file() {
            return Some(p);
        }
    }
    None
}

pub fn java_debug_install_hint() -> String {
    "java-debug plugin missing. Place `com.microsoft.java.debug.plugin-*.jar` under `runtime/jdtls/bundles`, set `JAVA_DEBUG_JAR`, or set `java_debug_jar` in `.kava/project.json`."
        .to_string()
}

/// Auto-detects `lombok*.jar` in workspace libs, standalone runtime bundles, or local Maven repo.
pub fn discover_lombok_jar(workspace_root: Option<&Path>) -> Option<PathBuf> {
    let is_lombok = |p: &Path| -> bool {
        let name = p
            .file_name()
            .map(|n| n.to_string_lossy().to_lowercase())
            .unwrap_or_default();
        p.is_file()
            && name.starts_with("lombok")
            && name.ends_with(".jar")
            && !name.contains("sources")
            && !name.contains("javadoc")
    };

    if let Some(root) = workspace_root {
        for jar in crate::jar::list_project_jars(root) {
            if is_lombok(&jar) {
                return Some(jar);
            }
        }
    }

    for dir in standalone_runtime_candidates("bundles")
        .into_iter()
        .chain(standalone_runtime_candidates("jdtls/bundles"))
    {
        if let Ok(entries) = std::fs::read_dir(&dir) {
            for entry in entries.flatten() {
                let p = entry.path();
                if is_lombok(&p) {
                    return Some(p);
                }
            }
        }
    }

    if let Ok(profile) = std::env::var("USERPROFILE").or_else(|_| std::env::var("HOME")) {
        let m2_lombok = PathBuf::from(profile)
            .join(".m2")
            .join("repository")
            .join("org")
            .join("projectlombok")
            .join("lombok");
        if let Ok(versions) = std::fs::read_dir(&m2_lombok) {
            let mut found: Vec<PathBuf> = Vec::new();
            for ver in versions.flatten() {
                if let Ok(files) = std::fs::read_dir(ver.path()) {
                    for f in files.flatten() {
                        let p = f.path();
                        if is_lombok(&p) {
                            found.push(p);
                        }
                    }
                }
            }
            found.sort();
            if let Some(latest) = found.pop() {
                return Some(latest);
            }
        }
    }

    None
}

pub fn project_config_path(workspace_root: &Path) -> PathBuf {
    workspace_root.join(".kava").join("project.json")
}

pub fn load_project_config(workspace_root: &Path) -> ProjectConfig {
    let path = project_config_path(workspace_root);
    let Ok(raw) = std::fs::read_to_string(path) else {
        return ProjectConfig::default();
    };
    serde_json::from_str(&raw).unwrap_or_default()
}

pub fn save_project_config(workspace_root: &Path, cfg: &ProjectConfig) -> anyhow::Result<()> {
    let path = project_config_path(workspace_root);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let json = serde_json::to_string_pretty(cfg)?;
    std::fs::write(path, json)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_java_release_versions_modern_and_legacy() {
        assert_eq!(parse_release_major("JAVA_VERSION=\"25.0.1\"\n"), Some(25));
        assert_eq!(parse_release_major("JAVA_VERSION=\"1.8.0_412\"\n"), Some(8));
        assert_eq!(parse_release_major("IMPLEMENTOR=\"Eclipse Adoptium\"\n"), None);
    }
}
