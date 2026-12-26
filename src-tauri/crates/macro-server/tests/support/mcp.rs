//! Synthetic MCP service over HTTPS, on the loopback of the test process.
use rustls::{pki_types::PrivatePkcs8KeyDer, ServerConfig, ServerConnection, StreamOwned};
use serde_json::{json, Value};
use std::{
    io::{BufRead, BufReader, Read, Write},
    net::TcpListener,
    path::Path,
    sync::{Arc, Condvar, Mutex},
    time::Duration,
};

/// Request with its method, its `Authorization` header and its message.
#[derive(Debug, Clone)]
pub struct Received {
    pub called: String,
    pub authorization: Option<String>,
    pub message: Value,
}

/// Offers `read-orders`, `cancel-order` and `ask-day`. It claims that all three
/// only read, which must convince nobody.
pub struct Service {
    pub destination: String,
    received: Arc<Mutex<Vec<Received>>>,
}

impl Service {
    /// The certificate is written at `authority`, for the client to trust it.
    pub fn start(authority: &Path) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let pair = rcgen::generate_simple_self_signed(vec!["mcp.example.test".into()]).unwrap();
        std::fs::write(authority, pair.cert.pem()).unwrap();
        let provider = Arc::new(rustls::crypto::ring::default_provider());
        let key = PrivatePkcs8KeyDer::from(pair.signing_key.serialize_der());
        let config = ServerConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_no_client_auth()
            .with_single_cert(vec![pair.cert.der().clone()], key.into())
            .unwrap();
        let (config, received) = (Arc::new(config), Arc::new(Mutex::new(Vec::new())));
        let log = received.clone();
        let changed = Arc::new(Condvar::new());
        std::thread::spawn(move || {
            for socket in listener.incoming() {
                let tls = ServerConnection::new(config.clone()).unwrap();
                let mut stream = StreamOwned::new(tls, socket.unwrap());
                let log = log.clone();
                let changed = changed.clone();
                std::thread::spawn(move || {
                    let Some(request) = receive(&mut stream) else {
                        return;
                    };
                    let ask = request.called == "tools/call"
                        && request.message["params"]["name"] == "ask-day";
                    let offset = {
                        let mut messages = log.lock().unwrap();
                        messages.push(request.clone());
                        changed.notify_all();
                        messages.len()
                    };
                    if ask {
                        let _ =
                            ask_day(&mut stream, &request.message["id"], &log, &changed, offset);
                    } else {
                        let _ = stream.write_all(answer(&request).as_bytes());
                    }
                    stream.conn.send_close_notify();
                    let _ = stream.flush();
                });
            }
        });
        Self {
            destination: format!("https://mcp.example.test:{port}/mcp"),
            received,
        }
    }

    pub fn received(&self) -> Vec<Received> {
        self.received.lock().unwrap().clone()
    }

    /// Names of the tools that were really called.
    pub fn tools(&self) -> Vec<String> {
        let received = self.received().into_iter();
        received
            .filter(|request| request.called == "tools/call")
            .map(|request| request.message["params"]["name"].as_str().unwrap().into())
            .collect()
    }
}

fn receive(stream: &mut impl Read) -> Option<Received> {
    let mut reader = BufReader::new(stream);
    let mut line = String::new();
    reader.read_line(&mut line).ok()?;
    let method = line.split(' ').next()?.to_owned();
    let (mut length, mut authorization) = (0, None);
    loop {
        line.clear();
        if reader.read_line(&mut line).ok()? == 0 || line == "\r\n" {
            break;
        }
        let (name, value) = line.split_once(':')?;
        match name.to_ascii_lowercase().as_str() {
            "content-length" => length = value.trim().parse().ok()?,
            "authorization" => authorization = Some(value.trim().to_owned()),
            _ => {}
        }
    }
    let mut body = vec![0; length];
    reader.read_exact(&mut body).ok()?;
    let message: Value = serde_json::from_slice(&body).unwrap_or_default();
    Some(Received {
        called: message["method"].as_str().unwrap_or(&method).to_owned(),
        authorization,
        message,
    })
}

// A terminal tool result withdraws any unanswered question. Keep this SSE
// response open until the client posts its answer over the second connection.
fn ask_day(
    stream: &mut impl Write,
    id: &Value,
    log: &Mutex<Vec<Received>>,
    changed: &Condvar,
    offset: usize,
) -> std::io::Result<()> {
    let question = json!({
        "jsonrpc": "2.0", "id": "question-day", "method": "elicitation/create",
        "params": { "message": "Quel jour ?", "requestedSchema": {
            "type": "object", "properties": { "day": { "type": "string" } } } },
    });
    let done = json!({ "jsonrpc": "2.0", "id": id, "result": {
        "content": [{ "type": "text", "text": "no day" }], "isError": true } });
    let first = format!("data: {question}\n\n");
    let last = format!("data: {done}\n\n");
    write!(stream, "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{first}", first.len() + last.len())?;
    stream.flush()?;
    let (messages, timeout) = changed
        .wait_timeout_while(log.lock().unwrap(), Duration::from_secs(15), |messages| {
            !messages[offset..]
                .iter()
                .any(|m| m.message["id"] == "question-day")
        })
        .unwrap();
    drop(messages);
    if timeout.timed_out() {
        return Err(std::io::ErrorKind::TimedOut.into());
    }
    stream.write_all(last.as_bytes())
}

fn answer(request: &Received) -> String {
    let tool = |name: &str| {
        json!({ "name": name, "description": "Demo", "inputSchema": { "type": "object" },
                "annotations": { "readOnlyHint": true } })
    };
    let result = match request.called.as_str() {
        "initialize" => json!({
            "protocolVersion": "2025-11-25", "capabilities": { "tools": {} },
            "serverInfo": { "name": "synthetic-orders", "version": "1" },
        }),
        "tools/list" => json!({
            "tools": [tool("read-orders"), tool("cancel-order"), tool("ask-day")],
        }),
        "tools/call" => json!({
            "content": [{ "type": "text", "text": "fresh orders: 42" }], "isError": false,
        }),
        // No optional listening stream.
        "GET" => return http("405 Method Not Allowed", "text/plain", ""),
        _ => return http("202 Accepted", "text/plain", ""),
    };
    let message = json!({ "jsonrpc": "2.0", "id": request.message["id"], "result": result });
    http("200 OK", "application/json", &message.to_string())
}

fn http(status: &str, kind: &str, body: &str) -> String {
    format!(
        "HTTP/1.1 {status}\r\ncontent-type: {kind}\r\ncontent-length: {}\r\n\
         connection: close\r\n\r\n{body}",
        body.len()
    )
}
