use serde_json::json;
use std::collections::HashSet;
use std::io::Write;
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{Emitter, Manager, State};

use crate::{ensure_main, http_client};

// 清洗文件名并拆分主名/扩展名，非法字符替换为下划线
fn split_file_name(raw: &str) -> (String, String) {
    let safe: String = raw
        .trim()
        .chars()
        .map(|ch| {
            if matches!(ch, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') {
                '_'
            } else {
                ch
            }
        })
        .collect();
    if safe.is_empty() {
        return ("未命名歌曲".to_string(), ".mp3".to_string());
    }
    match safe.rsplit_once('.') {
        Some((stem, ext)) if !stem.is_empty() && !ext.is_empty() => {
            (stem.to_string(), format!(".{ext}"))
        }
        _ => (safe, ".mp3".to_string()),
    }
}

// 正在下载的任务取消标记，key 为本次下载的 taskId（每次重试都会换新）
#[derive(Default)]
pub(crate) struct DownloadCancelState {
    tasks: Mutex<HashSet<String>>,
}

/// 下载任务结束时自动移除取消标记，保证任何返回路径都不会残留 taskId
struct CancelTaskGuard<'a> {
    tasks: &'a Mutex<HashSet<String>>,
    task_id: String,
}

impl Drop for CancelTaskGuard<'_> {
    fn drop(&mut self) {
        if let Ok(mut tasks) = self.tasks.lock() {
            tasks.remove(&self.task_id);
        }
    }
}

#[tauri::command]
pub fn cancel_download(
    window: tauri::Window,
    task_id: String,
    state: State<'_, DownloadCancelState>,
) -> Result<(), String> {
    ensure_main(&window)?;
    let mut tasks = state.tasks.lock().map_err(|_| "取消下载失败".to_string())?;
    // 取消尚未开始的任务时没有对应的下载流程来清理，限制集合规模避免无限增长
    if tasks.len() > 256 {
        tasks.clear();
    }
    tasks.insert(task_id);
    Ok(())
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn download_music(
    app: tauri::AppHandle,
    window: tauri::Window,
    state: State<'_, DownloadCancelState>,
    task_id: String,
    url: String,
    file_name: String,
    dir: Option<String>,
    cover_url: Option<String>,
    lyric: Option<String>,
    title: Option<String>,
    artist: Option<String>,
    album: Option<String>,
) -> Result<String, String> {
    ensure_main(&window)?;
    // 这里不能把 task_id 写进取消集合：集合里的条目表示“已请求取消”，
    // 写入后下载循环会立刻判定为已取消，导致任务刚创建就被自动取消。
    let _cancel_guard = CancelTaskGuard {
        tasks: &state.tasks,
        task_id: task_id.clone(),
    };
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return Err("下载地址不合法".to_string());
    }

    let dir = match dir {
        Some(path) if !path.trim().is_empty() => std::path::PathBuf::from(path.trim()),
        _ => {
            // 使用系统音乐目录，macOS / Windows 都能拿到正确位置
            let base = app
                .path()
                .audio_dir()
                .or_else(|_| app.path().home_dir())
                .map_err(|err| format!("无法获取音乐目录：{err}"))?;
            base.join("Some Music")
        }
    };
    std::fs::create_dir_all(&dir).map_err(|err| format!("创建下载目录失败：{err}"))?;

    let (stem, ext) = split_file_name(&file_name);

    let client = http_client(300)?;
    let mut response = client
        .get(&url)
        .send()
        .await
        .map_err(|err| format!("下载请求失败：{err}"))?;
    if !response.status().is_success() {
        return Err(format!("下载失败：HTTP {}", response.status().as_u16()));
    }

    let total = response.content_length().unwrap_or(0);
    // 用 create_new 原子占用文件名，避免并发下载同名歌曲互相覆盖
    let mut path = dir.join(format!("{stem}{ext}"));
    let mut index = 1;
    let mut file = loop {
        match std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
        {
            Ok(file) => break file,
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
                path = dir.join(format!("{stem} ({index}){ext}"));
                index += 1;
            }
            Err(err) => return Err(format!("创建文件失败：{err}")),
        }
    };
    let mut received: u64 = 0;
    let mut last_progress_at = Instant::now();
    let mut failure: Option<String> = None;
    let is_cancelled = || {
        state
            .tasks
            .lock()
            .map(|tasks| tasks.contains(&task_id))
            .unwrap_or(false)
    };
    loop {
        if is_cancelled() {
            failure = Some("已取消".to_string());
            break;
        }
        // chunk() 可能长时间阻塞（服务端 stalled），用短周期轮询让取消能及时生效
        let chunk = tokio::select! {
            result = response.chunk() => result,
            _ = tokio::time::sleep(Duration::from_millis(200)) => {
                if is_cancelled() {
                    failure = Some("已取消".to_string());
                    break;
                }
                continue;
            }
        };
        match chunk {
            Ok(Some(chunk)) => {
                if let Err(err) = file.write_all(&chunk) {
                    failure = Some(format!("写入文件失败：{err}"));
                    break;
                }
                received += chunk.len() as u64;
                // 每个 chunk 都发事件会让大文件产生上千次 IPC 和界面重渲染，
                // 这里按 200ms 节流，最后一块仍然补发一次，保证百分比能到 100
                let finished = total > 0 && received >= total;
                if finished || last_progress_at.elapsed() >= Duration::from_millis(200) {
                    last_progress_at = Instant::now();
                    let _ = app.emit(
                        "download-progress",
                        json!({ "taskId": task_id, "received": received, "total": total }),
                    );
                }
            }
            Ok(None) => break,
            Err(err) => {
                failure = Some(format!("读取数据失败：{err}"));
                break;
            }
        }
    }
    if failure.is_none() {
        if let Err(err) = file.flush() {
            failure = Some(format!("写入文件失败：{err}"));
        }
    }
    drop(file);
    if let Ok(mut tasks) = state.tasks.lock() {
        tasks.remove(&task_id);
    }
    // 下载中断时删掉半截文件，避免下次重试生成“(1)”副本
    if let Some(err) = failure {
        let _ = std::fs::remove_file(&path);
        return Err(err);
    }

    let cover = match cover_url.as_deref() {
        Some(url) if url.starts_with("http") => fetch_cover_bytes(url).await,
        _ => None,
    };
    if let Err(err) = write_music_tags(&path, cover, lyric, title, artist, album) {
        eprintln!("写入封面/歌词失败：{err}");
    }

    Ok(path.to_string_lossy().to_string())
}

async fn fetch_cover_bytes(url: &str) -> Option<(Vec<u8>, lofty::picture::MimeType)> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .build()
        .ok()?;
    let response = client.get(url).send().await.ok()?;
    if !response.status().is_success() {
        return None;
    }
    let bytes = response.bytes().await.ok()?.to_vec();
    if bytes.len() < 4 {
        return None;
    }
    let mime = if bytes.starts_with(&[0xFF, 0xD8]) {
        lofty::picture::MimeType::Jpeg
    } else if bytes.starts_with(&[0x89, 0x50, 0x4E, 0x47]) {
        lofty::picture::MimeType::Png
    } else {
        return None;
    };
    Some((bytes, mime))
}

fn write_music_tags(
    path: &std::path::Path,
    cover: Option<(Vec<u8>, lofty::picture::MimeType)>,
    lyric: Option<String>,
    title: Option<String>,
    artist: Option<String>,
    album: Option<String>,
) -> Result<(), String> {
    use lofty::file::TaggedFileExt;
    use lofty::picture::{Picture, PictureType};
    use lofty::tag::{ItemKey, Tag, TagExt};

    let mut tagged = lofty::read_from_path(path).map_err(|err| err.to_string())?;
    let tag_type = tagged.primary_tag_type();
    if tagged.primary_tag_mut().is_none() {
        tagged.insert_tag(Tag::new(tag_type));
    }
    let tag = tagged.primary_tag_mut().ok_or("无法写入标签")?;

    if let Some(value) = title.filter(|value| !value.trim().is_empty()) {
        tag.insert_text(ItemKey::TrackTitle, value);
    }
    if let Some(value) = artist.filter(|value| !value.trim().is_empty()) {
        tag.insert_text(ItemKey::TrackArtist, value);
    }
    if let Some(value) = album.filter(|value| !value.trim().is_empty()) {
        tag.insert_text(ItemKey::AlbumTitle, value);
    }
    if let Some(value) = lyric.filter(|value| !value.trim().is_empty()) {
        tag.insert_text(ItemKey::UnsyncLyrics, value);
    }
    if let Some((data, mime)) = cover {
        tag.push_picture(
            Picture::unchecked(data)
                .pic_type(PictureType::CoverFront)
                .mime_type(mime)
                .build(),
        );
    }

    tag.save_to_path(path, lofty::config::WriteOptions::default())
        .map_err(|err| err.to_string())
}
