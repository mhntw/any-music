use serde_json::{json, Value};
use std::time::Duration;
use tauri::Manager;

use crate::{ensure_main, read_body_limited};

// ── WebDAV 云同步（坚果云等）─────────────────────────────
// 返回（备份文件地址，所在目录地址）
fn webdav_urls(base: &str) -> Result<(String, String), String> {
    let base = base.trim();
    if base.is_empty() {
        return Err("请填写 WebDAV 地址".to_string());
    }
    if !base.starts_with("http://") && !base.starts_with("https://") {
        return Err("地址需要以 http:// 或 https:// 开头".to_string());
    }
    // 从聊天/文档里复制地址时容易带出反引号，会被当成文件夹名的一部分
    if base.contains('`') {
        return Err("地址里包含了反引号（`），请删除后重试".to_string());
    }
    // 允许直接填写完整的备份文件地址
    if base.to_ascii_lowercase().ends_with(".json") {
        let pos = base
            .rfind('/')
            .ok_or_else(|| "地址格式不正确".to_string())?;
        return Ok((base.to_string(), base[..=pos].to_string()));
    }
    let dir = if base.ends_with('/') {
        base.to_string()
    } else {
        format!("{base}/")
    };
    // 备份文件名保留 any-music 前缀：改应用名后仍沿用，云端已有的旧备份才能继续被找到
    Ok((format!("{dir}any-music-backup.json"), dir))
}

fn webdav_file_url(base: &str) -> Result<String, String> {
    webdav_urls(base).map(|(file, _)| file)
}

fn webdav_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .user_agent("Some Music")
        // 不跟随重定向，避免被跳到登录页后把 HTML 当成“成功”
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|err| format!("初始化网络客户端失败：{err}"))
}

fn webdav_error(status: reqwest::StatusCode) -> String {
    match status.as_u16() {
        401 | 403 => "认证失败，请检查账号和应用密码".to_string(),
        404 => "云端目录或备份文件不存在，请确认文件夹已创建、地址正确".to_string(),
        409 => "云端目录不存在，请先在坚果云里创建对应文件夹".to_string(),
        301 | 302 | 303 | 307 | 308 => {
            "地址发生重定向，请检查地址（可能需要使用 https 或正确路径）".to_string()
        }
        code => format!("WebDAV 请求失败（HTTP {code}）"),
    }
}

fn webdav_upload_error(status: reqwest::StatusCode, file_url: &str) -> String {
    match status.as_u16() {
        401 | 403 => "认证失败或无写入权限，请检查账号和应用密码".to_string(),
        404 => format!(
            "上传失败：目标文件夹不存在或不可写（{file_url}）。请先在坚果云里创建该文件夹，并把地址填到该文件夹。"
        ),
        409 => format!(
            "上传失败：目标文件夹不存在（{file_url}）。请先在坚果云里创建该文件夹。"
        ),
        301 | 302 | 303 | 307 | 308 => {
            format!("上传失败：地址发生重定向（{file_url}），请检查地址是否完整")
        }
        code => format!("上传失败（HTTP {code}）"),
    }
}

#[tauri::command]
pub async fn webdav_test(
    window: tauri::Window,
    url: String,
    username: String,
    password: String,
) -> Result<String, String> {
    ensure_main(&window)?;
    let (_, dir_url) = webdav_urls(&url)?;
    let client = webdav_client()?;
    let method =
        reqwest::Method::from_bytes(b"PROPFIND").map_err(|_| "无法构造请求".to_string())?;
    let body = r#"<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:displayname/><d:resourcetype/></d:prop></d:propfind>"#;
    let response = client
        .request(method, &dir_url)
        .basic_auth(username, Some(password))
        .header("Depth", "1")
        .header(
            reqwest::header::CONTENT_TYPE,
            "application/xml; charset=utf-8",
        )
        .body(body)
        .send()
        .await
        .map_err(|err| format!("连接失败：{err}"))?;
    match response.status().as_u16() {
        200 | 207 => {
            let bytes = read_body_limited(response, 10_000_000).await?;
            let text = String::from_utf8_lossy(&bytes).to_ascii_lowercase();
            if text.contains("any-music-backup.json") {
                Ok("连接成功，云端已有备份".to_string())
            } else {
                Ok("连接成功，文件夹可访问（暂无备份文件）".to_string())
            }
        }
        404 => Err("目录不存在，请先在坚果云里创建该文件夹，再把地址填到该文件夹".to_string()),
        401 | 403 => Err("认证失败，请检查账号和应用密码".to_string()),
        code => Err(format!("连接异常（HTTP {code}）")),
    }
}

// 上传后把文件读回来确认，防止“服务端返回成功但实际没写入”（例如被重定向到登录页）
async fn webdav_verify(
    client: &reqwest::Client,
    file_url: &str,
    username: &str,
    password: &str,
) -> Result<(), String> {
    let response = client
        .get(file_url)
        .basic_auth(username, Some(password))
        .send()
        .await
        .map_err(|err| format!("上传后校验失败：{err}"))?;
    if !response.status().is_success() {
        return Err(format!(
            "上传后校验失败（HTTP {}）：云端没有读到 {file_url}",
            response.status().as_u16()
        ));
    }
    let bytes = read_body_limited(response, 10_000_000).await?;
    let text = String::from_utf8(bytes)
        .map_err(|_| "上传后校验失败：云端返回的不是有效文本".to_string())?;
    let parsed: Value = serde_json::from_str(&text)
        .map_err(|_| "上传后校验失败：云端返回的不是有效备份内容".to_string())?;
    let marker = parsed.get("app").and_then(Value::as_str);
    if marker != Some("any-music") {
        return Err("上传后校验失败：云端内容不是 Some Music 备份".to_string());
    }
    Ok(())
}

async fn webdav_put(
    client: &reqwest::Client,
    file_url: &str,
    username: &str,
    password: &str,
    data: &str,
) -> Result<reqwest::Response, String> {
    client
        .put(file_url)
        .basic_auth(username, Some(password))
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .body(data.to_string())
        .send()
        .await
        .map_err(|err| format!("上传失败：{err}"))
}

#[tauri::command]
pub async fn webdav_upload(
    window: tauri::Window,
    url: String,
    username: String,
    password: String,
    data: String,
) -> Result<String, String> {
    ensure_main(&window)?;
    let file_url = webdav_file_url(&url)?;
    let client = webdav_client()?;
    let response = webdav_put(&client, &file_url, &username, &password, &data).await?;
    if response.status().is_success() {
        webdav_verify(&client, &file_url, &username, &password).await?;
        return Ok(file_url);
    }
    Err(webdav_upload_error(response.status(), &file_url))
}

#[tauri::command]
pub async fn webdav_download(
    window: tauri::Window,
    url: String,
    username: String,
    password: String,
) -> Result<String, String> {
    ensure_main(&window)?;
    let file_url = webdav_file_url(&url)?;
    let response = webdav_client()?
        .get(&file_url)
        .basic_auth(username, Some(password))
        .send()
        .await
        .map_err(|err| format!("下载失败：{err}"))?;
    if response.status().is_success() {
        let bytes = read_body_limited(response, 10_000_000).await?;
        String::from_utf8(bytes).map_err(|err| format!("备份内容不是有效文本：{err}"))
    } else {
        Err(webdav_error(response.status()))
    }
}

fn sync_config_file(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    let dir = app.path().app_data_dir().map_err(|err| err.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|err| err.to_string())?;
    Ok(dir.join("sync-config.json"))
}

#[tauri::command]
pub fn get_sync_config(app: tauri::AppHandle, window: tauri::Window) -> Result<Value, String> {
    ensure_main(&window)?;
    let path = sync_config_file(&app)?;
    let Ok(text) = std::fs::read_to_string(path) else {
        return Ok(json!({ "folder": "any", "username": "", "password": "" }));
    };
    serde_json::from_str(&text).map_err(|err| format!("读取同步配置失败：{err}"))
}

#[tauri::command]
pub fn save_sync_config(
    app: tauri::AppHandle,
    window: tauri::Window,
    folder: String,
    username: String,
    password: String,
) -> Result<(), String> {
    ensure_main(&window)?;
    let path = sync_config_file(&app)?;
    let text = serde_json::to_string(&json!({
        "folder": folder,
        "username": username,
        "password": password,
    }))
    .map_err(|err| err.to_string())?;
    std::fs::write(&path, text).map_err(|err| format!("保存同步配置失败：{err}"))?;
    // 仅当前用户可读写，避免同机其他账号读取
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
    }
    Ok(())
}
