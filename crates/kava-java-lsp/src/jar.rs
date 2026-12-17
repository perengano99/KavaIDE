use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::Read;
use std::path::{Path, PathBuf};
#[cfg(windows)]
use std::os::windows::process::CommandExt;

use zip::ZipArchive;

use crate::{JarEntryInfo, LibraryScope, ProjectConfig, ResolvedClasspath};

/// Resolves a potentially relative config path against `root`.
pub fn resolve_config_path(root: &Path, raw: &str) -> PathBuf {
    let trimmed = raw.trim();
    let p = PathBuf::from(trimmed);
    if p.is_absolute() {
        p
    } else {
        root.join(p)
    }
}

/// Matches a normalized forward-slash path against a simple glob pattern (`**`, `*`, `?`).
pub fn glob_matches(pattern: &str, path: &str) -> bool {
    let pat = pattern.trim().replace('\\', "/");
    if pat.is_empty() {
        return false;
    }
    let text = path.replace('\\', "/");
    // Support leading "**/" matching root or any nested path
    if let Some(rest) = pat.strip_prefix("**/") {
        if wildcard_match(rest, &text) {
            return true;
        }
        let fname = text.rsplit('/').next().unwrap_or(&text);
        if !rest.contains('/') && wildcard_match(rest, fname) {
            return true;
        }
    }
    wildcard_match(&pat, &text)
}

fn wildcard_match(pat: &str, text: &str) -> bool {
    let p: Vec<char> = pat.chars().collect();
    let t: Vec<char> = text.chars().collect();
    let (mut pi, mut ti) = (0usize, 0usize);
    let mut star_pi: Option<usize> = None;
    let mut star_ti: usize = 0;

    while ti < t.len() {
        if pi < p.len() && (p[pi] == '?' || p[pi].eq_ignore_ascii_case(&t[ti])) {
            pi += 1;
            ti += 1;
        } else if pi < p.len() && p[pi] == '*' {
            while pi < p.len() && p[pi] == '*' {
                pi += 1;
            }
            star_pi = Some(pi);
            star_ti = ti;
        } else if let Some(sp) = star_pi {
            star_ti += 1;
            ti = star_ti;
            pi = sp;
        } else {
            return false;
        }
    }
    while pi < p.len() && p[pi] == '*' {
        pi += 1;
    }
    pi == p.len()
}

fn is_excluded(root: &Path, path: &Path, excludes: &[String]) -> bool {
    let rel = path
        .strip_prefix(root)
        .unwrap_or(path)
        .to_string_lossy()
        .replace('\\', "/");
    let full = path.to_string_lossy().replace('\\', "/");
    excludes
        .iter()
        .any(|pat| glob_matches(pat, &rel) || glob_matches(pat, &full))
}

fn collect_jars_in_dir(dir: &Path, out: &mut Vec<PathBuf>) {
    let mut stack = vec![dir.to_path_buf()];
    while let Some(cur) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&cur) else {
            continue;
        };
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_dir() {
                stack.push(p);
            } else if p.is_file() && p.extension().and_then(|e| e.to_str()) == Some("jar") {
                out.push(p);
            }
        }
    }
}

/// Discovers `.jar` archives in root and recursively inside `lib/`, `libs/`, `dependencies/`.
pub fn list_project_jars(root: &Path) -> Vec<PathBuf> {
    let mut jars = Vec::new();
    if let Ok(entries) = std::fs::read_dir(root) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_file() && p.extension().and_then(|e| e.to_str()) == Some("jar") {
                jars.push(p);
            }
        }
    }
    for sub in ["lib", "libs", "dependencies"] {
        collect_jars_in_dir(&root.join(sub), &mut jars);
    }
    jars.sort();
    jars.dedup();
    jars
}

/// Unified classpath resolver combining auto-scanned lib dirs and explicit `ProjectConfig.build_path` entries.
pub fn resolve_project_classpath(
    root: &Path,
    cfg: &ProjectConfig,
    include_test: bool,
) -> ResolvedClasspath {
    let mut compile_jars = Vec::new();
    let mut runtime_jars = Vec::new();
    let mut seen_compile = HashSet::new();
    let mut seen_runtime = HashSet::new();
    let mut sources_map = HashMap::new();
    let mut missing_paths = Vec::new();

    let excludes = &cfg.build_path.exclude_patterns;

    let mut push_jar = |jar: PathBuf, scope: LibraryScope, sources: Option<PathBuf>| {
        if is_excluded(root, &jar, excludes) {
            return;
        }
        if let Some(src) = sources {
            if src.is_file() {
                sources_map.insert(jar.clone(), src);
            }
        }
        let add_compile = match scope {
            LibraryScope::Compile | LibraryScope::Provided => true,
            LibraryScope::Test => include_test,
            LibraryScope::Runtime => false,
        };
        let add_runtime = match scope {
            LibraryScope::Compile | LibraryScope::Runtime => true,
            LibraryScope::Test => include_test,
            LibraryScope::Provided => false,
        };
        if add_compile && seen_compile.insert(jar.clone()) {
            compile_jars.push(jar.clone());
        }
        if add_runtime && seen_runtime.insert(jar.clone()) {
            runtime_jars.push(jar);
        }
    };

    if cfg.build_path.auto_scan_lib_dirs {
        for jar in list_project_jars(root) {
            push_jar(jar, LibraryScope::Compile, None);
        }
    }

    for lib in &cfg.build_path.libraries {
        if !lib.enabled || lib.path.trim().is_empty() {
            continue;
        }
        let resolved = resolve_config_path(root, &lib.path);
        let src_path = lib
            .sources_path
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .map(|s| resolve_config_path(root, s));

        if resolved.is_file() {
            push_jar(resolved, lib.scope, src_path);
        } else if resolved.is_dir() {
            let mut dir_jars = Vec::new();
            collect_jars_in_dir(&resolved, &mut dir_jars);
            dir_jars.sort();
            for jar in dir_jars {
                push_jar(jar, lib.scope, src_path.clone());
            }
        } else {
            missing_paths.push(lib.path.clone());
        }
    }

    ResolvedClasspath {
        compile_jars,
        runtime_jars,
        sources_map,
        missing_paths,
    }
}

/// Lists `.class` entries inside a `.jar` archive using `zip::ZipArchive`.
pub fn list_jar_entries(jar_path: &Path) -> anyhow::Result<Vec<JarEntryInfo>> {
    let file = File::open(jar_path)?;
    let mut archive = ZipArchive::new(file)?;
    let mut out = Vec::new();

    for i in 0..archive.len() {
        let entry = archive.by_index(i)?;
        let name = entry.name();
        if !name.ends_with(".class") || name == "module-info.class" || name.ends_with("/module-info.class") {
            continue;
        }
        let without_ext = name.trim_end_matches(".class");
        let (package_name, class_raw) = match without_ext.rsplit_once('/') {
            Some((pkg, cls)) => (pkg.replace('/', "."), cls),
            None => (String::new(), without_ext),
        };
        let is_inner = class_raw.contains('$');
        out.push(JarEntryInfo {
            internal_path: name.to_string(),
            package_name,
            class_name: class_raw.to_string(),
            is_inner,
        });
    }

    out.sort_by(|a, b| {
        a.package_name
            .cmp(&b.package_name)
            .then_with(|| a.class_name.cmp(&b.class_name))
    });
    Ok(out)
}

fn read_source_from_archive(archive_path: &Path, entry_name: &str) -> Option<String> {
    let file = File::open(archive_path).ok()?;
    let mut archive = ZipArchive::new(file).ok()?;
    let mut entry = archive.by_name(entry_name).ok()?;
    let mut text = String::new();
    entry.read_to_string(&mut text).ok()?;
    Some(text)
}

fn resolve_jdk_tool(jdk_path: Option<&Path>, tool: &str) -> PathBuf {
    let exe_name = if cfg!(windows) {
        format!("{tool}.exe")
    } else {
        tool.to_string()
    };
    if let Some(jdk) = jdk_path {
        let candidate = jdk.join("bin").join(&exe_name);
        if candidate.is_file() {
            return candidate;
        }
    }
    PathBuf::from(exe_name)
}

fn discover_fernflower_jar() -> Option<PathBuf> {
    let jdtls_home = crate::jdk::discover_jdtls(None)?;
    let plugins = jdtls_home.join("plugins");
    let entries = std::fs::read_dir(plugins).ok()?;
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if (name.contains("java-decompiler-engine") || name.contains("fernflower"))
            && name.ends_with(".jar")
        {
            return Some(entry.path());
        }
    }
    None
}

fn decompile_class_with_fernflower(
    jar_path: &Path,
    normalized_internal: &str,
    jdk_path: Option<&Path>,
) -> Option<String> {
    use std::sync::atomic::{AtomicU64, Ordering};
    static COUNTER: AtomicU64 = AtomicU64::new(0);

    let fernflower_jar = discover_fernflower_jar()?;
    let java_bin = resolve_jdk_tool(jdk_path, "java");

    let base_no_ext = normalized_internal.trim_end_matches(".class");
    let outer_base = base_no_ext.split('$').next().unwrap_or(base_no_ext);
    let target_class_entry = format!("{outer_base}.class");
    let inner_prefix = format!("{outer_base}$");
    let simple_name = outer_base.rsplit('/').next().unwrap_or(outer_base);

    let seq = COUNTER.fetch_add(1, Ordering::Relaxed);
    let tmp_root = std::env::temp_dir().join(format!("kava_decompile_{}_{}", std::process::id(), seq));
    let in_dir = tmp_root.join("in");
    let out_dir = tmp_root.join("out");
    std::fs::create_dir_all(&in_dir).ok()?;
    std::fs::create_dir_all(&out_dir).ok()?;

    let extracted = (|| -> Option<()> {
        let file = File::open(jar_path).ok()?;
        let mut archive = ZipArchive::new(file).ok()?;
        let mut found_main = false;
        for i in 0..archive.len() {
            let mut entry = archive.by_index(i).ok()?;
            let name = entry.name().replace('\\', "/");
            if name == target_class_entry || (name.starts_with(&inner_prefix) && name.ends_with(".class")) {
                let file_name = name.rsplit('/').next()?;
                let mut buf = Vec::new();
                entry.read_to_end(&mut buf).ok()?;
                std::fs::write(in_dir.join(file_name), &buf).ok()?;
                if name == target_class_entry {
                    found_main = true;
                }
            }
        }
        if found_main { Some(()) } else { None }
    })();

    let result = if extracted.is_some() {
        let mut cmd = std::process::Command::new(&java_bin);
        cmd.arg("-cp")
            .arg(&fernflower_jar)
            .arg("org.jetbrains.java.decompiler.main.decompiler.ConsoleDecompiler")
            .arg("-dgs=1")
            .arg("-rsy=1")
            .arg("-rbr=1")
            .arg("-lit=1")
            .arg("-asc=1")
            .arg(&in_dir)
            .arg(&out_dir);
        #[cfg(windows)]
        cmd.creation_flags(0x08000000);

        match cmd.output() {
            Ok(out) if out.status.success() => {
                let java_file = out_dir.join(format!("{simple_name}.java"));
                std::fs::read_to_string(java_file)
                    .ok()
                    .filter(|s| !s.trim().is_empty())
            }
            _ => None,
        }
    } else {
        None
    };

    let _ = std::fs::remove_dir_all(&tmp_root);
    result
}

/// Reads matching `.java` source (from attached sources, jar, or sibling `-sources.jar`) or decompiles via Fernflower / `javap`.
pub fn read_or_decompile_jar_class(
    jar_path: &Path,
    internal_path: &str,
    jdk_path: Option<&Path>,
) -> anyhow::Result<String> {
    read_or_decompile_jar_class_with_sources(jar_path, internal_path, jdk_path, None)
}

pub fn read_or_decompile_jar_class_with_sources(
    jar_path: &Path,
    internal_path: &str,
    jdk_path: Option<&Path>,
    attached_sources: Option<&Path>,
) -> anyhow::Result<String> {
    let normalized = internal_path.replace('\\', "/");
    let java_entry = normalized
        .trim_end_matches(".class")
        .split('$')
        .next()
        .map(|base| format!("{base}.java"))
        .unwrap_or_else(|| normalized.replace(".class", ".java"));

    if let Some(attached) = attached_sources {
        if attached.is_file() {
            if let Some(src) = read_source_from_archive(attached, &java_entry) {
                return Ok(src);
            }
        }
    }

    let mut sibling_candidates = Vec::new();
    if let (Some(parent), Some(stem)) = (jar_path.parent(), jar_path.file_stem().and_then(|s| s.to_str())) {
        sibling_candidates.push(parent.join(format!("{stem}-sources.jar")));
        sibling_candidates.push(parent.join(format!("{stem}-src.jar")));
    }

    if let Some(src) = read_source_from_archive(jar_path, &java_entry) {
        return Ok(src);
    }
    for sib in sibling_candidates {
        if sib.is_file() {
            if let Some(src) = read_source_from_archive(&sib, &java_entry) {
                return Ok(src);
            }
        }
    }

    if let Some(decompiled) = decompile_class_with_fernflower(jar_path, &normalized, jdk_path) {
        return Ok(decompiled);
    }

    let fqcn = normalized.trim_end_matches(".class").replace('/', ".");
    let javap = resolve_jdk_tool(jdk_path, "javap");
    let jar_arg = jar_path.to_string_lossy().into_owned();

    let run_javap = |flags: &[&str]| -> anyhow::Result<std::process::Output> {
        let mut cmd = std::process::Command::new(&javap);
        cmd.args(flags).arg("-cp").arg(&jar_arg).arg(&fqcn);
        #[cfg(windows)]
        cmd.creation_flags(0x08000000);
        Ok(cmd.output()?)
    };

    let output = match run_javap(&["-p", "-c", "-constants"]) {
        Ok(out) if out.status.success() => out,
        _ => run_javap(&["-p"])?,
    };

    if output.status.success() {
        let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
        if !stdout.trim().is_empty() {
            return Ok(stdout);
        }
    }
    let stderr = String::from_utf8_lossy(&output.stderr);
    anyhow::bail!("javap failed for {fqcn}: {}", stderr.trim())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use zip::write::SimpleFileOptions;
    use zip::ZipWriter;

    #[test]
    fn lists_class_entries_from_jar_archive() {
        let dir = std::env::temp_dir().join(format!("kava_jar_test_{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let jar_path = dir.join("demo.jar");

        {
            let f = File::create(&jar_path).unwrap();
            let mut zw = ZipWriter::new(f);
            zw.start_file("com/acme/Service.class", SimpleFileOptions::default())
                .unwrap();
            zw.write_all(&[0xCA, 0xFE, 0xBA, 0xBE]).unwrap();
            zw.start_file("com/acme/Service$Inner.class", SimpleFileOptions::default())
                .unwrap();
            zw.write_all(&[0xCA, 0xFE, 0xBA, 0xBE]).unwrap();
            zw.start_file("META-INF/MANIFEST.MF", SimpleFileOptions::default())
                .unwrap();
            zw.write_all(b"Manifest-Version: 1.0\n").unwrap();
            zw.finish().unwrap();
        }

        let entries = list_jar_entries(&jar_path).unwrap();
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].package_name, "com.acme");
        assert_eq!(entries[0].class_name, "Service");
        assert!(!entries[0].is_inner);
        assert!(entries[1].is_inner);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn resolves_classpath_scopes_excludes_and_missing() {
        let dir = std::env::temp_dir().join(format!("kava_cp_test_{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let compile_jar = dir.join("api.jar");
        let runtime_jar = dir.join("driver.jar");
        let test_jar = dir.join("junit.jar");
        let sources_jar = dir.join("api-sources.jar");
        std::fs::write(&compile_jar, b"").unwrap();
        std::fs::write(&runtime_jar, b"").unwrap();
        std::fs::write(&test_jar, b"").unwrap();
        std::fs::write(&sources_jar, b"").unwrap();

        let mut cfg = ProjectConfig::default();
        cfg.build_path.auto_scan_lib_dirs = false;
        cfg.build_path.libraries = vec![
            crate::LibraryEntry {
                path: compile_jar.to_string_lossy().into_owned(),
                scope: LibraryScope::Compile,
                sources_path: Some(sources_jar.to_string_lossy().into_owned()),
                javadoc_path: None,
                enabled: true,
            },
            crate::LibraryEntry {
                path: runtime_jar.to_string_lossy().into_owned(),
                scope: LibraryScope::Runtime,
                sources_path: None,
                javadoc_path: None,
                enabled: true,
            },
            crate::LibraryEntry {
                path: test_jar.to_string_lossy().into_owned(),
                scope: LibraryScope::Test,
                sources_path: None,
                javadoc_path: None,
                enabled: true,
            },
            crate::LibraryEntry {
                path: "missing/nope.jar".to_string(),
                scope: LibraryScope::Compile,
                sources_path: None,
                javadoc_path: None,
                enabled: true,
            },
        ];

        let main_cp = resolve_project_classpath(&dir, &cfg, false);
        assert_eq!(main_cp.compile_jars, vec![compile_jar.clone()]);
        assert_eq!(main_cp.runtime_jars, vec![compile_jar.clone(), runtime_jar.clone()]);
        assert_eq!(main_cp.sources_map.get(&compile_jar), Some(&sources_jar));
        assert_eq!(main_cp.missing_paths, vec!["missing/nope.jar".to_string()]);

        let test_cp = resolve_project_classpath(&dir, &cfg, true);
        assert!(test_cp.compile_jars.contains(&test_jar));
        assert!(test_cp.runtime_jars.contains(&test_jar));

        let _ = std::fs::remove_dir_all(&dir);
    }
}
