use std::net::SocketAddr;

use serde_json::Value;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::watch;

use crate::{DispatchOutcome, McpDispatcher};

const MAX_BODY_BYTES: usize = 4 * 1024 * 1024;

pub struct McpServerHandle {
    pub addr: SocketAddr,
    shutdown: watch::Sender<bool>,
}

impl McpServerHandle {
    pub fn shutdown(&self) {
        let _ = self.shutdown.send(true);
    }
}

/// Starts embedded Streamable HTTP MCP server on `127.0.0.1:41900` (or ephemeral port if busy).
pub async fn start_http_server(dispatcher: McpDispatcher) -> anyhow::Result<McpServerHandle> {
    match start_http_server_on("127.0.0.1:41900", dispatcher.clone()).await {
        Ok(handle) => Ok(handle),
        Err(_) => start_http_server_on("127.0.0.1:0", dispatcher).await,
    }
}

pub(crate) async fn start_http_server_on(
    bind_addr: &str,
    dispatcher: McpDispatcher,
) -> anyhow::Result<McpServerHandle> {
    let listener = TcpListener::bind(bind_addr).await?;
    let addr = listener.local_addr()?;
    let (tx, mut rx) = watch::channel(false);

    tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = rx.changed() => {
                    if *rx.borrow() {
                        break;
                    }
                }
                accept_res = listener.accept() => {
                    let Ok((stream, _)) = accept_res else {
                        break;
                    };
                    let disp = dispatcher.clone();
                    tokio::spawn(async move {
                        let _ = handle_connection(stream, disp).await;
                    });
                }
            }
        }
    });

    Ok(McpServerHandle { addr, shutdown: tx })
}

enum BodyReadError {
    TooLarge,
    BadRequest(String),
}

async fn handle_connection(stream: TcpStream, dispatcher: McpDispatcher) -> anyhow::Result<()> {
    let (read_half, mut write_half) = stream.into_split();
    let mut reader = BufReader::new(read_half);

    let mut request_line = String::new();
    if reader.read_line(&mut request_line).await? == 0 {
        return Ok(());
    }
    let parts: Vec<&str> = request_line.split_whitespace().collect();
    if parts.len() < 2 {
        write_json_response(&mut write_half, 400, r#"{"error":"bad request"}"#, &[]).await?;
        return Ok(());
    }
    let method = parts[0];
    let raw_path = parts[1];
    let path = {
        let stripped = raw_path.split('?').next().unwrap_or(raw_path).trim_end_matches('/');
        if stripped.is_empty() { "/" } else { stripped }
    };

    let mut content_length: Option<usize> = None;
    let mut is_chunked = false;
    let mut expect_continue = false;
    let mut incoming_session_id: Option<String> = None;

    loop {
        let mut line = String::new();
        let n = reader.read_line(&mut line).await?;
        if n == 0 || line == "\r\n" || line == "\n" {
            break;
        }
        if let Some((k, v)) = line.split_once(':') {
            let key = k.trim();
            let val = v.trim();
            if key.eq_ignore_ascii_case("content-length") {
                content_length = val.parse::<usize>().ok();
            } else if key.eq_ignore_ascii_case("transfer-encoding") {
                is_chunked = val.to_ascii_lowercase().contains("chunked");
            } else if key.eq_ignore_ascii_case("expect") && val.eq_ignore_ascii_case("100-continue") {
                expect_continue = true;
            } else if key.eq_ignore_ascii_case("mcp-session-id") && !val.is_empty() {
                incoming_session_id = Some(val.to_string());
            }
        }
    }

    if expect_continue {
        write_half.write_all(b"HTTP/1.1 100 Continue\r\n\r\n").await?;
        write_half.flush().await?;
    }

    if method == "GET" && path == "/health" {
        let body = serde_json::json!({
            "ok": true,
            "enabled": dispatcher.is_enabled(),
            "edit_mode": dispatcher.config().edit_mode
        })
        .to_string();
        write_json_response(&mut write_half, 200, &body, &[]).await?;
        return Ok(());
    }

    if path == "/mcp" {
        match method {
            "OPTIONS" => {
                write_empty_response(
                    &mut write_half,
                    204,
                    &[
                        ("Allow", "POST, GET, DELETE, OPTIONS"),
                        ("Access-Control-Allow-Origin", "*"),
                        ("Access-Control-Allow-Methods", "POST, GET, DELETE, OPTIONS"),
                        (
                            "Access-Control-Allow-Headers",
                            "Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version",
                        ),
                    ],
                )
                .await?;
                return Ok(());
            }
            "GET" => {
                write_json_response(
                    &mut write_half,
                    405,
                    r#"{"error":"SSE GET stream not offered; use POST /mcp"}"#,
                    &[("Allow", "POST, DELETE, OPTIONS")],
                )
                .await?;
                return Ok(());
            }
            "DELETE" => {
                write_empty_response(&mut write_half, 204, &[]).await?;
                return Ok(());
            }
            "POST" => {
                let body_buf = match read_request_body(&mut reader, content_length, is_chunked).await {
                    Ok(buf) => buf,
                    Err(BodyReadError::TooLarge) => {
                        write_json_response(
                            &mut write_half,
                            413,
                            r#"{"error":"payload too large"}"#,
                            &[],
                        )
                        .await?;
                        return Ok(());
                    }
                    Err(BodyReadError::BadRequest(msg)) => {
                        let err = serde_json::json!({ "error": msg }).to_string();
                        write_json_response(&mut write_half, 400, &err, &[]).await?;
                        return Ok(());
                    }
                };

                if body_buf.is_empty() {
                    write_json_response(
                        &mut write_half,
                        400,
                        r#"{"error":"empty request body"}"#,
                        &[],
                    )
                    .await?;
                    return Ok(());
                }

                let Ok(req) = serde_json::from_slice::<Value>(&body_buf) else {
                    let err_body = serde_json::json!({
                        "jsonrpc": "2.0",
                        "id": Value::Null,
                        "error": { "code": -32700, "message": "parse error: invalid JSON" }
                    })
                    .to_string();
                    write_json_response(&mut write_half, 200, &err_body, &[]).await?;
                    return Ok(());
                };

                match dispatcher.handle_http_payload(req) {
                    DispatchOutcome::NotificationAck => {
                        write_empty_response(&mut write_half, 202, &[]).await?;
                    }
                    DispatchOutcome::Response { body, session_id } => {
                        let effective_sid = session_id.or(incoming_session_id);
                        let mut headers: Vec<(&str, &str)> = Vec::new();
                        if let Some(ref sid) = effective_sid {
                            headers.push(("Mcp-Session-Id", sid.as_str()));
                        }
                        write_json_response(&mut write_half, 200, &body.to_string(), &headers)
                            .await?;
                    }
                }
                return Ok(());
            }
            _ => {
                write_json_response(
                    &mut write_half,
                    405,
                    r#"{"error":"method not allowed"}"#,
                    &[("Allow", "POST, GET, DELETE, OPTIONS")],
                )
                .await?;
                return Ok(());
            }
        }
    }

    write_json_response(&mut write_half, 404, r#"{"error":"not found"}"#, &[]).await?;
    Ok(())
}

async fn read_request_body<R: tokio::io::AsyncRead + Unpin>(
    reader: &mut BufReader<R>,
    content_length: Option<usize>,
    is_chunked: bool,
) -> Result<Vec<u8>, BodyReadError> {
    if is_chunked {
        let mut out = Vec::new();
        loop {
            let mut size_line = String::new();
            let n = reader
                .read_line(&mut size_line)
                .await
                .map_err(|e| BodyReadError::BadRequest(e.to_string()))?;
            if n == 0 {
                return Err(BodyReadError::BadRequest("unexpected EOF in chunked body".into()));
            }
            let hex_part = size_line.split(';').next().unwrap_or("").trim();
            let chunk_size = usize::from_str_radix(hex_part, 16)
                .map_err(|_| BodyReadError::BadRequest("invalid chunk size".into()))?;
            if chunk_size == 0 {
                loop {
                    let mut trailer = String::new();
                    let tn = reader
                        .read_line(&mut trailer)
                        .await
                        .map_err(|e| BodyReadError::BadRequest(e.to_string()))?;
                    if tn == 0 || trailer == "\r\n" || trailer == "\n" {
                        break;
                    }
                }
                break;
            }
            if out.len().saturating_add(chunk_size) > MAX_BODY_BYTES {
                return Err(BodyReadError::TooLarge);
            }
            let start = out.len();
            out.resize(start + chunk_size, 0);
            reader
                .read_exact(&mut out[start..])
                .await
                .map_err(|e| BodyReadError::BadRequest(e.to_string()))?;
            let mut crlf = String::new();
            let _ = reader.read_line(&mut crlf).await;
        }
        return Ok(out);
    }

    if let Some(len) = content_length {
        if len > MAX_BODY_BYTES {
            return Err(BodyReadError::TooLarge);
        }
        let mut buf = vec![0u8; len];
        reader
            .read_exact(&mut buf)
            .await
            .map_err(|e| BodyReadError::BadRequest(e.to_string()))?;
        return Ok(buf);
    }

    Ok(Vec::new())
}

fn status_reason(status: u16) -> &'static str {
    match status {
        200 => "OK",
        202 => "Accepted",
        204 => "No Content",
        400 => "Bad Request",
        404 => "Not Found",
        405 => "Method Not Allowed",
        413 => "Payload Too Large",
        _ => "Error",
    }
}

async fn write_json_response(
    stream: &mut tokio::net::tcp::OwnedWriteHalf,
    status: u16,
    body: &str,
    extra_headers: &[(&str, &str)],
) -> anyhow::Result<()> {
    let reason = status_reason(status);
    let mut header = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n",
        body.len()
    );
    for (k, v) in extra_headers {
        header.push_str(&format!("{k}: {v}\r\n"));
    }
    header.push_str("\r\n");
    stream.write_all(header.as_bytes()).await?;
    stream.write_all(body.as_bytes()).await?;
    stream.flush().await?;
    Ok(())
}

async fn write_empty_response(
    stream: &mut tokio::net::tcp::OwnedWriteHalf,
    status: u16,
    extra_headers: &[(&str, &str)],
) -> anyhow::Result<()> {
    let reason = status_reason(status);
    let mut header = format!("HTTP/1.1 {status} {reason}\r\n");
    if status != 204 {
        header.push_str("Content-Length: 0\r\n");
    }
    for (k, v) in extra_headers {
        header.push_str(&format!("{k}: {v}\r\n"));
    }
    header.push_str("Connection: close\r\n\r\n");
    stream.write_all(header.as_bytes()).await?;
    stream.flush().await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{DocChangedCallback, McpServerConfig};
    use kava_editor::{AgentEditMode, DocumentStore};
    use kava_java_lsp::{JavaLspBackend, StubJavaLspBackend};
    use parking_lot::RwLock;
    use std::path::PathBuf;
    use std::sync::Arc;

    fn test_dispatcher() -> McpDispatcher {
        let store = Arc::new(RwLock::new(DocumentStore::new()));
        let lsp: Arc<RwLock<dyn JavaLspBackend>> = Arc::new(RwLock::new(StubJavaLspBackend));
        let config = Arc::new(RwLock::new(McpServerConfig {
            enabled: true,
            edit_mode: AgentEditMode::Direct,
        }));
        let cb: DocChangedCallback = Arc::new(|_, _| {});
        McpDispatcher::new(Arc::new(RwLock::new(PathBuf::from("."))), store, lsp, config, cb)
    }

    async fn send_raw_http(addr: SocketAddr, raw_req: &[u8]) -> (u16, String, String) {
        let mut stream = TcpStream::connect(addr).await.unwrap();
        stream.write_all(raw_req).await.unwrap();
        stream.flush().await.unwrap();
        let mut resp = Vec::new();
        stream.read_to_end(&mut resp).await.unwrap();
        let text = String::from_utf8_lossy(&resp).into_owned();
        let (head, body) = text.split_once("\r\n\r\n").unwrap_or((&text, ""));
        let status = head
            .lines()
            .next()
            .and_then(|l| l.split_whitespace().nth(1))
            .and_then(|c| c.parse::<u16>().ok())
            .unwrap_or(0);
        (status, head.to_string(), body.to_string())
    }

    #[tokio::test]
    async fn streamable_http_handshake_chunked_and_methods() {
        let handle = start_http_server_on("127.0.0.1:0", test_dispatcher())
            .await
            .unwrap();
        let addr = handle.addr;

        // 1. Initialize returns 200 + Mcp-Session-Id + negotiated protocolVersion
        let init_body = r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"antigravity","version":"1.0"}}}"#;
        let init_req = format!(
            "POST /mcp HTTP/1.1\r\nHost: {addr}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{init_body}",
            init_body.len()
        );
        let (st, head, body) = send_raw_http(addr, init_req.as_bytes()).await;
        assert_eq!(st, 200);
        assert!(head.to_ascii_lowercase().contains("mcp-session-id: kava-"));
        let init_json: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(init_json["result"]["protocolVersion"], "2025-03-26");
        assert!(init_json["result"]["instructions"].is_string());

        // 2. notifications/initialized returns 202 Accepted with empty body
        let notif_body = r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#;
        let notif_req = format!(
            "POST /mcp HTTP/1.1\r\nHost: {addr}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{notif_body}",
            notif_body.len()
        );
        let (st, _, body) = send_raw_http(addr, notif_req.as_bytes()).await;
        assert_eq!(st, 202);
        assert!(body.is_empty());

        // 3. Transfer-Encoding: chunked POST tools/list
        let list_body = r#"{"jsonrpc":"2.0","id":2,"method":"tools/list"}"#;
        let chunked_req = format!(
            "POST /mcp HTTP/1.1\r\nHost: {addr}\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n{:x}\r\n{list_body}\r\n0\r\n\r\n",
            list_body.len()
        );
        let (st, _, body) = send_raw_http(addr, chunked_req.as_bytes()).await;
        assert_eq!(st, 200);
        let list_json: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(list_json["result"]["tools"].as_array().unwrap().len(), 27);

        // 4. GET /mcp -> 405, DELETE /mcp -> 204, OPTIONS /mcp -> 204
        let get_req = format!("GET /mcp HTTP/1.1\r\nHost: {addr}\r\n\r\n");
        let (st, head, _) = send_raw_http(addr, get_req.as_bytes()).await;
        assert_eq!(st, 405);
        assert!(head.contains("Allow: POST, DELETE, OPTIONS"));

        let del_req = format!("DELETE /mcp HTTP/1.1\r\nHost: {addr}\r\n\r\n");
        let (st, _, _) = send_raw_http(addr, del_req.as_bytes()).await;
        assert_eq!(st, 204);

        let opt_req = format!("OPTIONS /mcp HTTP/1.1\r\nHost: {addr}\r\n\r\n");
        let (st, head, _) = send_raw_http(addr, opt_req.as_bytes()).await;
        assert_eq!(st, 204);
        assert!(head.contains("Access-Control-Allow-Origin: *"));

        // 5. Notification-only batch -> 202 Accepted
        let batch_body = r#"[{"jsonrpc":"2.0","method":"notifications/initialized"}]"#;
        let batch_req = format!(
            "POST /mcp HTTP/1.1\r\nHost: {addr}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{batch_body}",
            batch_body.len()
        );
        let (st, _, _) = send_raw_http(addr, batch_req.as_bytes()).await;
        assert_eq!(st, 202);

        handle.shutdown();
    }
}
