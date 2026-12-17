use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::OnceLock;
#[cfg(windows)]
use std::os::windows::process::CommandExt;

use regex::Regex;

use crate::jar::{resolve_config_path, resolve_project_classpath};
use crate::jdk::load_project_config;
use crate::{
    BuildDiagnostic, BuildSystem, BuildTaskResult, BuildTaskSpec, GradleConfigDeps,
    GradleDependencyNode, GradleProjectModel, GradleTaskNode, ProjectConfig, TestFailure,
};

pub fn detect_build_system(root: &Path) -> BuildSystem {
    let cfg = load_project_config(root);
    detect_build_system_with_config(root, &cfg)
}

pub fn detect_build_system_with_config(root: &Path, cfg: &ProjectConfig) -> BuildSystem {
    if let Some(ov) = cfg.build_system_override {
        return ov;
    }
    if root.join("pom.xml").is_file() {
        return BuildSystem::Maven;
    }
    if root.join("build.gradle").is_file() || root.join("build.gradle.kts").is_file() {
        return BuildSystem::Gradle;
    }
    BuildSystem::Plain
}

pub fn list_quick_tasks(system: BuildSystem) -> Vec<BuildTaskSpec> {
    match system {
        BuildSystem::Maven => vec![
            BuildTaskSpec {
                id: "mvn-compile".into(),
                label: "Compile".into(),
                build_system: BuildSystem::Maven,
                task: "compile".into(),
            },
            BuildTaskSpec {
                id: "mvn-test".into(),
                label: "Test".into(),
                build_system: BuildSystem::Maven,
                task: "test".into(),
            },
            BuildTaskSpec {
                id: "mvn-package".into(),
                label: "Package".into(),
                build_system: BuildSystem::Maven,
                task: "package".into(),
            },
            BuildTaskSpec {
                id: "mvn-clean-compile".into(),
                label: "Clean Compile".into(),
                build_system: BuildSystem::Maven,
                task: "clean compile".into(),
            },
        ],
        BuildSystem::Gradle => vec![
            BuildTaskSpec {
                id: "gradle-compile".into(),
                label: "Compile Java".into(),
                build_system: BuildSystem::Gradle,
                task: "compileJava".into(),
            },
            BuildTaskSpec {
                id: "gradle-test".into(),
                label: "Test".into(),
                build_system: BuildSystem::Gradle,
                task: "test".into(),
            },
            BuildTaskSpec {
                id: "gradle-build".into(),
                label: "Build".into(),
                build_system: BuildSystem::Gradle,
                task: "build".into(),
            },
            BuildTaskSpec {
                id: "gradle-clean-build".into(),
                label: "Clean Build".into(),
                build_system: BuildSystem::Gradle,
                task: "clean build".into(),
            },
        ],
        BuildSystem::Plain => vec![BuildTaskSpec {
            id: "plain-javac".into(),
            label: "Compile (javac)".into(),
            build_system: BuildSystem::Plain,
            task: "javac".into(),
        }],
    }
}

/// Discovers project-defined Gradle tasks from `build.gradle` / `build.gradle.kts`.
pub fn discover_gradle_tasks(root: &Path) -> Vec<BuildTaskSpec> {
    let mut tasks = list_quick_tasks(BuildSystem::Gradle);
    let build_file = ["build.gradle", "build.gradle.kts"]
        .into_iter()
        .map(|f| root.join(f))
        .find(|p| p.is_file());
    let Some(path) = build_file else {
        return tasks;
    };
    let Ok(content) = std::fs::read_to_string(&path) else {
        return tasks;
    };

    let mut seen: std::collections::HashSet<String> =
        tasks.iter().map(|t| t.task.clone()).collect();
    let mut push_task = |name: String| {
        if !name.is_empty() && seen.insert(name.clone()) {
            tasks.push(BuildTaskSpec {
                id: format!("gradle-custom-{name}"),
                label: name.clone(),
                build_system: BuildSystem::Gradle,
                task: name,
            });
        }
    };

    // Detect NeoForge / Forge / Loom run configurations
    if content.contains("neoForge") || content.contains("neoforged") || content.contains("minecraft {") {
        for (marker, task_name) in [
            ("client()", "runClient"),
            ("server()", "runServer"),
            ("data()", "runData"),
            ("gameTestServer()", "runGameTestServer"),
        ] {
            if content.contains(marker) {
                push_task(task_name.to_string());
            }
        }
    }

    // Detect `tasks.register("name"...)` / `tasks.register('name'...)`
    for line in content.lines() {
        let trimmed = line.trim();
        for prefix in ["tasks.register(", "tasks.create("] {
            if let Some(idx) = trimmed.find(prefix) {
                let rest = trimmed[idx + prefix.len()..].trim_start();
                let quote = rest.chars().next();
                if quote == Some('"') || quote == Some('\'') {
                    let q = quote.unwrap();
                    if let Some(end) = rest[1..].find(q) {
                        let name = &rest[1..1 + end];
                        if name.chars().all(|c| c.is_alphanumeric() || c == '_' || c == '-') {
                            push_task(name.to_string());
                        }
                    }
                }
            }
        }
    }

    tasks
}

const KAVA_GRADLE_INIT_SCRIPT: &str = r#"import groovy.json.JsonOutput

gradle.projectsEvaluated {
    def rootProj = gradle.rootProject
    rootProj.tasks.register('kavaInspectTasks') {
        doLast {
            def subList = []
            def taskList = []
            rootProj.allprojects.each { proj ->
                subList << proj.path
                proj.tasks.names.each { tName ->
                    try {
                        def t = proj.tasks.findByName(tName)
                        if (t != null) {
                            taskList << [
                                name: t.name ?: '',
                                path: t.path ?: '',
                                group: (t.group ?: '').toString(),
                                description: (t.description ?: '').toString(),
                                project: proj.path ?: ':'
                            ]
                        }
                    } catch (Throwable ignored) {}
                }
            }
            def depsList = []
            ['compileClasspath', 'runtimeClasspath', 'testCompileClasspath'].each { confName ->
                try {
                    def conf = rootProj.configurations.findByName(confName)
                    if (conf != null && conf.canBeResolved) {
                        def items = []
                        def seenKeys = new HashSet()
                        try {
                            def view = conf.incoming.artifactView { lenient = true }.artifacts
                            view.each { art ->
                                def fPath = (art.file?.absolutePath ?: '').toString()
                                def compId = art.id?.componentIdentifier
                                def hasCoords = compId != null && compId.metaClass.hasProperty(compId, 'group') && compId.metaClass.hasProperty(compId, 'module')
                                def grp = hasCoords ? (compId.group ?: '').toString() : ''
                                def mod = hasCoords ? (compId.module ?: '').toString() : (art.file?.name ?: '').toString()
                                def ver = (hasCoords && compId.metaClass.hasProperty(compId, 'version')) ? (compId.version ?: '').toString() : ''
                                def dedupKey = fPath ?: "${grp}:${mod}:${ver}"
                                if (mod && seenKeys.add(dedupKey)) {
                                    items << [
                                        name: mod,
                                        group: grp,
                                        version: ver,
                                        path: fPath
                                    ]
                                }
                            }
                        } catch (Throwable ignored) {}
                        if (items.isEmpty()) {
                            try {
                                conf.files.each { f ->
                                    def fPath = (f?.absolutePath ?: '').toString()
                                    if (f?.name && seenKeys.add(fPath ?: f.name)) {
                                        items << [
                                            name: f.name.toString(),
                                            group: '',
                                            version: '',
                                            path: fPath
                                        ]
                                    }
                                }
                            } catch (Throwable ignored) {}
                        }
                        depsList << [name: confName, dependencies: items]
                    }
                } catch (Throwable ignored) {}
            }
            def payload = [
                rootName: rootProj.name ?: 'project',
                subprojects: subList,
                tasks: taskList,
                dependencies: depsList
            ]
            println('KAVA_GRADLE_JSON_BEGIN' + JsonOutput.toJson(payload) + 'KAVA_GRADLE_JSON_END')
        }
    }
}
"#;

#[derive(serde::Deserialize)]
struct RawGradleInspectPayload {
    #[serde(rename = "rootName", default)]
    root_name: String,
    #[serde(default)]
    subprojects: Vec<String>,
    #[serde(default)]
    tasks: Vec<RawGradleTaskNode>,
    #[serde(default)]
    dependencies: Vec<RawGradleConfigDeps>,
}

#[derive(serde::Deserialize)]
struct RawGradleConfigDeps {
    name: String,
    #[serde(default)]
    dependencies: Vec<RawGradleDependencyNode>,
}

#[derive(serde::Deserialize)]
struct RawGradleDependencyNode {
    name: String,
    #[serde(default)]
    group: String,
    #[serde(default)]
    version: String,
    #[serde(default)]
    path: String,
}

#[derive(serde::Deserialize)]
struct RawGradleTaskNode {
    name: String,
    path: String,
    #[serde(default)]
    group: String,
    #[serde(default)]
    description: String,
    #[serde(default)]
    project: String,
}

fn fnv1a_update(hash: &mut u64, bytes: &[u8]) {
    for &b in bytes {
        *hash ^= u64::from(b);
        *hash = hash.wrapping_mul(0x100000001b3);
    }
}

pub fn compute_gradle_fingerprint(root: &Path) -> String {
    let mut hash: u64 = 0xcbf29ce484222325;
    fnv1a_update(&mut hash, b"v3:");
    let watched = [
        "build.gradle",
        "build.gradle.kts",
        "settings.gradle",
        "settings.gradle.kts",
        "gradle.properties",
        "gradle/libs.versions.toml",
    ];
    for rel in watched {
        let p = root.join(rel);
        fnv1a_update(&mut hash, rel.as_bytes());
        if let Ok(meta) = std::fs::metadata(&p) {
            fnv1a_update(&mut hash, &meta.len().to_le_bytes());
            if let Ok(mtime) = meta.modified() {
                if let Ok(dur) = mtime.duration_since(std::time::UNIX_EPOCH) {
                    fnv1a_update(&mut hash, &dur.as_secs().to_le_bytes());
                    fnv1a_update(&mut hash, &dur.subsec_nanos().to_le_bytes());
                }
            }
            if let Ok(bytes) = std::fs::read(&p) {
                fnv1a_update(&mut hash, &bytes);
            }
        }
    }
    format!("{hash:016x}")
}

pub fn parse_gradle_inspect_json(
    stdout: &str,
) -> Option<(String, Vec<String>, Vec<GradleTaskNode>, Vec<GradleConfigDeps>)> {
    const BEGIN: &str = "KAVA_GRADLE_JSON_BEGIN";
    const END: &str = "KAVA_GRADLE_JSON_END";
    let start = stdout.find(BEGIN)? + BEGIN.len();
    let end = stdout[start..].find(END)? + start;
    let json_slice = stdout[start..end].trim();
    let parsed: RawGradleInspectPayload = serde_json::from_str(json_slice).ok()?;
    let root_name = if parsed.root_name.trim().is_empty() {
        "project".to_string()
    } else {
        parsed.root_name.trim().to_string()
    };
    let mut tasks: Vec<GradleTaskNode> = parsed
        .tasks
        .into_iter()
        .filter(|t| !t.name.trim().is_empty() && t.name != "kavaInspectTasks")
        .map(|t| {
            let clean_group = t.group.trim().to_string();
            GradleTaskNode {
                name: t.name,
                path: t.path,
                group: if clean_group.is_empty() {
                    "other".to_string()
                } else {
                    clean_group
                },
                description: t.description.trim().to_string(),
                project: if t.project.trim().is_empty() {
                    ":".to_string()
                } else {
                    t.project
                },
            }
        })
        .collect();
    tasks.sort_by(|a, b| {
        a.project
            .cmp(&b.project)
            .then_with(|| a.group.cmp(&b.group))
            .then_with(|| a.name.cmp(&b.name))
    });
    let dependencies = parsed
        .dependencies
        .into_iter()
        .map(|cfg| GradleConfigDeps {
            name: cfg.name,
            dependencies: cfg
                .dependencies
                .into_iter()
                .map(|d| GradleDependencyNode {
                    name: d.name,
                    group: d.group,
                    version: d.version,
                    path: d.path,
                })
                .collect(),
        })
        .collect();
    Some((root_name, parsed.subprojects, tasks, dependencies))
}

fn static_gradle_fallback(root: &Path, fp: String, warning: Option<String>) -> GradleProjectModel {
    let root_name = root
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "project".to_string());
    let tasks = discover_gradle_tasks(root)
        .into_iter()
        .map(|spec| GradleTaskNode {
            name: spec.task.clone(),
            path: format!(":{}", spec.task),
            group: "quick".to_string(),
            description: spec.label,
            project: ":".to_string(),
        })
        .collect();
    GradleProjectModel {
        root_name,
        subprojects: vec![":".to_string()],
        tasks,
        dependencies: Vec::new(),
        fingerprint: fp,
        cached_at: now_unix_secs(),
        source: "static_fallback".to_string(),
        warning,
    }
}

fn now_unix_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// Inspects Gradle project tasks via `--init-script` with fingerprint-keyed JSON caching.
pub fn inspect_gradle_project(root: &Path, force_refresh: bool) -> GradleProjectModel {
    let fp = compute_gradle_fingerprint(root);
    let kava_dir = root.join(".kava");
    let cache_path = kava_dir.join("gradle-tasks-cache.json");

    if !force_refresh {
        if let Ok(raw) = std::fs::read_to_string(&cache_path) {
            if let Ok(mut cached) = serde_json::from_str::<GradleProjectModel>(&raw) {
                if cached.fingerprint == fp && !cached.tasks.is_empty() {
                    cached.source = "cache".to_string();
                    cached.warning = None;
                    return cached;
                }
            }
        }
    }

    if let Err(err) = std::fs::create_dir_all(&kava_dir) {
        return static_gradle_fallback(root, fp, Some(format!("Failed to create .kava dir: {err}")));
    }
    let init_script_path = kava_dir.join("kava-inspect.init.gradle");
    if let Err(err) = std::fs::write(&init_script_path, KAVA_GRADLE_INIT_SCRIPT) {
        return static_gradle_fallback(root, fp, Some(format!("Failed to write init script: {err}")));
    }

    let cfg = load_project_config(root);
    let extra = [
        "--init-script".to_string(),
        init_script_path.to_string_lossy().into_owned(),
        "-q".to_string(),
        "--no-configuration-cache".to_string(),
    ];
    let (exe, args, envs) = resolve_gradle_command(root, &cfg, "kavaInspectTasks", &extra);

    let mut cmd = if cfg!(windows) {
        let lower = exe.to_ascii_lowercase();
        if lower.ends_with(".bat") || lower.ends_with(".cmd") || lower == "gradle" {
            let mut c = Command::new("cmd.exe");
            c.arg("/C").arg(&exe).args(&args);
            c
        } else {
            let mut c = Command::new(&exe);
            c.args(&args);
            c
        }
    } else {
        let mut c = Command::new(&exe);
        c.args(&args);
        c
    };
    cmd.current_dir(root);
    for (k, v) in &envs {
        cmd.env(k, v);
    }
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);

    match cmd.output() {
        Ok(out) => {
            let stdout = String::from_utf8_lossy(&out.stdout);
            if let Some((root_name, subprojects, tasks, dependencies)) =
                parse_gradle_inspect_json(&stdout)
            {
                let model = GradleProjectModel {
                    root_name,
                    subprojects,
                    tasks,
                    dependencies,
                    fingerprint: fp,
                    cached_at: now_unix_secs(),
                    source: "gradle".to_string(),
                    warning: None,
                };
                if let Ok(json) = serde_json::to_string_pretty(&model) {
                    let _ = std::fs::write(&cache_path, json);
                }
                return model;
            }
            let stderr = String::from_utf8_lossy(&out.stderr);
            let msg = stderr
                .lines()
                .find(|l| !l.trim().is_empty())
                .unwrap_or("Gradle inspection returned no task metadata")
                .trim()
                .to_string();
            static_gradle_fallback(root, fp, Some(msg))
        }
        Err(err) => static_gradle_fallback(root, fp, Some(format!("Failed to invoke `{exe}`: {err}"))),
    }
}

pub fn run_maven_task(root: &Path, task: &str, extra_args: &[String]) -> BuildTaskResult {
    let cfg = load_project_config(root);
    run_maven_task_with_config(root, &cfg, task, extra_args)
}

pub fn build_maven_args(cfg: &ProjectConfig, task: &str, extra_args: &[String]) -> Vec<String> {
    let mut args: Vec<String> = task.split_whitespace().map(ToOwned::to_owned).collect();
    args.push("-B".to_string());
    if cfg.maven.offline {
        args.push("-o".to_string());
    }
    if cfg.maven.skip_tests && !task.contains("test") {
        args.push("-DskipTests".to_string());
    }
    if let Some(ref s) = cfg.maven.user_settings_path {
        if !s.as_os_str().is_empty() {
            args.push("-s".to_string());
            args.push(s.to_string_lossy().into_owned());
        }
    }
    if let Some(ref gs) = cfg.maven.global_settings_path {
        if !gs.as_os_str().is_empty() {
            args.push("-gs".to_string());
            args.push(gs.to_string_lossy().into_owned());
        }
    }
    if let Some(ref repo) = cfg.maven.local_repository {
        if !repo.as_os_str().is_empty() {
            args.push(format!("-Dmaven.repo.local={}", repo.display()));
        }
    }
    let profiles: Vec<&str> = cfg
        .maven
        .active_profiles
        .iter()
        .map(String::as_str)
        .filter(|s| !s.trim().is_empty())
        .collect();
    if !profiles.is_empty() {
        args.push("-P".to_string());
        args.push(profiles.join(","));
    }
    args.extend(cfg.maven.extra_args.iter().filter(|a| !a.trim().is_empty()).cloned());
    args.extend(extra_args.iter().cloned());
    args
}

fn strip_win_verbatim(s: String) -> String {
    if let Some(unc) = s.strip_prefix(r"\\?\UNC\") {
        return format!(r"\\{unc}");
    }
    s.strip_prefix(r"\\?\").unwrap_or(&s).to_string()
}

fn resolve_maven_command(
    root: &Path,
    cfg: &ProjectConfig,
    task: &str,
    extra_args: &[String],
) -> (String, Vec<String>, Vec<(String, String)>) {
    let wrapper = if cfg!(windows) { "mvnw.cmd" } else { "mvnw" };
    let exe = strip_win_verbatim(if cfg.maven.use_wrapper && root.join(wrapper).is_file() {
        root.join(wrapper).to_string_lossy().into_owned()
    } else if let Some(ref custom) = cfg.maven.executable_path {
        custom.to_string_lossy().into_owned()
    } else {
        "mvn".to_string()
    });

    let args = build_maven_args(cfg, task, extra_args);
    let mut envs: Vec<(String, String)> = Vec::new();
    if let Some(ref jdk) = cfg.jdk_path {
        envs.push(("JAVA_HOME".to_string(), strip_win_verbatim(jdk.to_string_lossy().into_owned())));
    }
    if !cfg.maven.vm_options.trim().is_empty() {
        envs.push(("MAVEN_OPTS".to_string(), cfg.maven.vm_options.trim().to_string()));
    }
    (exe, args, envs)
}

pub fn run_maven_task_with_config(
    root: &Path,
    cfg: &ProjectConfig,
    task: &str,
    extra_args: &[String],
) -> BuildTaskResult {
    let (exe, args, envs) = resolve_maven_command(root, cfg, task, extra_args);
    let env_refs: Vec<(&str, String)> = envs.iter().map(|(k, v)| (k.as_str(), v.clone())).collect();
    execute_build_cmd(BuildSystem::Maven, task, root, &exe, &args, &env_refs)
}

pub fn run_gradle_task(root: &Path, task: &str, extra_args: &[String]) -> BuildTaskResult {
    let cfg = load_project_config(root);
    run_gradle_task_with_config(root, &cfg, task, extra_args)
}

pub fn build_gradle_args(cfg: &ProjectConfig, task: &str, extra_args: &[String]) -> Vec<String> {
    let mut args: Vec<String> = task.split_whitespace().map(ToOwned::to_owned).collect();
    args.push("--console=plain".to_string());
    if cfg.gradle.offline {
        args.push("--offline".to_string());
    }
    args.extend(cfg.gradle.extra_args.iter().filter(|a| !a.trim().is_empty()).cloned());
    args.extend(extra_args.iter().cloned());
    args
}

fn resolve_gradle_command(
    root: &Path,
    cfg: &ProjectConfig,
    task: &str,
    extra_args: &[String],
) -> (String, Vec<String>, Vec<(String, String)>) {
    let wrapper = if cfg!(windows) { "gradlew.bat" } else { "gradlew" };
    let exe = strip_win_verbatim(if cfg.gradle.use_wrapper && root.join(wrapper).is_file() {
        root.join(wrapper).to_string_lossy().into_owned()
    } else if let Some(ref home) = cfg.gradle.gradle_home {
        let bin = home.join("bin").join(if cfg!(windows) { "gradle.bat" } else { "gradle" });
        if bin.is_file() {
            bin.to_string_lossy().into_owned()
        } else {
            home.to_string_lossy().into_owned()
        }
    } else {
        "gradle".to_string()
    });

    let args = build_gradle_args(cfg, task, extra_args);
    let mut envs: Vec<(String, String)> = Vec::new();
    if let Some(ref jdk) = cfg.jdk_path {
        envs.push(("JAVA_HOME".to_string(), strip_win_verbatim(jdk.to_string_lossy().into_owned())));
    }
    if let Some(ref guh) = cfg.gradle.gradle_user_home {
        if !guh.as_os_str().is_empty() {
            envs.push(("GRADLE_USER_HOME".to_string(), strip_win_verbatim(guh.to_string_lossy().into_owned())));
        }
    }
    if !cfg.gradle.jvm_arguments.trim().is_empty() {
        envs.push(("GRADLE_OPTS".to_string(), cfg.gradle.jvm_arguments.trim().to_string()));
    }
    (exe, args, envs)
}

pub fn run_gradle_task_with_config(
    root: &Path,
    cfg: &ProjectConfig,
    task: &str,
    extra_args: &[String],
) -> BuildTaskResult {
    let (exe, args, envs) = resolve_gradle_command(root, cfg, task, extra_args);
    let env_refs: Vec<(&str, String)> = envs.iter().map(|(k, v)| (k.as_str(), v.clone())).collect();
    execute_build_cmd(BuildSystem::Gradle, task, root, &exe, &args, &env_refs)
}

/// Resolves executable, args (wrapped via `cmd.exe /C` on Windows for batch scripts), and env vars for PTY execution.
pub fn resolve_build_task_command(
    root: &Path,
    task: &str,
) -> Option<(BuildSystem, String, Vec<String>, Vec<(String, String)>)> {
    let cfg = load_project_config(root);
    let system = detect_build_system_with_config(root, &cfg);
    let (exe, args, envs) = match system {
        BuildSystem::Gradle => resolve_gradle_command(root, &cfg, task, &[]),
        BuildSystem::Maven => resolve_maven_command(root, &cfg, task, &[]),
        BuildSystem::Plain => return None,
    };

    if cfg!(windows) {
        let lower = exe.to_ascii_lowercase();
        if lower.ends_with(".bat") || lower.ends_with(".cmd") || lower == "gradle" || lower == "mvn" {
            let mut cmd_args = Vec::with_capacity(args.len() + 2);
            cmd_args.push("/C".to_string());
            cmd_args.push(exe);
            cmd_args.extend(args);
            return Some((system, "cmd.exe".to_string(), cmd_args, envs));
        }
    }

    Some((system, exe, args, envs))
}

pub fn run_tests(root: &Path, filter: Option<&str>) -> BuildTaskResult {
    let cfg = load_project_config(root);
    let system = detect_build_system_with_config(root, &cfg);
    match system {
        BuildSystem::Maven => {
            let mut extra = Vec::new();
            if let Some(f) = filter.filter(|s| !s.trim().is_empty()) {
                extra.push(format!("-Dtest={f}"));
            }
            run_maven_task_with_config(root, &cfg, "test", &extra)
        }
        BuildSystem::Gradle => {
            let mut extra = Vec::new();
            if let Some(f) = filter.filter(|s| !s.trim().is_empty()) {
                extra.push("--tests".to_string());
                extra.push(f.to_string());
            }
            run_gradle_task_with_config(root, &cfg, "test", &extra)
        }
        BuildSystem::Plain => BuildTaskResult {
            build_system: BuildSystem::Plain,
            task: "test".into(),
            success: false,
            exit_code: -1,
            errors: vec![BuildDiagnostic {
                path: None,
                line: None,
                column: None,
                message: "Plain Java workspace has no Maven/Gradle test runner configured.".into(),
            }],
            test_failures: Vec::new(),
            summary: "No Maven/Gradle test runner found".into(),
        },
    }
}

pub fn build_javac_args(root: &Path, cfg: &ProjectConfig, out_dir: &Path) -> Vec<String> {
    let mut args = vec!["-d".to_string(), out_dir.to_string_lossy().into_owned()];

    if !cfg.source_encoding.trim().is_empty() {
        args.push("-encoding".to_string());
        args.push(cfg.source_encoding.trim().to_string());
    }
    if let Some(rel) = cfg.compiler.release.or(cfg.language_level) {
        args.push("--release".to_string());
        args.push(rel.to_string());
    }
    if cfg.compiler.parameters {
        args.push("-parameters".to_string());
    }
    if cfg.compiler.debug_info {
        args.push("-g".to_string());
    }
    if cfg.compiler.enable_preview {
        args.push("--enable-preview".to_string());
    }
    if cfg.compiler.deprecation_warnings {
        args.push("-Xlint:deprecation".to_string());
    }
    if cfg.compiler.unchecked_warnings {
        args.push("-Xlint:unchecked".to_string());
    }
    if !cfg.compiler.annotation_processing_enabled {
        args.push("-proc:none".to_string());
    } else {
        let mut proc_jars: Vec<String> = cfg
            .compiler
            .processor_jars
            .iter()
            .filter(|s| !s.trim().is_empty())
            .map(|s| resolve_config_path(root, s).to_string_lossy().into_owned())
            .collect();
        if let Some(ref lombok) = cfg.lombok_jar {
            if lombok.is_file() {
                proc_jars.push(lombok.to_string_lossy().into_owned());
            }
        }
        if !proc_jars.is_empty() {
            let sep = if cfg!(windows) { ";" } else { ":" };
            args.push("-processorpath".to_string());
            args.push(proc_jars.join(sep));
        }
    }

    let cp_resolved = resolve_project_classpath(root, cfg, false);
    if !cp_resolved.compile_jars.is_empty() {
        let sep = if cfg!(windows) { ";" } else { ":" };
        let cp = cp_resolved
            .compile_jars
            .iter()
            .map(|p| p.to_string_lossy().into_owned())
            .collect::<Vec<_>>()
            .join(sep);
        args.push("-cp".to_string());
        args.push(cp);
    }

    args.extend(
        cfg.compiler
            .extra_javac_args
            .iter()
            .filter(|a| !a.trim().is_empty())
            .cloned(),
    );
    args
}

pub fn run_plain_javac(root: &Path) -> BuildTaskResult {
    let cfg = load_project_config(root);
    run_plain_javac_with_config(root, &cfg)
}

pub fn run_plain_javac_with_config(root: &Path, cfg: &ProjectConfig) -> BuildTaskResult {
    let java_files = collect_java_sources_with_config(root, cfg);
    if java_files.is_empty() {
        return BuildTaskResult {
            build_system: BuildSystem::Plain,
            task: "javac".into(),
            success: true,
            exit_code: 0,
            errors: Vec::new(),
            test_failures: Vec::new(),
            summary: "No .java files found".into(),
        };
    }
    let out_dir = cfg
        .build_path
        .output_path
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .map(|s| resolve_config_path(root, s))
        .unwrap_or_else(|| root.join(".kava").join("classes"));
    let _ = std::fs::create_dir_all(&out_dir);

    let mut args = build_javac_args(root, cfg, &out_dir);
    args.extend(java_files.into_iter().map(|p| p.to_string_lossy().into_owned()));

    let javac_name = if cfg!(windows) { "javac.exe" } else { "javac" };
    let javac_exe = cfg
        .jdk_path
        .as_ref()
        .map(|jdk| jdk.join("bin").join(javac_name))
        .filter(|p| p.is_file())
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|| javac_name.to_string());

    execute_build_cmd(BuildSystem::Plain, "javac", root, &javac_exe, &args, &[])
}

/// Stops any idle Gradle daemon in `root` to release JVM heap memory.
pub fn stop_gradle_daemon(root: &Path) -> anyhow::Result<bool> {
    if detect_build_system(root) != BuildSystem::Gradle {
        return Ok(false);
    }
    let exe = if root.join("gradlew.bat").is_file() {
        root.join("gradlew.bat").to_string_lossy().into_owned()
    } else {
        "gradle".to_string()
    };
    let mut cmd = Command::new(&exe);
    cmd.arg("--stop").current_dir(root);
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    let status = cmd.status()?;
    Ok(status.success())
}

fn collect_java_sources_with_config(root: &Path, cfg: &ProjectConfig) -> Vec<PathBuf> {
    let roots: Vec<PathBuf> = if cfg.build_path.source_paths.is_empty() {
        vec![root.to_path_buf()]
    } else {
        cfg.build_path
            .source_paths
            .iter()
            .filter(|s| !s.trim().is_empty())
            .map(|s| resolve_config_path(root, s))
            .collect()
    };
    let mut out = Vec::new();
    for start in roots {
        collect_java_sources_in(&start, &mut out);
    }
    out.sort();
    out.dedup();
    out
}

fn collect_java_sources_in(start: &Path, out: &mut Vec<PathBuf>) {
    let mut stack = vec![start.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let p = entry.path();
            let name = entry.file_name().to_string_lossy().into_owned();
            if p.is_dir() {
                if !matches!(name.as_str(), "target" | "build" | ".git" | ".gradle" | ".kava" | "node_modules") {
                    stack.push(p);
                }
            } else if p.extension().and_then(|e| e.to_str()) == Some("java") {
                out.push(p);
            }
        }
    }
}

fn execute_build_cmd(
    system: BuildSystem,
    task: &str,
    root: &Path,
    program: &str,
    args: &[String],
    envs: &[(&str, String)],
) -> BuildTaskResult {
    let mut cmd = Command::new(program);
    cmd.args(args).current_dir(root);
    for (k, v) in envs {
        cmd.env(k, v);
    }
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    let output = cmd.output();
    match output {
        Ok(out) => {
            let exit_code = out.status.code().unwrap_or(-1);
            let success = out.status.success();
            let combined = format!(
                "{}\n{}",
                String::from_utf8_lossy(&out.stdout),
                String::from_utf8_lossy(&out.stderr)
            );
            let errors = parse_build_diagnostics(&combined);
            let test_failures = parse_test_failures(&combined);
            let summary = if success {
                format!("{system:?} `{task}` succeeded (exit 0)")
            } else {
                format!(
                    "{system:?} `{task}` failed (exit {exit_code}): {} error(s), {} test failure(s)",
                    errors.len(),
                    test_failures.len()
                )
            };
            BuildTaskResult {
                build_system: system,
                task: task.to_string(),
                success,
                exit_code,
                errors,
                test_failures,
                summary,
            }
        }
        Err(err) => BuildTaskResult {
            build_system: system,
            task: task.to_string(),
            success: false,
            exit_code: -1,
            errors: vec![BuildDiagnostic {
                path: None,
                line: None,
                column: None,
                message: format!("Failed to invoke `{program}`: {err}"),
            }],
            test_failures: Vec::new(),
            summary: format!("Failed to execute `{program}`: {err}"),
        },
    }
}

/// Extracts structured compiler errors from Maven, Gradle, and raw javac output.
pub fn parse_build_diagnostics(output: &str) -> Vec<BuildDiagnostic> {
    static MVN_RE: OnceLock<Regex> = OnceLock::new();
    static JAVAC_RE: OnceLock<Regex> = OnceLock::new();

    let mvn_re = MVN_RE.get_or_init(|| {
        Regex::new(r"^\[ERROR\]\s+(.+?\.java):\[(\d+),(\d+)\]\s+(.+)$").expect("valid regex")
    });
    let javac_re = JAVAC_RE.get_or_init(|| {
        Regex::new(r"^(?:error:\s*)?(.+?\.java):(\d+):\s*error:\s*(.+)$").expect("valid regex")
    });

    let mut diags: Vec<BuildDiagnostic> = Vec::new();
    for line in output.lines() {
        let trimmed = line.trim();
        let clean = trimmed.strip_prefix("[ERROR]").map(str::trim).unwrap_or(trimmed);
        if let Some(last) = diags.last_mut() {
            if last.path.is_some()
                && (clean.starts_with("symbol:")
                    || clean.starts_with("location:")
                    || clean.starts_with("required:")
                    || clean.starts_with("found:")
                    || clean.starts_with("reason:"))
            {
                let collapsed = clean.split_whitespace().collect::<Vec<_>>().join(" ");
                last.message.push_str(" | ");
                last.message.push_str(&collapsed);
                continue;
            }
        }
        if let Some(cap) = mvn_re.captures(trimmed) {
            diags.push(BuildDiagnostic {
                path: Some(PathBuf::from(&cap[1])),
                line: cap[2].parse().ok(),
                column: cap[3].parse().ok(),
                message: cap[4].trim().to_string(),
            });
            continue;
        }
        if let Some(cap) = javac_re.captures(trimmed) {
            diags.push(BuildDiagnostic {
                path: Some(PathBuf::from(&cap[1])),
                line: cap[2].parse().ok(),
                column: None,
                message: cap[3].trim().to_string(),
            });
            continue;
        }
        if trimmed.starts_with("FAILURE:") || trimmed.starts_with("> Task ") && trimmed.contains("FAILED") {
            diags.push(BuildDiagnostic {
                path: None,
                line: None,
                column: None,
                message: trimmed.to_string(),
            });
        }
    }
    diags
}

/// Extracts failed test identifiers from Surefire (Maven) and Gradle test reports.
pub fn parse_test_failures(output: &str) -> Vec<TestFailure> {
    static SUREFIRE_RE: OnceLock<Regex> = OnceLock::new();
    static GRADLE_RE: OnceLock<Regex> = OnceLock::new();

    let surefire_re = SUREFIRE_RE.get_or_init(|| {
        Regex::new(r"^\[ERROR\]\s+([A-Za-z0-9_$.]+)\.([A-Za-z0-9_$]+)(?::(\d+))?\s*(.*)$")
            .expect("valid regex")
    });
    let gradle_re = GRADLE_RE.get_or_init(|| {
        Regex::new(r"^([A-Za-z0-9_$.]+)\s+>\s+([A-Za-z0-9_$()]+)\s+FAILED$").expect("valid regex")
    });

    let mut failures = Vec::new();
    for line in output.lines() {
        let trimmed = line.trim();
        if let Some(cap) = gradle_re.captures(trimmed) {
            failures.push(TestFailure {
                class_name: cap[1].to_string(),
                test_name: cap[2].to_string(),
                message: "FAILED".to_string(),
            });
            continue;
        }
        if let Some(cap) = surefire_re.captures(trimmed) {
            let class_name = cap[1].to_string();
            let test_name = cap[2].to_string();
            if class_name.ends_with(".java") {
                continue;
            }
            let msg = cap.get(4).map(|m| m.as_str().trim()).unwrap_or("");
            failures.push(TestFailure {
                class_name,
                test_name,
                message: if msg.is_empty() {
                    "Test failed".to_string()
                } else {
                    msg.to_string()
                },
            });
        }
    }
    failures
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_maven_javac_and_test_failures() {
        let log = "\
[ERROR] C:\\repo\\src\\Main.java:[14,9] cannot find symbol\n\
[ERROR]   symbol:   method explode()\n\
[ERROR]   location: class Spell\n\
C:\\repo\\src\\Util.java:22: error: ';' expected\n\
[ERROR] com.kava.AppTest.shouldCompute expected: <2> but was: <3>\n\
com.kava.ServiceTest > testSave() FAILED\n";

        let diags = parse_build_diagnostics(log);
        assert_eq!(diags.len(), 2);
        assert_eq!(diags[0].line, Some(14));
        assert_eq!(diags[0].column, Some(9));
        assert!(diags[0].message.contains("symbol: method explode()"));
        assert!(diags[0].message.contains("location: class Spell"));
        assert_eq!(diags[1].line, Some(22));

        let fails = parse_test_failures(log);
        assert_eq!(fails.len(), 2);
        assert_eq!(fails[0].class_name, "com.kava.AppTest");
        assert_eq!(fails[0].test_name, "shouldCompute");
        assert_eq!(fails[1].class_name, "com.kava.ServiceTest");
        assert_eq!(fails[1].test_name, "testSave()");
    }

    #[test]
    fn builds_javac_maven_and_gradle_args_from_config() {
        let dir = std::env::temp_dir().join(format!("kava_build_args_{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let mut cfg = ProjectConfig::default();
        cfg.language_level = Some(21);
        cfg.compiler.enable_preview = true;
        cfg.compiler.deprecation_warnings = true;
        cfg.compiler.annotation_processing_enabled = false;
        cfg.maven.offline = true;
        cfg.maven.skip_tests = true;
        cfg.maven.active_profiles = vec!["dev".into(), "local".into()];
        cfg.gradle.offline = true;

        let jargs = build_javac_args(&dir, &cfg, &dir.join("out"));
        assert!(jargs.windows(2).any(|w| w == ["--release", "21"]));
        assert!(jargs.contains(&"--enable-preview".to_string()));
        assert!(jargs.contains(&"-Xlint:deprecation".to_string()));
        assert!(jargs.contains(&"-proc:none".to_string()));

        let margs = build_maven_args(&cfg, "package", &[]);
        assert!(margs.contains(&"-o".to_string()));
        assert!(margs.contains(&"-DskipTests".to_string()));
        assert!(margs.windows(2).any(|w| w == ["-P", "dev,local"]));

        let gargs = build_gradle_args(&cfg, "build", &[]);
        assert!(gargs.contains(&"--offline".to_string()));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn parses_gradle_inspect_json_and_normalizes_groups() {
        let noisy = "\
Starting a Gradle Daemon...\n\
KAVA_GRADLE_JSON_BEGIN{\"rootName\":\"Villagium\",\"subprojects\":[\":\",\":core\"],\"tasks\":[{\"name\":\"clean\",\"path\":\":clean\",\"group\":\"build\",\"description\":\"Deletes the build directory.\",\"project\":\":\"},{\"name\":\"customUnbound\",\"path\":\":core:customUnbound\",\"group\":\"\",\"description\":\"\",\"project\":\":core\"},{\"name\":\"kavaInspectTasks\",\"path\":\":kavaInspectTasks\",\"group\":\"\",\"description\":\"\",\"project\":\":\"}],\"dependencies\":[{\"name\":\"compileClasspath\",\"dependencies\":[{\"name\":\"guava\",\"group\":\"com.google.guava\",\"version\":\"33.0.0\",\"path\":\"C:/cache/guava.jar\"}]}]}KAVA_GRADLE_JSON_END\n\
BUILD SUCCESSFUL in 1s\n";

        let (root_name, subs, tasks, deps) = parse_gradle_inspect_json(noisy).expect("valid payload");
        assert_eq!(root_name, "Villagium");
        assert_eq!(subs, vec![":", ":core"]);
        assert_eq!(tasks.len(), 2);
        assert_eq!(tasks[0].name, "clean");
        assert_eq!(tasks[0].group, "build");
        assert_eq!(tasks[1].name, "customUnbound");
        assert_eq!(tasks[1].group, "other");
        assert_eq!(tasks[1].project, ":core");
        assert_eq!(deps.len(), 1);
        assert_eq!(deps[0].name, "compileClasspath");
        assert_eq!(deps[0].dependencies[0].group, "com.google.guava");
    }

    #[test]
    fn rejects_invalid_or_missing_gradle_inspect_json() {
        assert!(parse_gradle_inspect_json("no markers here").is_none());
        assert!(parse_gradle_inspect_json("KAVA_GRADLE_JSON_BEGIN{bad json}KAVA_GRADLE_JSON_END").is_none());
    }
}
