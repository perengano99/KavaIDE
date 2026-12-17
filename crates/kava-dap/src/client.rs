use std::collections::HashMap;
use std::io::{BufReader, Write};
use std::net::{Shutdown, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc};
use std::time::Duration;

use anyhow::{anyhow, Context};
use parking_lot::Mutex;
use serde_json::{json, Value};

use crate::protocol::{
    encode_dap_frame, read_dap_frame, BreakpointSpec, DebugThread, EvaluateResult, HcrResult,
    Scope, StackFrame, Variable, VerifiedBreakpoint,
};

const DAP_TIMEOUT: Duration = Duration::from_secs(15);
const DAP_DISCONNECT_TIMEOUT: Duration = Duration::from_secs(1);

pub struct DapClient {
    next_seq: AtomicU64,
    writer_tx: mpsc::Sender<Value>,
    pending: Arc<Mutex<HashMap<u64, mpsc::Sender<Value>>>>,
    closed: Arc<AtomicBool>,
    stream: TcpStream,
}

impl DapClient {
    pub fn connect<F>(port: u16, on_event: F) -> anyhow::Result<Self>
    where
        F: Fn(String, Value) + Send + Sync + 'static,
    {
        let stream = TcpStream::connect(("127.0.0.1", port))
            .with_context(|| format!("failed to connect to java-debug DAP port {port}"))?;
        let reader_stream = stream.try_clone()?;
        let ctrl_stream = stream.try_clone()?;
        let mut writer_stream = stream;

        let (writer_tx, writer_rx) = mpsc::channel::<Value>();
        std::thread::Builder::new()
            .name("kava-dap-writer".into())
            .spawn(move || {
                while let Ok(msg) = writer_rx.recv() {
                    let frame = encode_dap_frame(&msg);
                    if writer_stream.write_all(&frame).is_err() || writer_stream.flush().is_err() {
                        break;
                    }
                }
            })?;

        let pending = Arc::new(Mutex::new(HashMap::<u64, mpsc::Sender<Value>>::new()));
        let pending_reader = Arc::clone(&pending);
        let closed = Arc::new(AtomicBool::new(false));
        let closed_reader = Arc::clone(&closed);
        let event_cb = Arc::new(on_event);

        std::thread::Builder::new()
            .name("kava-dap-reader".into())
            .spawn(move || {
                let mut reader = BufReader::new(reader_stream);
                while let Ok(Some(msg)) = read_dap_frame(&mut reader) {
                    let msg_type = msg.get("type").and_then(Value::as_str).unwrap_or("");
                    eprintln!("[kava-dap <-] {msg}");
                    if msg_type == "response" {
                        if let Some(req_seq) = msg.get("request_seq").and_then(Value::as_u64) {
                            if let Some(tx) = pending_reader.lock().remove(&req_seq) {
                                let _ = tx.send(msg);
                            }
                        }
                    } else if msg_type == "event" {
                        if let Some(event) = msg.get("event").and_then(Value::as_str) {
                            let body = msg.get("body").cloned().unwrap_or(Value::Null);
                            event_cb(event.to_string(), body);
                        }
                    }
                }
                closed_reader.store(true, Ordering::SeqCst);
                pending_reader.lock().clear();
            })?;

        Ok(Self {
            next_seq: AtomicU64::new(1),
            writer_tx,
            pending,
            closed,
            stream: ctrl_stream,
        })
    }

    pub fn is_closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }

    pub fn send_request(&self, command: &str, arguments: Value) -> anyhow::Result<Value> {
        self.send_request_with_timeout(command, arguments, DAP_TIMEOUT)
    }

    pub fn send_request_with_timeout(
        &self,
        command: &str,
        arguments: Value,
        timeout: Duration,
    ) -> anyhow::Result<Value> {
        if self.is_closed() {
            return Err(anyhow!("DAP connection closed"));
        }

        let seq = self.next_seq.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = mpsc::channel();
        {
            let mut guard = self.pending.lock();
            if self.is_closed() {
                return Err(anyhow!("DAP connection closed"));
            }
            guard.insert(seq, tx);
        }

        let msg = json!({
            "seq": seq,
            "type": "request",
            "command": command,
            "arguments": arguments,
        });
        eprintln!("[kava-dap ->] {msg}");

        if self.writer_tx.send(msg).is_err() {
            self.pending.lock().remove(&seq);
            return Err(anyhow!("DAP writer channel closed"));
        }

        let resp = match rx.recv_timeout(timeout) {
            Ok(v) => v,
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                self.pending.lock().remove(&seq);
                return Err(anyhow!("DAP connection closed during `{command}`"));
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {
                self.pending.lock().remove(&seq);
                return Err(anyhow!("DAP request `{command}` timed out"));
            }
        };

        let ok = resp.get("success").and_then(Value::as_bool).unwrap_or(false);
        if !ok {
            let err = resp
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("unknown DAP error");
            return Err(anyhow!("DAP `{command}` failed: {err}"));
        }

        Ok(resp.get("body").cloned().unwrap_or(Value::Null))
    }

    pub fn initialize(&self) -> anyhow::Result<Value> {
        self.send_request(
            "initialize",
            json!({
                "clientID": "kavaide",
                "clientName": "KavaIDE",
                "adapterID": "java",
                "pathFormat": "path",
                "linesStartAt1": true,
                "columnsStartAt1": true,
                "supportsVariableType": true,
                "supportsRunInTerminalRequest": false,
                "supportsHotCodeReplace": true
            }),
        )
    }

    pub fn launch(&self, args: Value) -> anyhow::Result<()> {
        self.send_request("launch", args)?;
        Ok(())
    }

    pub fn attach(&self, host: &str, port: u16) -> anyhow::Result<()> {
        self.send_request(
            "attach",
            json!({
                "hostName": host,
                "port": port,
            }),
        )?;
        Ok(())
    }

    pub fn configuration_done(&self) -> anyhow::Result<()> {
        self.send_request("configurationDone", json!({}))?;
        Ok(())
    }

    pub fn set_breakpoints(
        &self,
        path: &Path,
        specs: &[BreakpointSpec],
    ) -> anyhow::Result<Vec<VerifiedBreakpoint>> {
        let bps: Vec<Value> = specs
            .iter()
            .map(|b| {
                let mut obj = serde_json::Map::new();
                obj.insert("line".into(), json!(b.line));
                if let Some(cond) = &b.condition {
                    if !cond.trim().is_empty() {
                        obj.insert("condition".into(), json!(cond));
                    }
                }
                if let Some(hit) = &b.hit_condition {
                    if !hit.trim().is_empty() {
                        obj.insert("hitCondition".into(), json!(hit));
                    }
                }
                if let Some(log) = &b.log_message {
                    if !log.trim().is_empty() {
                        obj.insert("logMessage".into(), json!(log));
                    }
                }
                Value::Object(obj)
            })
            .collect();

        let body = self.send_request(
            "setBreakpoints",
            json!({
                "source": { "path": path.to_string_lossy().into_owned() },
                "breakpoints": bps,
                "sourceModified": false
            }),
        )?;

        let arr = body
            .get("breakpoints")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        Ok(arr
            .into_iter()
            .map(|v| VerifiedBreakpoint {
                id: v.get("id").and_then(Value::as_u64),
                verified: v.get("verified").and_then(Value::as_bool).unwrap_or(false),
                line: v.get("line").and_then(Value::as_u64).map(|l| l as u32),
                message: v.get("message").and_then(Value::as_str).map(ToOwned::to_owned),
            })
            .collect())
    }

    pub fn continue_exec(&self, thread_id: u64) -> anyhow::Result<()> {
        self.send_request("continue", json!({ "threadId": thread_id }))?;
        Ok(())
    }

    pub fn pause(&self, thread_id: u64) -> anyhow::Result<()> {
        self.send_request("pause", json!({ "threadId": thread_id }))?;
        Ok(())
    }

    pub fn next(&self, thread_id: u64) -> anyhow::Result<()> {
        self.send_request("next", json!({ "threadId": thread_id }))?;
        Ok(())
    }

    pub fn step_in(&self, thread_id: u64) -> anyhow::Result<()> {
        self.send_request("stepIn", json!({ "threadId": thread_id }))?;
        Ok(())
    }

    pub fn step_out(&self, thread_id: u64) -> anyhow::Result<()> {
        self.send_request("stepOut", json!({ "threadId": thread_id }))?;
        Ok(())
    }

    pub fn threads(&self) -> anyhow::Result<Vec<DebugThread>> {
        let body = self.send_request("threads", json!({}))?;
        let arr = body
            .get("threads")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        Ok(arr
            .into_iter()
            .filter_map(|t| {
                Some(DebugThread {
                    id: t.get("id")?.as_u64()?,
                    name: t.get("name")?.as_str()?.to_string(),
                })
            })
            .collect())
    }

    pub fn stack_trace(&self, thread_id: u64) -> anyhow::Result<Vec<StackFrame>> {
        let body = self.send_request(
            "stackTrace",
            json!({ "threadId": thread_id, "startFrame": 0, "levels": 50 }),
        )?;
        let arr = body
            .get("stackFrames")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        Ok(arr
            .into_iter()
            .filter_map(|f| {
                let path = f
                    .get("source")
                    .and_then(|s| s.get("path"))
                    .and_then(Value::as_str)
                    .map(PathBuf::from);
                Some(StackFrame {
                    id: f.get("id")?.as_u64()?,
                    name: f.get("name")?.as_str()?.to_string(),
                    path,
                    line: f.get("line").and_then(Value::as_u64).unwrap_or(1) as u32,
                    column: f.get("column").and_then(Value::as_u64).unwrap_or(1) as u32,
                })
            })
            .collect())
    }

    pub fn scopes(&self, frame_id: u64) -> anyhow::Result<Vec<Scope>> {
        let body = self.send_request("scopes", json!({ "frameId": frame_id }))?;
        let arr = body
            .get("scopes")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        Ok(arr
            .into_iter()
            .filter_map(|s| {
                Some(Scope {
                    name: s.get("name")?.as_str()?.to_string(),
                    variables_reference: s.get("variablesReference")?.as_u64()?,
                    expensive: s.get("expensive").and_then(Value::as_bool).unwrap_or(false),
                })
            })
            .collect())
    }

    pub fn variables(&self, variables_reference: u64) -> anyhow::Result<Vec<Variable>> {
        let body = self.send_request(
            "variables",
            json!({ "variablesReference": variables_reference }),
        )?;
        let arr = body
            .get("variables")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        Ok(arr
            .into_iter()
            .filter_map(|v| {
                Some(Variable {
                    name: v.get("name")?.as_str()?.to_string(),
                    value: v.get("value")?.as_str()?.to_string(),
                    var_type: v.get("type").and_then(Value::as_str).map(ToOwned::to_owned),
                    variables_reference: v
                        .get("variablesReference")
                        .and_then(Value::as_u64)
                        .unwrap_or(0),
                })
            })
            .collect())
    }

    pub fn evaluate(&self, expression: &str, frame_id: Option<u64>) -> anyhow::Result<EvaluateResult> {
        let body = self.send_request(
            "evaluate",
            json!({
                "expression": expression,
                "frameId": frame_id,
                "context": "watch"
            }),
        )?;
        Ok(EvaluateResult {
            result: body
                .get("result")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
            var_type: body.get("type").and_then(Value::as_str).map(ToOwned::to_owned),
            variables_reference: body
                .get("variablesReference")
                .and_then(Value::as_u64)
                .unwrap_or(0),
        })
    }

    pub fn redefine_classes(&self) -> anyhow::Result<HcrResult> {
        let body = self.send_request("redefineClasses", json!({}))?;
        let changed_types = body
            .get("changedTypes")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|v| v.as_str().map(ToOwned::to_owned))
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        let message = if changed_types.is_empty() {
            "Hot Code Replace applied.".to_string()
        } else {
            format!("Reloaded {} class(es): {}", changed_types.len(), changed_types.join(", "))
        };
        Ok(HcrResult {
            changed_types,
            message,
        })
    }

    pub fn disconnect(&self) -> anyhow::Result<()> {
        if !self.is_closed() {
            let _ = self.send_request_with_timeout(
                "disconnect",
                json!({ "restart": false, "terminateDebuggee": true }),
                DAP_DISCONNECT_TIMEOUT,
            );
        }
        self.closed.store(true, Ordering::SeqCst);
        self.pending.lock().clear();
        let _ = self.stream.shutdown(Shutdown::Both);
        Ok(())
    }
}
