use serde_json::{json, Value};
use std::{
    io::{BufRead, BufReader, Read, Write},
    net::{TcpListener, TcpStream},
    sync::{Arc, Mutex},
};

/// Chat Completions server. `None` keeps the request without an answer.
pub struct Provider {
    pub base_url: String,
    requests: Arc<Mutex<Vec<Value>>>,
}

impl Provider {
    pub fn start(answer: impl Fn(usize) -> Option<(&'static str, Value)> + Send + 'static) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base_url = format!("http://{}/v1", listener.local_addr().unwrap());
        let requests = Arc::new(Mutex::new(Vec::new()));
        let seen = requests.clone();
        std::thread::spawn(move || {
            let mut held = Vec::new();
            for stream in listener.incoming() {
                let mut stream = stream.unwrap();
                let body = read_request(&stream);
                let index = {
                    let mut seen = seen.lock().unwrap();
                    seen.push(body);
                    seen.len() - 1
                };
                let Some((tool, arguments)) = answer(index) else {
                    held.push(stream);
                    continue;
                };
                let chunk = json!({ "choices": [{ "index": 0, "finish_reason": "tool_calls",
                    "delta": { "tool_calls": [{ "index": 0, "id": format!("call-{index}"),
                        "function": { "name": tool, "arguments": arguments.to_string() } }] } }] });
                let body = format!("data: {chunk}\n\ndata: [DONE]\n\n");
                let _ = write!(
                    stream,
                    "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\n\
                     content-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                );
            }
        });
        Self { base_url, requests }
    }

    /// Lists the folder of the run, then submits the report.
    pub fn working() -> Self {
        Self::start(|index| {
            Some(if index % 2 == 0 {
                ("list", json!({ "path": "." }))
            } else {
                (
                    "agsdl_submit_result",
                    json!({ "results": { "report": "three orders" } }),
                )
            })
        })
    }

    pub fn requests(&self) -> Vec<Value> {
        self.requests.lock().unwrap().clone()
    }
}

fn read_request(stream: &TcpStream) -> Value {
    let mut reader = BufReader::new(stream);
    let mut length = 0;
    loop {
        let mut line = String::new();
        reader.read_line(&mut line).unwrap();
        if line == "\r\n" {
            break;
        }
        if let Some((name, value)) = line.split_once(':') {
            if name.eq_ignore_ascii_case("content-length") {
                length = value.trim().parse().unwrap();
            }
        }
    }
    let mut body = vec![0; length];
    reader.read_exact(&mut body).unwrap();
    serde_json::from_slice(&body).unwrap()
}
