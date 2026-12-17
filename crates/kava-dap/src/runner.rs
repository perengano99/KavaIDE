use std::collections::BTreeMap;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use anyhow::{anyhow, Context};
use serde::Serialize;

use crate::config::{RunConfiguration, RunKind};

#[derive(Debug, Clone, Serialize)]
pub struct RunOutputEvent {
    pub chunk: String,
    pub is_stderr: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct RunExitEvent {
    pub exit_code: i32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommandSpec {
    pub program: String,
    pub args: Vec<String>,
    pub cwd: PathBuf,
    pub env: BTreeMap<String, String>,
}

pub struct ProcessRunner {
    child: Option<Child>,
    running: Arc<AtomicBool>,
}

impl Default for ProcessRunner {
    fn default() -> Self {
        Self::new()
    }
}

impl ProcessRunner {
    pub fn new() -> Self {
        Self {
            child: None,
            running: Arc::new(AtomicBool::new(false)),
        }
    }

    pub fn is_running(&self) -> bool {
        self.running.load(Ordering::SeqCst)
    }

    pub fn start<F, G>(
        &mut self,
        workspace_root: &Path,
        config: &RunConfiguration,
        default_jdk: Option<&Path>,
        on_output: F,
        on_exit: G,
    ) -> anyhow::Result<u32>
    where
        F: Fn(RunOutputEvent) + Send + Sync + 'static,
        G: Fn(RunExitEvent) + Send + 'static,
    {
        if self.is_running() {
            let _ = self.stop();
        }

        let spec = build_command_spec(workspace_root, config, default_jdk)?;
        eprintln!("[kava-run] {} {:?} (cwd={})", spec.program, spec.args, spec.cwd.display());
        let mut cmd = Command::new(&spec.program);
        cmd.args(&spec.args)
            .current_dir(&spec.cwd)
            .envs(&spec.env)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        let mut child = cmd
            .spawn()
            .with_context(|| format!("failed to start `{}`", spec.program))?;
        let pid = child.id();

        let stdout = child.stdout.take();
        let stderr = child.stderr.take();
        let cb = Arc::new(on_output);
        let running = Arc::clone(&self.running);
        running.store(true, Ordering::SeqCst);

        let out_handle = stdout.map(|s| {
            let cb_out = Arc::clone(&cb);
            std::thread::Builder::new()
                .name("kava-run-stdout".into())
                .spawn(move || {
                    let mut reader = BufReader::new(s);
                    let mut line = String::new();
                    while let Ok(n) = reader.read_line(&mut line) {
                        if n == 0 {
                            break;
                        }
                        cb_out(RunOutputEvent {
                            chunk: std::mem::take(&mut line),
                            is_stderr: false,
                        });
                    }
                })
                .ok()
        });

        let err_handle = stderr.map(|s| {
            let cb_err = Arc::clone(&cb);
            std::thread::Builder::new()
                .name("kava-run-stderr".into())
                .spawn(move || {
                    let mut reader = BufReader::new(s);
                    let mut line = String::new();
                    while let Ok(n) = reader.read_line(&mut line) {
                        if n == 0 {
                            break;
                        }
                        cb_err(RunOutputEvent {
                            chunk: std::mem::take(&mut line),
                            is_stderr: true,
                        });
                    }
                })
                .ok()
        });

        self.child = Some(child);

        // Poll child completion on a lightweight waiter thread when stdout/stderr drain.
        let running_wait = Arc::clone(&self.running);
        let child_pid = pid;
        std::thread::Builder::new()
            .name("kava-run-waiter".into())
            .spawn(move || {
                if let Some(Some(h)) = out_handle {
                    let _ = h.join();
                }
                if let Some(Some(h)) = err_handle {
                    let _ = h.join();
                }
                running_wait.store(false, Ordering::SeqCst);
                let _ = child_pid;
                on_exit(RunExitEvent { exit_code: 0 });
            })?;

        Ok(pid)
    }

    pub fn stop(&mut self) -> anyhow::Result<bool> {
        let Some(mut child) = self.child.take() else {
            self.running.store(false, Ordering::SeqCst);
            return Ok(false);
        };
        let _ = child.kill();
        let _ = child.wait();
        self.running.store(false, Ordering::SeqCst);
        Ok(true)
    }
}

impl Drop for ProcessRunner {
    fn drop(&mut self) {
        let _ = self.stop();
    }
}

pub fn build_command_spec(
    workspace_root: &Path,
    config: &RunConfiguration,
    default_jdk: Option<&Path>,
) -> anyhow::Result<CommandSpec> {
    let cwd = config
        .working_dir
        .clone()
        .unwrap_or_else(|| workspace_root.to_path_buf());
    let mut env = config.env.clone();

    let chosen_jdk = config.jdk_path.as_deref().or(default_jdk);
    if let Some(jdk) = chosen_jdk {
        env.entry("JAVA_HOME".to_string())
            .or_insert_with(|| jdk.to_string_lossy().into_owned());
    }

    match &config.kind {
        RunKind::MainClass {
            main_class,
            classpath,
            ..
        } => {
            if main_class.trim().is_empty() {
                return Err(anyhow!("MainClass cannot be empty"));
            }
            let program = resolve_java_bin(chosen_jdk);
            let mut args = config.vm_options.clone();
            let sep = if cfg!(windows) { ";" } else { ":" };
            let mut cp_entries = classpath.clone();
            if cp_entries.is_empty() {
                let fallback = workspace_root.join(".kava").join("classes");
                if fallback.is_dir() {
                    cp_entries.push(fallback.to_string_lossy().into_owned());
                } else {
                    cp_entries.push(".".to_string());
                }
            }
            args.push("-cp".to_string());
            args.push(cp_entries.join(sep));
            args.push(main_class.clone());
            args.extend(config.program_args.clone());
            Ok(CommandSpec {
                program,
                args,
                cwd,
                env,
            })
        }
        RunKind::JUnit { target } => {
            if target.trim().is_empty() {
                return Err(anyhow!("JUnit target cannot be empty"));
            }
            if workspace_root.join("pom.xml").is_file() {
                let program = maven_executable(workspace_root);
                let mut args = vec!["test".to_string(), format!("-Dtest={target}"), "-B".to_string()];
                args.extend(config.vm_options.clone());
                args.extend(config.program_args.clone());
                Ok(CommandSpec {
                    program,
                    args,
                    cwd,
                    env,
                })
            } else if workspace_root.join("build.gradle").is_file()
                || workspace_root.join("build.gradle.kts").is_file()
            {
                let program = gradle_executable(workspace_root);
                let mut args = vec![
                    "test".to_string(),
                    "--tests".to_string(),
                    target.clone(),
                    "--console=plain".to_string(),
                ];
                args.extend(config.program_args.clone());
                Ok(CommandSpec {
                    program,
                    args,
                    cwd,
                    env,
                })
            } else {
                Err(anyhow!(
                    "JUnit run configuration requires pom.xml or build.gradle in workspace"
                ))
            }
        }
        RunKind::MavenTask { goals } => {
            if goals.is_empty() {
                return Err(anyhow!("MavenTask requires at least one goal"));
            }
            let program = maven_executable(workspace_root);
            let mut args = goals.clone();
            args.push("-B".to_string());
            args.extend(config.program_args.clone());
            Ok(CommandSpec {
                program,
                args,
                cwd,
                env,
            })
        }
        RunKind::GradleTask { tasks } => {
            if tasks.is_empty() {
                return Err(anyhow!("GradleTask requires at least one task"));
            }
            let program = gradle_executable(workspace_root);
            let mut args = tasks.clone();
            args.push("--console=plain".to_string());
            args.extend(config.program_args.clone());
            Ok(CommandSpec {
                program,
                args,
                cwd,
                env,
            })
        }
        RunKind::RemoteAttach { host, port } => Err(anyhow!(
            "RemoteAttach ({host}:{port}) only supports Debug mode, not plain Run"
        )),
    }
}

fn resolve_java_bin(jdk: Option<&Path>) -> String {
    let exe = if cfg!(windows) { "java.exe" } else { "java" };
    if let Some(root) = jdk {
        let candidate = root.join("bin").join(exe);
        if candidate.is_file() {
            return candidate.to_string_lossy().into_owned();
        }
    }
    exe.to_string()
}

fn maven_executable(root: &Path) -> String {
    let wrapper = if cfg!(windows) { "mvnw.cmd" } else { "mvnw" };
    let candidate = root.join(wrapper);
    if candidate.is_file() {
        candidate.to_string_lossy().into_owned()
    } else {
        "mvn".to_string()
    }
}

fn gradle_executable(root: &Path) -> String {
    let wrapper = if cfg!(windows) { "gradlew.bat" } else { "gradlew" };
    let candidate = root.join(wrapper);
    if candidate.is_file() {
        candidate.to_string_lossy().into_owned()
    } else {
        "gradle".to_string()
    }
}
