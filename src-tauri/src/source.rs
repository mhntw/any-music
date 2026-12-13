use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use flate2::read::ZlibDecoder;
use flate2::write::ZlibEncoder;
use flate2::Compression;
use reqwest::Url;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::{IpAddr, SocketAddr, ToSocketAddrs};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Duration;
use tauri::{Emitter, Manager, State};
use tokio::sync::oneshot;

use crate::{ensure_main, ensure_sandbox, read_body_limited};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SourceEntry {
    id: String,
    name: String,
    #[serde(default)]
    version: String,
    #[serde(default)]
    author: String,
    #[serde(default)]
    description: String,
    #[serde(default)]
    homepage: String,
    #[serde(default)]
    connect: Vec<String>,
    #[serde(default)]
    code_hash: String,
    /// 在线导入时的原始地址，用于检查更新；本地导入为空
    #[serde(default)]
    source_url: String,
    code: String,
    #[serde(default = "default_enabled")]
    enabled: bool,
}

fn default_enabled() -> bool {
    true
}

fn entry_meta(entry: &SourceEntry) -> Value {
    json!({
        "id": entry.id,
        "name": entry.name,
        "version": entry.version,
        "author": entry.author,
        "description": entry.description,
        "homepage": entry.homepage,
        "connect": entry.connect,
        "codeHash": entry.code_hash,
        "sourceUrl": entry.source_url,
        "enabled": entry.enabled,
    })
}

#[derive(Default)]
pub(crate) struct SourceState {
    ready: AtomicBool,
    active_id: Mutex<Option<String>>,
    active_connect: Mutex<Vec<String>>,
    active_hash: Mutex<String>,
    // 沙箱就绪前待执行的脚本：(音源 id, 脚本)。取用时必须核对 id 仍为当前激活音源。
    pending_code: Mutex<Option<(String, String)>>,
    inited: Mutex<Option<Value>>,
    last_error: Mutex<Option<String>>,
    waiters: Mutex<HashMap<String, oneshot::Sender<Value>>>,
    seq: AtomicU64,
    // 缓存最近一次更新提示：音源可能在主界面就绪前就发出提示，前端启动后补取
    last_update_alert: Mutex<Option<Value>>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LxRequestOptions {
    #[serde(default = "default_method")]
    method: String,
    #[serde(default)]
    headers: HashMap<String, String>,
    #[serde(default)]
    body: Option<String>,
    #[serde(default = "default_timeout")]
    timeout: u64,
}

fn default_method() -> String {
    "get".to_string()
}

fn default_timeout() -> u64 {
    15000
}

fn code_hash(code: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(code.trim().as_bytes());
    format!("{:x}", hasher.finalize())
}

fn normalize_source_url(value: Option<String>) -> String {
    value
        .map(|url| url.trim().to_string())
        .filter(|url| {
            url.len() <= 1024 && (url.starts_with("http://") || url.starts_with("https://"))
        })
        .unwrap_or_default()
}

fn normalize_connect_rule(value: &str) -> Option<String> {
    let raw = value.trim();
    if raw.is_empty() || raw == "*" {
        return if raw == "*" {
            Some("*".to_string())
        } else {
            None
        };
    }
    if let Some(suffix) = raw.strip_prefix("*.") {
        let suffix = suffix.trim().trim_end_matches('.').to_ascii_lowercase();
        return if suffix.is_empty() {
            None
        } else {
            Some(format!("*.{suffix}"))
        };
    }
    let parsed = if raw.contains("://") {
        Url::parse(raw).ok()?
    } else {
        Url::parse(&format!("http://{raw}")).ok()?
    };
    let host = parsed
        .host_str()?
        .trim()
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if host.is_empty() {
        None
    } else {
        Some(host)
    }
}

fn connect_allowed(host: &str, rules: &[String]) -> bool {
    if rules.is_empty() || rules.iter().any(|rule| rule == "*") {
        return true;
    }
    let host = host.trim_end_matches('.').to_ascii_lowercase();
    rules.iter().any(|rule| {
        if let Some(suffix) = rule.strip_prefix("*.") {
            host == suffix || host.ends_with(&format!(".{suffix}"))
        } else {
            host == *rule
        }
    })
}

fn is_public_address(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(addr) => {
            let o = addr.octets();
            !addr.is_private()
                && !addr.is_loopback()
                && !addr.is_link_local()
                && !addr.is_unspecified()
                && !addr.is_multicast()
                && !addr.is_broadcast()
                && !(o[0] == 100 && (64..=127).contains(&o[1]))
                && !(o[0] == 192 && o[1] == 0 && o[2] == 0)
                && !(o[0] == 198 && (18..=19).contains(&o[1]))
                && o[0] != 0
        }
        IpAddr::V6(addr) => {
            let s = addr.segments();
            !addr.is_loopback()
                && !addr.is_unspecified()
                && !addr.is_multicast()
                // fc00::/7 唯一本地地址
                && !(s[0] & 0xfe00 == 0xfc00)
                // fe80::/10 链路本地地址
                && !(s[0] & 0xffc0 == 0xfe80)
        }
    }
}

/// 解析并校验域名对应的全部 IP，返回已校验的地址。
/// 调用方必须把这些地址固定进 reqwest 的解析结果（resolve_to_addrs），
/// 否则校验通过后 DNS 重绑定仍可让实际连接落到内网地址。
fn public_socket_addrs(host: &str, port: u16) -> Result<Vec<SocketAddr>, String> {
    let host = host.trim().trim_end_matches('.');
    if host.is_empty() || host.eq_ignore_ascii_case("localhost") || host.ends_with(".localhost") {
        return Err("禁止访问内网或本机地址".to_string());
    }
    if let Ok(ip) = host.parse::<IpAddr>() {
        if !is_public_address(ip) {
            return Err("禁止访问内网或本机地址".to_string());
        }
        return Ok(vec![SocketAddr::new(ip, port)]);
    }
    let addresses: Vec<SocketAddr> = (host, port)
        .to_socket_addrs()
        .map_err(|err| format!("域名解析失败：{err}"))?
        .collect();
    if addresses.is_empty() || !addresses.iter().all(|addr| is_public_address(addr.ip())) {
        return Err("禁止访问内网或本机地址".to_string());
    }
    Ok(addresses)
}

fn redacted_header_names(headers: &HashMap<String, String>) -> Vec<String> {
    let mut names: Vec<String> = headers.keys().map(|key| key.to_ascii_lowercase()).collect();
    names.sort();
    names.dedup();
    names
}

fn validate_lx_target(url: &Url, connect: &[String]) -> Result<(String, Vec<SocketAddr>), String> {
    if !matches!(url.scheme(), "http" | "https") {
        return Err("仅支持 http/https 请求".to_string());
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("请求地址不能包含用户名或密码".to_string());
    }
    let host = url
        .host_str()
        .map(|value| value.trim_end_matches('.').to_ascii_lowercase())
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "请求地址缺少主机名".to_string())?;
    if !connect_allowed(&host, connect) {
        return Err(format!("音源未声明该域名访问权：{host}"));
    }
    // 固定地址时必须带上协议对应的端口：reqwest 只会替换端口为 0 的解析结果，
    // 若这里写成 80，HTTPS 请求会被连到 80 端口，握手直接失败
    let port = url
        .port_or_known_default()
        .ok_or_else(|| "请求地址缺少端口".to_string())?;
    let addrs =
        public_socket_addrs(&host, port).map_err(|_| format!("禁止访问内网或本机地址：{host}"))?;
    Ok((host, addrs))
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LxResponse {
    status_code: u16,
    status_message: String,
    headers: HashMap<String, String>,
    bytes: u64,
    body: String,
    raw: Vec<u8>,
}

pub(crate) fn trace_lx(line: &str) {
    const MAX_LOG_BYTES: u64 = 2 * 1024 * 1024;
    if let Ok(dir) = app_data_base() {
        use std::io::Write as _;
        let _ = std::fs::create_dir_all(&dir);
        let path = dir.join("lx-request.log");
        // 超过上限就轮转一份，避免长期运行把日志写成几百 MB
        if std::fs::metadata(&path)
            .map(|meta| meta.len() > MAX_LOG_BYTES)
            .unwrap_or(false)
        {
            let _ = std::fs::rename(&path, dir.join("lx-request.log.1"));
        }
        if let Ok(mut file) = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(path)
        {
            let _ = writeln!(file, "{}", line);
        }
    }
}

pub(crate) fn app_data_base() -> Result<std::path::PathBuf, String> {
    // 仅用于请求日志，按平台取各自的用户数据目录
    #[cfg(target_os = "macos")]
    {
        let home = std::env::var("HOME").map_err(|_| "无法获取用户目录".to_string())?;
        Ok(std::path::Path::new(&home).join("Library/Application Support/com.anymusic.desktop"))
    }
    #[cfg(target_os = "windows")]
    {
        let base = std::env::var("APPDATA")
            .or_else(|_| std::env::var("LOCALAPPDATA"))
            .map_err(|_| "无法获取用户数据目录".to_string())?;
        Ok(std::path::Path::new(&base).join("com.anymusic.desktop"))
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let home = std::env::var("HOME").map_err(|_| "无法获取用户目录".to_string())?;
        Ok(std::path::Path::new(&home).join(".local/share/com.anymusic.desktop"))
    }
}

#[tauri::command]
pub async fn lx_request(
    window: tauri::Window,
    state: State<'_, SourceState>,
    url: String,
    options: LxRequestOptions,
) -> Result<LxResponse, String> {
    ensure_sandbox(&window)?;
    // 音源脚本常省略 method，lx.js 默认给 'get'（与洛雪一致，小写）。
    // HTTP 方法按约定必须大写，否则 nginx 一类服务器会直接返回 400/403。
    let method_text = options.method.to_ascii_uppercase();
    let mut method = reqwest::Method::from_bytes(method_text.as_bytes())
        .map_err(|err| format!("不支持的请求方法：{err}"))?;
    // 与 bridge/lx.js 的 60 秒上限保持一致，避免误伤慢接口的音源
    let timeout_ms = options.timeout.clamp(1000, 60_000);
    let connect = state
        .active_connect
        .lock()
        .map_err(|_| "音源访问范围读取失败".to_string())?
        .clone();
    let active_hash = state
        .active_hash
        .lock()
        .map_err(|_| "音源状态读取失败".to_string())?
        .clone();

    let mut current_url = Url::parse(&url).map_err(|err| format!("请求地址不合法：{err}"))?;
    // 只记录方法、域名、header 名与脚本哈希；不记录 URL 查询串、header 值和响应体
    trace_lx(&format!(
        "REQ {} host={} headers={:?} hash={}",
        method_text,
        current_url.host_str().unwrap_or(""),
        redacted_header_names(&options.headers),
        active_hash
    ));

    let mut headers = reqwest::header::HeaderMap::new();
    for (name, value) in &options.headers {
        headers.insert(
            reqwest::header::HeaderName::from_bytes(name.as_bytes())
                .map_err(|err| err.to_string())?,
            reqwest::header::HeaderValue::from_str(value).map_err(|err| err.to_string())?,
        );
    }
    let mut body = options.body.clone();
    let mut current_host = current_url
        .host_str()
        .unwrap_or("")
        .trim_end_matches('.')
        .to_ascii_lowercase();
    let mut redirects = 0u32;

    // 重定向必须逐跳校验域名与 IP；校验通过的地址直接固定进 reqwest 的解析器，
    // 防止校验与实际连接之间发生 DNS 重绑定
    let response = loop {
        let (host, addrs) = validate_lx_target(&current_url, &connect)?;
        let build_client = |no_proxy: bool| -> Result<reqwest::Client, String> {
            let mut builder = reqwest::Client::builder()
                .timeout(Duration::from_millis(timeout_ms))
                .redirect(reqwest::redirect::Policy::none())
                .resolve_to_addrs(&host, &addrs);
            if no_proxy {
                builder = builder.no_proxy();
            }
            builder.build().map_err(|err| err.to_string())
        };
        let client = build_client(false)?;
        let direct_client = build_client(true)?;
        let mut request = client.request(method.clone(), current_url.clone());
        for (name, value) in &headers {
            request = request.header(name.clone(), value.clone());
        }
        if let Some(value) = &body {
            request = request.body(value.clone());
        }
        let response = match request.send().await {
            Ok(response) => response,
            Err(proxy_err) => {
                trace_lx(&format!("RETRY direct host={host} error={proxy_err}"));
                let mut retry = direct_client.request(method.clone(), current_url.clone());
                for (name, value) in &headers {
                    retry = retry.header(name.clone(), value.clone());
                }
                if let Some(value) = &body {
                    retry = retry.body(value.clone());
                }
                retry
                    .send()
                    .await
                    .map_err(|err| format!("请求失败（代理与直连均失败）：{err}"))?
            }
        };
        let status = response.status();
        if status.is_redirection() {
            let location = response
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|value| value.to_str().ok());
            if let Some(location) = location {
                redirects += 1;
                if redirects > 10 {
                    return Err("重定向次数过多".to_string());
                }
                current_url = current_url
                    .join(location)
                    .map_err(|err| format!("重定向地址不合法：{err}"))?;
                // 跨域重定向移除凭据头，避免 Cookie/Authorization 被带到另一个域名
                let next_host = current_url
                    .host_str()
                    .unwrap_or("")
                    .trim_end_matches('.')
                    .to_ascii_lowercase();
                if next_host != current_host {
                    headers.remove(reqwest::header::AUTHORIZATION);
                    headers.remove(reqwest::header::COOKIE);
                    headers.remove(reqwest::header::PROXY_AUTHORIZATION);
                    current_host = next_host;
                }
                if matches!(status.as_u16(), 301..=303)
                    && !matches!(method, reqwest::Method::GET | reqwest::Method::HEAD)
                {
                    method = reqwest::Method::GET;
                    body = None;
                }
                continue;
            }
        }
        break response;
    };

    let status_code = response.status().as_u16();
    let status_message = response
        .status()
        .canonical_reason()
        .unwrap_or_default()
        .to_string();
    let response_headers = response
        .headers()
        .iter()
        .map(|(name, value)| {
            (
                name.to_string(),
                value.to_str().unwrap_or_default().to_string(),
            )
        })
        .collect();
    let bytes = read_body_limited(response, 20 * 1024 * 1024).await?;
    let byte_count = bytes.len() as u64;
    let body_text = String::from_utf8_lossy(&bytes).to_string();
    trace_lx(&format!(
        "RESP host={} status={} bytes={}",
        current_host, status_code, byte_count
    ));

    Ok(LxResponse {
        status_code,
        status_message,
        headers: response_headers,
        bytes: byte_count,
        body: body_text,
        raw: bytes,
    })
}

#[tauri::command]
pub fn lx_inited(
    window: tauri::Window,
    state: State<'_, SourceState>,
    info: Value,
) -> Result<(), String> {
    ensure_sandbox(&window)?;
    *state.inited.lock().unwrap() = Some(info);
    Ok(())
}

#[tauri::command]
pub fn lx_update_alert(
    window: tauri::Window,
    app: tauri::AppHandle,
    state: State<'_, SourceState>,
    data: Value,
) -> Result<(), String> {
    ensure_sandbox(&window)?;
    // 洛雪契约：log 必填，超长截断；updateUrl 仅接受 http/https，非法则丢弃
    let log = data.get("log").and_then(Value::as_str).unwrap_or("").trim();
    if log.is_empty() {
        trace_lx("UPDATE_ALERT ignored: missing log");
        return Ok(());
    }
    let mut log = log.to_string();
    if log.chars().count() > 1024 {
        log = log.chars().take(1024).collect::<String>() + "...";
    }
    let update_url = data
        .get("updateUrl")
        .and_then(Value::as_str)
        .filter(|url| {
            url.len() <= 1024 && (url.starts_with("http://") || url.starts_with("https://"))
        })
        .unwrap_or("");
    trace_lx(&format!("UPDATE_ALERT log={log} url={update_url}"));
    let payload = json!({ "log": log, "updateUrl": update_url });
    // 音源常在初始化时即发出提示，此时前端监听可能尚未就绪，先缓存供前端启动后补取
    *state.last_update_alert.lock().unwrap() = Some(payload.clone());
    let _ = app.emit("source-update-alert", payload);
    Ok(())
}

#[tauri::command]
pub fn get_update_alert(
    window: tauri::Window,
    state: State<'_, SourceState>,
) -> Result<Option<Value>, String> {
    ensure_main(&window)?;
    Ok(state.last_update_alert.lock().unwrap().take())
}

#[tauri::command]
pub fn lx_error(
    window: tauri::Window,
    state: State<'_, SourceState>,
    message: String,
) -> Result<(), String> {
    ensure_sandbox(&window)?;
    *state.last_error.lock().unwrap() = Some(message);
    Ok(())
}

#[tauri::command]
pub fn get_source_error(
    window: tauri::Window,
    state: State<'_, SourceState>,
) -> Result<Option<String>, String> {
    ensure_main(&window)?;
    Ok(state.last_error.lock().unwrap().clone())
}

#[tauri::command]
pub fn get_source_info(
    window: tauri::Window,
    state: State<'_, SourceState>,
) -> Result<Option<Value>, String> {
    ensure_main(&window)?;
    Ok(state.inited.lock().unwrap().clone())
}

#[tauri::command]
pub fn get_saved_source(
    window: tauri::Window,
    app: tauri::AppHandle,
    state: State<'_, SourceState>,
) -> Result<Option<Value>, String> {
    ensure_main(&window)?;
    let active = state.active_id.lock().unwrap().clone();
    // 主动停用后不要退回第一个已启用音源
    if active.is_none() && read_active_source(&app).as_deref() == Some(ACTIVE_SOURCE_OFF) {
        return Ok(None);
    }
    let found = load_entries(&app)
        .into_iter()
        .find(|entry| match &active {
            Some(id) => entry.id == *id,
            None => entry.enabled,
        })
        .map(|entry| entry_meta(&entry));
    Ok(found)
}

fn eval_in_sandbox(app: &tauri::AppHandle, script: &str) -> Result<(), String> {
    // 音源脚本统一跑在主 WebView 的 Worker 里（见 src/sourceSandbox.js），
    // 这里通过事件把待执行脚本交给前端，再转交给 Worker
    app.emit("source://eval", script)
        .map_err(|err| err.to_string())
}

fn parse_script_meta(code: &str) -> Value {
    let mut meta = serde_json::Map::new();
    let mut connect = Vec::new();

    // 与洛雪原版一致：只识别脚本开头的 /* ... */ 注释块内的 @字段
    let trimmed = code.trim_start();
    if trimmed.starts_with("/*") {
        let end = trimmed.find("*/").unwrap_or(trimmed.len());
        let header = &trimmed[..end];
        // 原版 INFO_NAMES 的长度上限
        let limits: [(&str, usize); 5] = [
            ("name", 24),
            ("description", 36),
            ("author", 56),
            ("homepage", 1024),
            ("version", 36),
        ];
        for line in header.lines() {
            let line = line.trim();
            let Some(rest) = line.strip_prefix('*') else {
                continue;
            };
            let rest = rest.trim_start();
            let Some(after_at) = rest.strip_prefix('@') else {
                continue;
            };
            let mut parts = after_at.splitn(2, char::is_whitespace);
            let key = parts.next().unwrap_or("");
            let value = parts.next().unwrap_or("").trim();
            if value.is_empty() {
                continue;
            }
            if key == "connect" {
                if let Some(rule) = normalize_connect_rule(value) {
                    if !connect.contains(&rule) {
                        connect.push(rule);
                    }
                }
                continue;
            }
            for (field, limit) in &limits {
                if key == *field {
                    let truncated: String = if value.chars().count() > *limit {
                        value.chars().take(*limit).chain("...".chars()).collect()
                    } else {
                        value.to_string()
                    };
                    meta.insert(field.to_string(), json!(truncated));
                    break;
                }
            }
        }
    }

    meta.insert("connect".to_string(), json!(connect));
    meta.insert("codeHash".to_string(), json!(code_hash(code)));
    meta.insert("rawScript".to_string(), json!(code.trim()));
    Value::Object(meta)
}

#[tauri::command]
pub fn inspect_source(window: tauri::Window, code: String) -> Result<Value, String> {
    ensure_main(&window)?;
    Ok(parse_script_meta(&code))
}

fn eval_source(app: &tauri::AppHandle, code: &str) -> Result<(), String> {
    let meta = parse_script_meta(code);
    let setup = format!(
        "if (window.lx) Object.assign(window.lx.currentScriptInfo, {});",
        meta
    );
    eval_in_sandbox(app, &setup)?;
    // 用函数作用域包裹脚本：沙箱是复用的，若多个源都用 const 声明 EVENT_NAMES 等
    // 同名变量，直接在全局 eval 会报 "Identifier has already been declared"
    let wrapped = format!("(function () {{\n{code}\n}})();");
    eval_in_sandbox(app, &wrapped)
}

fn sources_file(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    let dir = app.path().app_data_dir().map_err(|err| err.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|err| err.to_string())?;
    Ok(dir.join("sources.json"))
}

// active-source.txt 写入该标记表示用户主动停用了音源，重启后不再自动启用
const ACTIVE_SOURCE_OFF: &str = "-";

fn active_source_file(app: &tauri::AppHandle) -> Option<std::path::PathBuf> {
    app.path()
        .app_data_dir()
        .ok()
        .map(|dir| dir.join("active-source.txt"))
}

fn write_active_source(app: &tauri::AppHandle, value: &str) {
    let Some(path) = active_source_file(app) else {
        return;
    };
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    let _ = std::fs::write(path, value);
}

// 记住用户选中的音源，重启后继续使用，而不是总回到第一个已启用音源
fn save_active_source(app: &tauri::AppHandle, id: Option<&str>) {
    write_active_source(app, id.unwrap_or(""));
}

fn read_active_source(app: &tauri::AppHandle) -> Option<String> {
    let text = std::fs::read_to_string(active_source_file(app)?).ok()?;
    let id = text.trim();
    if id.is_empty() {
        None
    } else {
        Some(id.to_string())
    }
}

fn save_entries(app: &tauri::AppHandle, entries: &[SourceEntry]) -> Result<(), String> {
    let path = sources_file(app)?;
    let text = serde_json::to_string_pretty(entries).map_err(|err| err.to_string())?;
    // 原子写入：先写临时文件再重命名，避免编译重启等中断导致 sources.json 写一半损坏
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, text).map_err(|err| err.to_string())?;
    std::fs::rename(&tmp, &path).map_err(|err| err.to_string())
}

fn load_entries(app: &tauri::AppHandle) -> Vec<SourceEntry> {
    let Ok(path) = sources_file(app) else {
        return Vec::new();
    };
    let Ok(text) = std::fs::read_to_string(path) else {
        return Vec::new();
    };
    let mut entries = serde_json::from_str::<Vec<SourceEntry>>(&text).unwrap_or_default();
    // 老版本 sources.json 没有哈希：按当前代码即时补齐，不回写文件，保持兼容
    for entry in &mut entries {
        if entry.code_hash.is_empty() {
            entry.code_hash = code_hash(&entry.code);
        }
    }
    entries
}

fn api_list(app: &tauri::AppHandle) -> Vec<Value> {
    load_entries(app).iter().map(entry_meta).collect()
}

fn reset_sandbox(app: &tauri::AppHandle) -> Result<(), String> {
    eval_in_sandbox(app, "if (window.__lxReset) window.__lxReset()")
}

fn activate_source(
    app: &tauri::AppHandle,
    state: &State<'_, SourceState>,
    entry: &SourceEntry,
) -> Result<Value, String> {
    *state.inited.lock().unwrap() = None;
    *state.last_error.lock().unwrap() = None;
    *state.last_update_alert.lock().unwrap() = None;
    state.waiters.lock().unwrap().clear();
    // 先清掉可能残留的待执行脚本，防止已停用/删除的音源在沙箱就绪后被意外执行
    *state.pending_code.lock().unwrap() = None;
    let previous_id = state.active_id.lock().unwrap().clone();
    let previous_connect = state.active_connect.lock().unwrap().clone();
    let previous_hash = state.active_hash.lock().unwrap().clone();
    let previous_saved = read_active_source(app);
    let rollback = || {
        *state.active_id.lock().unwrap() = previous_id.clone();
        *state.active_connect.lock().unwrap() = previous_connect.clone();
        *state.active_hash.lock().unwrap() = previous_hash.clone();
        save_active_source(app, previous_saved.as_deref());
    };
    *state.active_id.lock().unwrap() = Some(entry.id.clone());
    *state.active_connect.lock().unwrap() = entry.connect.clone();
    *state.active_hash.lock().unwrap() = entry.code_hash.clone();
    save_active_source(app, Some(&entry.id));
    if let Err(err) = reset_sandbox(app) {
        rollback();
        return Err(err);
    }
    if state.ready.load(Ordering::SeqCst) {
        // 执行失败必须回滚激活状态，否则界面显示已启用但沙箱里没有 handler
        if let Err(err) = eval_source(app, &entry.code) {
            rollback();
            return Err(err);
        }
    } else {
        *state.pending_code.lock().unwrap() = Some((entry.id.clone(), entry.code.clone()));
    }
    Ok(entry_meta(entry))
}

fn import_api_inner(
    app: &tauri::AppHandle,
    _state: &State<'_, SourceState>,
    code: &str,
    name: Option<String>,
    source_url: Option<String>,
) -> Result<SourceEntry, String> {
    let meta = parse_script_meta(code);
    let mut entries = load_entries(app);
    let url = normalize_source_url(source_url.clone());
    // 同一个脚本重复导入时不新增条目；如果这次带了在线地址，顺手补上，供后续检查更新
    if let Some(index) = entries
        .iter()
        .position(|item| item.code.trim() == code.trim())
    {
        if !url.is_empty() && entries[index].source_url != url {
            entries[index].source_url = url;
            let entry = entries[index].clone();
            save_entries(app, &entries)?;
            return Ok(entry);
        }
        return Err(format!(
            "导入失败，脚本内容与已有的源「{}」相同",
            entries[index].name
        ));
    }
    let from_meta = meta
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    // 洛雪原版以脚本头 @name 为准，文件名/URL 末段仅作兜底
    let source_name = if !from_meta.is_empty() {
        from_meta
    } else {
        name.unwrap_or_else(|| "source".to_string())
    };
    let field = |key: &str| -> String {
        meta.get(key)
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string()
    };
    // 基于已有条目取最大序号 +1，避免重启后 seq 归零导致 id 与已有源重复
    let mut next_id = entries
        .iter()
        .filter_map(|item| item.id.strip_prefix("user_api_"))
        .filter_map(|num| num.parse::<u64>().ok())
        .max()
        .unwrap_or(0)
        + 1;
    while entries
        .iter()
        .any(|item| item.id == format!("user_api_{next_id}"))
    {
        next_id += 1;
    }
    let entry = SourceEntry {
        id: format!("user_api_{next_id}"),
        name: source_name,
        version: field("version"),
        author: field("author"),
        description: field("description"),
        homepage: field("homepage"),
        connect: meta
            .get("connect")
            .and_then(Value::as_array)
            .map(|list| {
                list.iter()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default(),
        code_hash: meta
            .get("codeHash")
            .and_then(Value::as_str)
            .unwrap_or(&code_hash(code))
            .to_string(),
        source_url: source_url
            .map(|url| url.trim().to_string())
            .filter(|url| {
                url.len() <= 1024 && (url.starts_with("http://") || url.starts_with("https://"))
            })
            .unwrap_or_default(),
        code: code.trim().to_string(),
        enabled: true,
    };
    entries.push(entry.clone());
    save_entries(app, &entries)?;
    Ok(entry)
}

#[tauri::command]
pub fn lx_ready(
    window: tauri::Window,
    app: tauri::AppHandle,
    state: State<'_, SourceState>,
) -> Result<(), String> {
    ensure_sandbox(&window)?;
    state.ready.store(true, Ordering::SeqCst);
    let pending = state.pending_code.lock().unwrap().take();
    if let Some((id, code)) = pending {
        // 沙箱就绪前用户可能已停用或删除该音源，取用时必须复核
        let active = state.active_id.lock().unwrap().clone();
        if active.as_deref() == Some(id.as_str()) {
            eval_source(&app, &code)?;
        }
    } else {
        // 优先恢复上次选中的音源；它被删除或禁用时再退回第一个已启用音源
        let entries = load_entries(&app);
        let saved = read_active_source(&app);
        // 用户主动停用时不自动启用任何音源
        if saved.as_deref() == Some(ACTIVE_SOURCE_OFF) {
            return Ok(());
        }
        let entry = saved
            .and_then(|id| {
                entries
                    .iter()
                    .find(|item| item.enabled && item.id == id)
                    .cloned()
            })
            .or_else(|| entries.iter().find(|item| item.enabled).cloned());
        if let Some(entry) = entry {
            *state.active_id.lock().unwrap() = Some(entry.id.clone());
            *state.active_connect.lock().unwrap() = entry.connect.clone();
            *state.active_hash.lock().unwrap() = entry.code_hash.clone();
            eval_source(&app, &entry.code)?;
        }
    }
    Ok(())
}

#[tauri::command]
pub fn get_api_list(window: tauri::Window, app: tauri::AppHandle) -> Result<Vec<Value>, String> {
    ensure_main(&window)?;
    Ok(api_list(&app))
}

/// 前端重建音源 Worker 前调用：把沙箱标记为未就绪，
/// 之后的 set_api 会写入 pending_code，等新 Worker 的 lx_ready 再执行，
/// 避免脚本死循环把旧 Worker 卡死后无法恢复。
#[tauri::command]
pub fn lx_sandbox_restarting(
    window: tauri::Window,
    state: State<'_, SourceState>,
) -> Result<(), String> {
    ensure_sandbox(&window)?;
    state.ready.store(false, Ordering::SeqCst);
    state.waiters.lock().unwrap().clear();
    Ok(())
}

#[tauri::command]
pub fn import_api(
    app: tauri::AppHandle,
    window: tauri::Window,
    state: State<'_, SourceState>,
    code: String,
    name: Option<String>,
    source_url: Option<String>,
) -> Result<Value, String> {
    ensure_main(&window)?;
    let api_info = import_api_inner(&app, &state, &code, name, source_url)?;
    Ok(json!({
        "apiInfo": entry_meta(&api_info),
        "apiList": api_list(&app),
    }))
}

/// 用同一 id 替换已保存的脚本内容，保留启用状态和导入地址。
/// 不在这里执行新脚本：当前音源需要重启或重新切换后才会加载新代码。
#[tauri::command]
pub fn update_api(
    app: tauri::AppHandle,
    window: tauri::Window,
    id: String,
    code: String,
) -> Result<Value, String> {
    ensure_main(&window)?;
    let mut entries = load_entries(&app);
    let index = entries
        .iter()
        .position(|item| item.id == id)
        .ok_or_else(|| "音源不存在".to_string())?;
    let old = entries[index].clone();
    let meta = parse_script_meta(&code);
    let field = |key: &str| -> String {
        meta.get(key)
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string()
    };
    let name = {
        let value = field("name");
        if value.is_empty() {
            old.name.clone()
        } else {
            value
        }
    };
    let updated = SourceEntry {
        id: old.id.clone(),
        name,
        version: field("version"),
        author: field("author"),
        description: field("description"),
        homepage: field("homepage"),
        connect: meta
            .get("connect")
            .and_then(Value::as_array)
            .map(|list| {
                list.iter()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default(),
        code_hash: meta
            .get("codeHash")
            .and_then(Value::as_str)
            .unwrap_or(&code_hash(&code))
            .to_string(),
        source_url: old.source_url.clone(),
        code: code.trim().to_string(),
        enabled: old.enabled,
    };
    entries[index] = updated.clone();
    save_entries(&app, &entries)?;
    Ok(json!({
        "apiInfo": entry_meta(&updated),
        "apiList": api_list(&app),
    }))
}

#[tauri::command]
pub fn remove_api(
    app: tauri::AppHandle,
    window: tauri::Window,
    state: State<'_, SourceState>,
    ids: Vec<String>,
) -> Result<Vec<Value>, String> {
    ensure_main(&window)?;
    let current = load_entries(&app);
    // 护栏：删除的 id 必须都真实存在于当前列表，否则说明读取异常，拒绝写盘清空数据
    if !ids
        .iter()
        .all(|id| current.iter().any(|item| item.id == *id))
    {
        return Err("音源数据读取异常，已取消删除以保护已有音源".to_string());
    }
    let entries: Vec<SourceEntry> = current
        .into_iter()
        .filter(|item| !ids.contains(&item.id))
        .collect();
    save_entries(&app, &entries)?;
    let active = state.active_id.lock().unwrap().clone();
    if active.map(|id| ids.contains(&id)).unwrap_or(false) {
        *state.active_id.lock().unwrap() = None;
        *state.active_connect.lock().unwrap() = Vec::new();
        *state.active_hash.lock().unwrap() = String::new();
        *state.pending_code.lock().unwrap() = None;
        save_active_source(&app, None);
        *state.inited.lock().unwrap() = None;
        *state.last_error.lock().unwrap() = None;
        *state.last_update_alert.lock().unwrap() = None;
        state.waiters.lock().unwrap().clear();
        reset_sandbox(&app)?;
    }
    Ok(entries.iter().map(entry_meta).collect())
}

#[tauri::command]
pub fn set_api(
    app: tauri::AppHandle,
    window: tauri::Window,
    state: State<'_, SourceState>,
    id: String,
) -> Result<Value, String> {
    ensure_main(&window)?;
    let entry = load_entries(&app)
        .into_iter()
        .find(|item| item.id == id)
        .ok_or_else(|| "音源不存在".to_string())?;
    activate_source(&app, &state, &entry)
}

/// 停用当前音源：保留已导入的脚本，只清空激活状态，并记住“主动停用”
#[tauri::command]
pub fn deactivate_api(
    app: tauri::AppHandle,
    window: tauri::Window,
    state: State<'_, SourceState>,
) -> Result<(), String> {
    ensure_main(&window)?;
    *state.active_id.lock().unwrap() = None;
    *state.active_connect.lock().unwrap() = Vec::new();
    *state.active_hash.lock().unwrap() = String::new();
    *state.pending_code.lock().unwrap() = None;
    write_active_source(&app, ACTIVE_SOURCE_OFF);
    *state.inited.lock().unwrap() = None;
    *state.last_error.lock().unwrap() = None;
    *state.last_update_alert.lock().unwrap() = None;
    state.waiters.lock().unwrap().clear();
    reset_sandbox(&app)?;
    Ok(())
}

#[tauri::command]
pub fn lx_result(
    window: tauri::Window,
    state: State<'_, SourceState>,
    key: String,
    result: Value,
) -> Result<(), String> {
    ensure_sandbox(&window)?;
    if let Some(sender) = state.waiters.lock().unwrap().remove(&key) {
        let _ = sender.send(result);
    }
    Ok(())
}

fn source_result_data(result: &Value) -> Option<&Value> {
    result
        .get("data")
        .or_else(|| result.get("result").and_then(|value| value.get("data")))
}

fn url_from_data(data: &Value) -> Option<&str> {
    if let Some(url) = data.as_str() {
        return Some(url);
    }
    for key in ["url", "pic", "cover"] {
        if let Some(url) = data.get(key).and_then(Value::as_str) {
            return Some(url);
        }
    }
    None
}

fn lyric_from_data(data: &Value) -> Option<&str> {
    if let Some(lyric) = data.as_str() {
        return Some(lyric);
    }
    data.get("lyric").and_then(Value::as_str)
}

pub(crate) fn validate_source_result(action: &str, result: &Value) -> Result<(), String> {
    if let Some(message) = result.get("error").and_then(Value::as_str) {
        return Err(message.to_string());
    }
    let data = source_result_data(result).ok_or_else(|| "音源返回结果格式不正确".to_string())?;
    match action {
        "musicUrl" | "pic" => {
            let url = url_from_data(data).ok_or_else(|| "音源未返回链接".to_string())?;
            if url.len() > 2048 || !(url.starts_with("http://") || url.starts_with("https://")) {
                return Err("音源返回的链接不合法".to_string());
            }
        }
        "lyric" => {
            let lyric = lyric_from_data(data).ok_or_else(|| "音源未返回歌词".to_string())?;
            if lyric.len() > 51200 {
                return Err("歌词内容过长".to_string());
            }
        }
        _ => {}
    }
    Ok(())
}

#[tauri::command]
pub async fn source_request(
    app: tauri::AppHandle,
    window: tauri::Window,
    state: State<'_, SourceState>,
    action: String,
    info: Value,
) -> Result<Value, String> {
    ensure_main(&window)?;
    if !state.ready.load(Ordering::SeqCst) {
        return Err("沙箱尚未就绪".to_string());
    }
    if state.active_id.lock().unwrap().is_none() {
        return Err("未启用任何音源".to_string());
    }

    let source = info
        .get("musicInfo")
        .and_then(|value| value.get("source"))
        .or_else(|| info.get("source"))
        .and_then(Value::as_str)
        .unwrap_or("kw")
        .to_string();

    let key = format!("r{}", state.seq.fetch_add(1, Ordering::SeqCst));
    let (sender, receiver) = oneshot::channel();
    state.waiters.lock().unwrap().insert(key.clone(), sender);

    let script = format!(
        "window.__lxDispatch({}, {}, {}, {})",
        json!(key),
        json!(source),
        json!(action),
        info
    );
    if let Err(err) = eval_in_sandbox(&app, &script) {
        state.waiters.lock().unwrap().remove(&key);
        return Err(err);
    }

    match tokio::time::timeout(Duration::from_secs(20), receiver).await {
        Ok(Ok(result)) => {
            validate_source_result(&action, &result)?;
            Ok(result)
        }
        Ok(Err(_)) => Err("沙箱回传通道已关闭".to_string()),
        Err(_) => {
            state.waiters.lock().unwrap().remove(&key);
            Err("音源处理超时（20 秒）".to_string())
        }
    }
}

#[tauri::command]
pub fn lx_zlib(window: tauri::Window, op: String, data: String) -> Result<String, String> {
    ensure_sandbox(&window)?;
    let bytes = BASE64.decode(data).map_err(|err| err.to_string())?;
    if op == "inflate" {
        const MAX_OUTPUT: usize = 20 * 1024 * 1024;
        let decoder = ZlibDecoder::new(&bytes[..]);
        let mut output = Vec::new();
        decoder
            .take(MAX_OUTPUT as u64 + 1)
            .read_to_end(&mut output)
            .map_err(|err| err.to_string())?;
        if output.len() > MAX_OUTPUT {
            return Err("解压结果过大".to_string());
        }
        Ok(BASE64.encode(output))
    } else if op == "deflate" {
        let mut encoder = ZlibEncoder::new(Vec::new(), Compression::default());
        encoder.write_all(&bytes).map_err(|err| err.to_string())?;
        let output = encoder.finish().map_err(|err| err.to_string())?;
        Ok(BASE64.encode(output))
    } else {
        Err(format!("不支持的 zlib 操作：{op}"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

    #[test]
    fn connect_rules_normalize_and_match() {
        assert_eq!(
            normalize_connect_rule("https://music.163.com/api"),
            Some("music.163.com".to_string())
        );
        assert_eq!(
            normalize_connect_rule("*.kuwo.cn"),
            Some("*.kuwo.cn".to_string())
        );
        assert_eq!(normalize_connect_rule("*"), Some("*".to_string()));

        let rules = vec!["music.163.com".to_string(), "*.kuwo.cn".to_string()];
        assert!(connect_allowed("music.163.com", &rules));
        assert!(!connect_allowed("fake-music.163.com", &rules));
        assert!(connect_allowed("api.kuwo.cn", &rules));
        assert!(connect_allowed("kuwo.cn", &rules));
        assert!(!connect_allowed("kuwo.cn.evil.com", &rules));
    }

    #[test]
    fn source_url_only_accepts_http() {
        assert_eq!(
            normalize_source_url(Some(" https://a.com/source.js ".to_string())),
            "https://a.com/source.js"
        );
        assert_eq!(
            normalize_source_url(Some("http://a.com/source.js".to_string())),
            "http://a.com/source.js"
        );
        assert_eq!(normalize_source_url(Some("ftp://a.com/x".to_string())), "");
        assert_eq!(normalize_source_url(None), "");
        assert_eq!(
            normalize_source_url(Some(format!("https://a.com/{}", "x".repeat(1100)))),
            ""
        );
    }

    #[test]
    fn private_addresses_are_rejected() {
        assert!(!is_public_address(IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1))));
        assert!(!is_public_address(IpAddr::V4(Ipv4Addr::new(
            192, 168, 1, 1
        ))));
        assert!(!is_public_address(IpAddr::V4(Ipv4Addr::new(
            169, 254, 169, 254
        ))));
        assert!(!is_public_address(IpAddr::V4(Ipv4Addr::new(100, 64, 0, 1))));
        assert!(!is_public_address(IpAddr::V6(Ipv6Addr::LOCALHOST)));
        assert!(is_public_address(IpAddr::V4(Ipv4Addr::new(
            114, 114, 114, 114
        ))));
    }

    #[test]
    fn pinned_address_keeps_scheme_port() {
        // 固定解析结果时必须带协议端口，否则 HTTPS 会被连到 80 端口
        let url = Url::parse("https://114.114.114.114/a").unwrap();
        let (host, addrs) = validate_lx_target(&url, &[]).unwrap();
        assert_eq!(host, "114.114.114.114");
        assert_eq!(addrs[0].port(), 443);

        let url = Url::parse("http://114.114.114.114:8080/a").unwrap();
        let (_, addrs) = validate_lx_target(&url, &[]).unwrap();
        assert_eq!(addrs[0].port(), 8080);
    }

    #[test]
    fn script_meta_exposes_connect_and_hash() {
        let code = "/*\n * @name 测试源\n * @connect https://music.163.com\n * @connect *.kuwo.cn\n */\nlx.on('request', () => {})";
        let meta = parse_script_meta(code);
        let connect = meta.get("connect").and_then(Value::as_array).unwrap();
        assert_eq!(connect.len(), 2);
        assert_eq!(
            meta.get("codeHash").and_then(Value::as_str).unwrap().len(),
            64
        );
    }
}
