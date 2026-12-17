pub mod client;
pub mod config;
pub mod protocol;
pub mod runner;
pub mod session;

pub use client::DapClient;
pub use config::{
    delete_run_config, load_run_configs, run_configs_path, save_run_configs, upsert_run_config,
    RunConfiguration, RunKind,
};
pub use protocol::{
    encode_dap_frame, read_dap_frame, BreakpointSpec, DebugEvent, DebugSessionState, DebugThread,
    EvaluateResult, HcrResult, Scope, StackFrame, Variable, VerifiedBreakpoint,
};
pub use runner::{build_command_spec, CommandSpec, ProcessRunner, RunExitEvent, RunOutputEvent};
pub use session::DebugManager;

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;
    use std::io::Cursor;

    use serde_json::json;

    use super::*;

    #[test]
    fn dap_frame_roundtrip_and_invalid_header() {
        let payload = json!({ "seq": 1, "type": "request", "command": "initialize" });
        let bytes = encode_dap_frame(&payload);
        let mut cursor = Cursor::new(bytes);
        assert_eq!(read_dap_frame(&mut cursor).unwrap().unwrap(), payload);
        assert!(read_dap_frame(&mut cursor).unwrap().is_none());

        let mut bad = Cursor::new(b"X-Other: 5\r\n\r\nhello".to_vec());
        assert!(read_dap_frame(&mut bad).is_err());
    }

    #[test]
    fn build_command_spec_covers_all_run_kinds() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();

        let main_cfg = RunConfiguration {
            id: "1".into(),
            name: "Main".into(),
            kind: RunKind::MainClass {
                main_class: "com.acme.App".into(),
                project_name: None,
                classpath: vec!["out".into()],
            },
            jdk_path: None,
            vm_options: vec!["-Xmx256m".into()],
            program_args: vec!["--flag".into()],
            env: BTreeMap::new(),
            working_dir: None,
        };
        let spec = build_command_spec(root, &main_cfg, None).unwrap();
        assert!(spec.args.contains(&"-cp".to_string()));
        assert!(spec.args.contains(&"com.acme.App".to_string()));
        assert_eq!(spec.args.last().unwrap(), "--flag");

        std::fs::write(root.join("pom.xml"), "<project/>").unwrap();
        let junit_cfg = RunConfiguration {
            id: "2".into(),
            name: "Test".into(),
            kind: RunKind::JUnit {
                target: "AppTest#works".into(),
            },
            jdk_path: None,
            vm_options: vec![],
            program_args: vec![],
            env: BTreeMap::new(),
            working_dir: None,
        };
        let junit_spec = build_command_spec(root, &junit_cfg, None).unwrap();
        assert_eq!(junit_spec.program, "mvn");
        assert!(junit_spec.args.contains(&"-Dtest=AppTest#works".to_string()));

        let attach_cfg = RunConfiguration {
            id: "3".into(),
            name: "Remote".into(),
            kind: RunKind::RemoteAttach {
                host: "localhost".into(),
                port: 5005,
            },
            jdk_path: None,
            vm_options: vec![],
            program_args: vec![],
            env: BTreeMap::new(),
            working_dir: None,
        };
        assert!(build_command_spec(root, &attach_cfg, None).is_err());
    }

    #[test]
    fn run_configs_persist_upsert_and_delete() {
        let dir = tempfile::tempdir().unwrap();
        let cfg = RunConfiguration {
            id: String::new(),
            name: "App".into(),
            kind: RunKind::MavenTask {
                goals: vec!["compile".into()],
            },
            jdk_path: None,
            vm_options: vec![],
            program_args: vec![],
            env: BTreeMap::new(),
            working_dir: None,
        };
        let saved = upsert_run_config(dir.path(), cfg).unwrap();
        assert_eq!(saved.len(), 1);
        let id = saved[0].id.clone();

        let loaded = load_run_configs(dir.path());
        assert_eq!(loaded.len(), 1);

        let after_del = delete_run_config(dir.path(), &id).unwrap();
        assert!(after_del.is_empty());
    }

    #[test]
    fn dap_client_unblocks_immediately_when_peer_closes() {
        use std::net::TcpListener;
        use std::time::{Duration, Instant};

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = std::thread::spawn(move || {
            let (conn, _) = listener.accept().unwrap();
            std::thread::sleep(Duration::from_millis(50));
            drop(conn);
        });

        let client = DapClient::connect(port, |_, _| {}).unwrap();
        let started = Instant::now();
        let err = client.send_request("initialize", json!({})).unwrap_err();
        assert!(
            started.elapsed() < Duration::from_secs(1),
            "expected immediate unblock on peer close, took {:?} ({err})",
            started.elapsed()
        );
        assert!(client.is_closed());

        let stop_started = Instant::now();
        client.disconnect().unwrap();
        assert!(stop_started.elapsed() < Duration::from_secs(1));
        server.join().unwrap();
    }
}
