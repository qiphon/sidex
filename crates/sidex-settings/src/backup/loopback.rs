//! Baidu directory OAuth. Only the system browser receives the authorization URL.
use std::{
    io::{Read, Write},
    net::{TcpListener, TcpStream},
    sync::mpsc::{self, Receiver, Sender, TryRecvError},
    thread,
    time::{Duration, Instant},
};
use url::Url;

const HOST: &str = "127.0.0.1:8787";
pub(super) const REDIRECT: &str = "http://127.0.0.1:8787/oauth/callback";
const TIMEOUT: Duration = Duration::from_secs(360);

pub(super) struct Attempt {
    pub id: String,
    pub url: Url,
    pub state: String,
    pub deadline: Instant,
    result: Receiver<Result<String, String>>,
    cancel: Option<Sender<()>>,
    worker: Option<thread::JoinHandle<()>>,
}

impl Attempt {
    pub fn start(app_key: &str) -> Result<Self, String> {
        let listener = TcpListener::bind(HOST).map_err(|_| "无法监听本机 8787 端口，请关闭占用该端口的程序")?;
        listener.set_nonblocking(true).map_err(|_| "无法启动本机授权")?;
        let state = format!("{:032x}", rand::random::<u128>());
        let mut url = Url::parse("https://pan.baidu.com/union/oauth/authorize").unwrap();
        url.query_pairs_mut().extend_pairs([
            ("authorization_type", "directory"), ("client_id", app_key), ("redirect_uri", REDIRECT),
            ("response_type", "code"), ("scope", "basic,netdisk"), ("state", state.as_str()),
        ]);
        let (tx, result) = mpsc::channel();
        let (cancel, stop) = mpsc::channel();
        let deadline = Instant::now() + TIMEOUT;
        let expected = state.clone();
        let worker = thread::Builder::new().name("baidu-loopback".into()).spawn(move || {
            while Instant::now() < deadline && matches!(stop.try_recv(), Err(TryRecvError::Empty)) {
                match listener.accept() {
                    Ok((mut connection, _)) => {
                        let outcome = read_callback(&mut connection, &expected);
                        let (status, message) = if outcome.is_some() {
                            ("200 OK", "Authorization response received. Return to SideX.")
                        } else { ("400 Bad Request", "Invalid OAuth callback.") };
                        let _ = connection.set_write_timeout(Some(Duration::from_secs(1)));
                        let _ = write!(connection, "HTTP/1.1 {status}\r\nConnection: close\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nContent-Type: text/plain\r\n\r\n{message}");
                        if let Some(outcome) = outcome { let _ = tx.send(outcome); return; }
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        if stop.recv_timeout(Duration::from_millis(50)).is_ok() { break; }
                    }
                    Err(_) => break,
                }
            }
        }).map_err(|_| "无法启动本机授权")?;
        Ok(Self { id: super::runtime::random_id(), url, state, deadline, result, cancel: Some(cancel), worker: Some(worker) })
    }

    pub fn poll(&self) -> Result<Option<String>, String> {
        match self.result.try_recv() {
            Ok(result) => result.map(Some),
            Err(TryRecvError::Empty) if Instant::now() < self.deadline => Ok(None),
            _ => Err("本机授权已过期，请重新登录".into()),
        }
    }
}
impl Drop for Attempt {
    fn drop(&mut self) {
        if let Some(cancel) = self.cancel.take() { let _ = cancel.send(()); }
        if let Some(worker) = self.worker.take() { let _ = worker.join(); }
    }
}

fn read_callback(stream: &mut TcpStream, state: &str) -> Option<Result<String, String>> {
    let deadline = Instant::now() + Duration::from_secs(2);
    let mut header = Vec::new();
    let mut buf = [0; 1024];
    while !header.windows(4).any(|s| s == b"\r\n\r\n") {
        stream.set_read_timeout(Some(deadline.checked_duration_since(Instant::now())?)).ok()?;
        let n = stream.read(&mut buf).ok()?;
        if n == 0 || header.len() + n > 16384 { return None; }
        header.extend_from_slice(&buf[..n]);
    }
    let mut lines = std::str::from_utf8(&header).ok()?.split("\r\n");
    let target = lines.next()?.strip_prefix("GET ")?.strip_suffix(" HTTP/1.1")?;
    let mut hosts = lines.take_while(|l| !l.is_empty()).filter_map(|l| l.split_once(':'))
        .filter(|(name, _)| name.eq_ignore_ascii_case("host"));
    if hosts.next()?.1.trim() != HOST || hosts.next().is_some() { return None; }
    let query = target.strip_prefix("/oauth/callback?")?;
    let mut fields = std::collections::HashMap::new();
    for (key, value) in url::form_urlencoded::parse(query.as_bytes()) {
        if fields.insert(key, value).is_some() { return None; }
    }
    if fields.get("state")?.as_ref() != state { return None; }
    if let Some(error) = fields.get("error") {
        if error.is_empty() || fields.contains_key("code") { return None; }
        return Some(Err("百度授权未完成，请重新登录".into()));
    }
    let code = fields.get("code")?;
    if code.is_empty() || code.len() > 4096 { return None; }
    Some(Ok(code.to_string()))
}
