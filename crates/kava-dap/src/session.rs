use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use anyhow::anyhow;
use parking_lot::RwLock;
use serde_json::Value;

use crate::client::DapClient;
use crate::protocol::{
    BreakpointSpec, DebugEvent, DebugSessionState, DebugThread, EvaluateResult, HcrResult, Scope,
    StackFrame, Variable, VerifiedBreakpoint,
};

type EventCallback = Arc<dyn Fn(DebugEvent) + Send + Sync>;

pub struct DebugManager {
    state: Arc<RwLock<DebugSessionState>>,
    client: Option<DapClient>,
    breakpoints: HashMap<PathBuf, Vec<BreakpointSpec>>,
}

impl Default for DebugManager {
    fn default() -> Self {
        Self::new()
    }
}

impl DebugManager {
    pub fn new() -> Self {
        Self {
            state: Arc::new(RwLock::new(DebugSessionState::Idle)),
            client: None,
            breakpoints: HashMap::new(),
        }
    }

    pub fn status(&self) -> DebugSessionState {
        self.state.read().clone()
    }

    pub fn list_breakpoints(&self) -> Vec<BreakpointSpec> {
        let mut out: Vec<BreakpointSpec> = self
            .breakpoints
            .values()
            .flat_map(|v| v.iter().cloned())
            .collect();
        out.sort_by(|a, b| a.path.cmp(&b.path).then_with(|| a.line.cmp(&b.line)));
        out
    }

    pub fn set_breakpoints(
        &mut self,
        path: PathBuf,
        specs: Vec<BreakpointSpec>,
    ) -> anyhow::Result<Vec<VerifiedBreakpoint>> {
        let normalized = normalize_path(&path);
        if specs.is_empty() {
            self.breakpoints.remove(&normalized);
        } else {
            self.breakpoints.insert(normalized.clone(), specs.clone());
        }

        if let Some(client) = &self.client {
            if !client.is_closed() {
                return client.set_breakpoints(&normalized, &specs);
            }
            self.client = None;
        }
        Ok(specs
            .into_iter()
            .map(|s| VerifiedBreakpoint {
                id: None,
                verified: false,
                line: Some(s.line),
                message: None,
            })
            .collect())
    }

    pub fn connect_and_launch<F>(
        &mut self,
        port: u16,
        launch_args: Value,
        on_event: F,
    ) -> anyhow::Result<()>
    where
        F: Fn(DebugEvent) + Send + Sync + 'static,
    {
        let _ = self.stop();
        let cb: EventCallback = Arc::new(on_event);
        *self.state.write() = DebugSessionState::Launching;
        cb(DebugEvent::StateChanged {
            state: DebugSessionState::Launching,
        });

        let state_ref = Arc::clone(&self.state);
        let cb_ref = Arc::clone(&cb);
        let client = DapClient::connect(port, move |event, body| {
            handle_dap_event(&state_ref, &cb_ref, &event, &body);
        })?;

        client.initialize()?;
        client.launch(launch_args)?;
        self.sync_all_breakpoints(&client);
        client.configuration_done()?;

        self.client = Some(client);
        *self.state.write() = DebugSessionState::Running;
        cb(DebugEvent::StateChanged {
            state: DebugSessionState::Running,
        });
        Ok(())
    }

    pub fn connect_and_attach<F>(
        &mut self,
        port: u16,
        host: &str,
        remote_port: u16,
        on_event: F,
    ) -> anyhow::Result<()>
    where
        F: Fn(DebugEvent) + Send + Sync + 'static,
    {
        let _ = self.stop();
        let cb: EventCallback = Arc::new(on_event);
        *self.state.write() = DebugSessionState::Launching;
        cb(DebugEvent::StateChanged {
            state: DebugSessionState::Launching,
        });

        let state_ref = Arc::clone(&self.state);
        let cb_ref = Arc::clone(&cb);
        let client = DapClient::connect(port, move |event, body| {
            handle_dap_event(&state_ref, &cb_ref, &event, &body);
        })?;

        client.initialize()?;
        client.attach(host, remote_port)?;
        self.sync_all_breakpoints(&client);
        client.configuration_done()?;

        self.client = Some(client);
        *self.state.write() = DebugSessionState::Running;
        cb(DebugEvent::StateChanged {
            state: DebugSessionState::Running,
        });
        Ok(())
    }

    fn sync_all_breakpoints(&self, client: &DapClient) {
        for (path, specs) in &self.breakpoints {
            let _ = client.set_breakpoints(path, specs);
        }
    }

    pub fn continue_exec(&mut self, thread_id: u64) -> anyhow::Result<()> {
        let client = self.active_client()?;
        client.continue_exec(thread_id)?;
        *self.state.write() = DebugSessionState::Running;
        Ok(())
    }

    pub fn pause(&mut self, thread_id: u64) -> anyhow::Result<()> {
        self.active_client()?.pause(thread_id)
    }

    pub fn step_over(&mut self, thread_id: u64) -> anyhow::Result<()> {
        let client = self.active_client()?;
        client.next(thread_id)?;
        *self.state.write() = DebugSessionState::Running;
        Ok(())
    }

    pub fn step_in(&mut self, thread_id: u64) -> anyhow::Result<()> {
        let client = self.active_client()?;
        client.step_in(thread_id)?;
        *self.state.write() = DebugSessionState::Running;
        Ok(())
    }

    pub fn step_out(&mut self, thread_id: u64) -> anyhow::Result<()> {
        let client = self.active_client()?;
        client.step_out(thread_id)?;
        *self.state.write() = DebugSessionState::Running;
        Ok(())
    }

    pub fn threads(&self) -> anyhow::Result<Vec<DebugThread>> {
        self.active_client()?.threads()
    }

    pub fn stack_trace(&self, thread_id: u64) -> anyhow::Result<Vec<StackFrame>> {
        self.active_client()?.stack_trace(thread_id)
    }

    pub fn scopes(&self, frame_id: u64) -> anyhow::Result<Vec<Scope>> {
        self.active_client()?.scopes(frame_id)
    }

    pub fn variables(&self, variables_reference: u64) -> anyhow::Result<Vec<Variable>> {
        self.active_client()?.variables(variables_reference)
    }

    pub fn evaluate(&self, expression: &str, frame_id: Option<u64>) -> anyhow::Result<EvaluateResult> {
        self.active_client()?.evaluate(expression, frame_id)
    }

    pub fn hot_code_replace(&self) -> anyhow::Result<HcrResult> {
        self.active_client()?.redefine_classes()
    }

    pub fn stop(&mut self) -> anyhow::Result<()> {
        if let Some(client) = self.client.take() {
            let _ = client.disconnect();
        }
        *self.state.write() = DebugSessionState::Idle;
        Ok(())
    }

    fn active_client(&self) -> anyhow::Result<&DapClient> {
        self.client
            .as_ref()
            .ok_or_else(|| anyhow!("No active debug session"))
    }
}

fn normalize_path(path: &Path) -> PathBuf {
    let raw = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let s = raw.to_string_lossy();
    if let Some(stripped) = s.strip_prefix(r"\\?\") {
        PathBuf::from(stripped)
    } else {
        raw
    }
}

fn handle_dap_event(
    state: &Arc<RwLock<DebugSessionState>>,
    cb: &EventCallback,
    event: &str,
    body: &Value,
) {
    match event {
        "stopped" => {
            let thread_id = body.get("threadId").and_then(Value::as_u64).unwrap_or(1);
            let reason = body
                .get("reason")
                .and_then(Value::as_str)
                .unwrap_or("breakpoint")
                .to_string();
            let next = DebugSessionState::Paused { thread_id, reason };
            *state.write() = next.clone();
            cb(DebugEvent::StateChanged { state: next });
        }
        "continued" => {
            let next = DebugSessionState::Running;
            *state.write() = next.clone();
            cb(DebugEvent::StateChanged { state: next });
        }
        "output" => {
            let category = body
                .get("category")
                .and_then(Value::as_str)
                .unwrap_or("stdout")
                .to_string();
            let output = body
                .get("output")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            if !output.is_empty() {
                cb(DebugEvent::Output { category, output });
            }
        }
        "hotcodereplace" => {
            let message = body
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("Hot Code Replace event")
                .to_string();
            let change_type = body
                .get("changeType")
                .and_then(Value::as_str)
                .unwrap_or("BUILD_COMPLETE");
            cb(DebugEvent::HotCodeReplace {
                message,
                warning: change_type == "WARNING" || change_type == "ERROR",
            });
        }
        "terminated" | "exited" => {
            *state.write() = DebugSessionState::Terminated;
            cb(DebugEvent::StateChanged {
                state: DebugSessionState::Terminated,
            });
            cb(DebugEvent::Terminated);
        }
        _ => {}
    }
}
