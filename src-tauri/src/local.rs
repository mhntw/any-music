use tauri::Manager;

use crate::ensure_main;

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LocalTrack {
    id: String,
    name: String,
    singer: String,
    album_name: String,
    interval: String,
    path: String,
}

// 文件夹导入只收集与导入对话框一致的格式，避免把播放不了的音频加进列表
const LOCAL_AUDIO_EXTS: [&str; 7] = ["mp3", "flac", "m4a", "aac", "wav", "ogg", "opus"];
// 防止误选整个磁盘时把内存和界面拖垮
const MAX_SCAN_FILES: usize = 20_000;

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LocalScanResult {
    tracks: Vec<LocalTrack>,
    truncated: bool,
}

// 读取单个文件的标签；读不出来时退回文件名，与逐个选择文件的行为一致
fn local_track_from_path(path: &str) -> LocalTrack {
    let file_path = std::path::PathBuf::from(path);
    let file_stem = file_path
        .file_stem()
        .and_then(|value| value.to_str())
        .unwrap_or("未知歌曲")
        .to_string();
    let mut name = file_stem.clone();
    let mut singer = String::new();
    let mut album = String::new();
    let mut seconds = 0u64;

    if let Ok(tagged) = lofty::read_from_path(&file_path) {
        use lofty::file::{AudioFile, TaggedFileExt};
        seconds = tagged.properties().duration().as_secs();
        if let Some(tag) = tagged.primary_tag().or_else(|| tagged.first_tag()) {
            use lofty::tag::ItemKey;
            if let Some(value) = tag.get_string(ItemKey::TrackTitle) {
                if !value.trim().is_empty() {
                    name = value.to_string();
                }
            }
            if let Some(value) = tag.get_string(ItemKey::TrackArtist) {
                singer = value.to_string();
            }
            if let Some(value) = tag.get_string(ItemKey::AlbumTitle) {
                album = value.to_string();
            }
        }
    }

    if singer.is_empty() {
        if let Some((title, artist)) = file_stem.split_once(" - ") {
            if !title.trim().is_empty() {
                name = title.trim().to_string();
            }
            singer = artist.trim().to_string();
        }
    }

    LocalTrack {
        id: format!("local:{path}"),
        name,
        singer,
        album_name: album,
        interval: if seconds > 0 {
            format!("{:02}:{:02}", seconds / 60, seconds % 60)
        } else {
            "--:--".to_string()
        },
        path: path.to_string(),
    }
}

#[tauri::command]
pub async fn read_local_music(
    window: tauri::Window,
    paths: Vec<String>,
) -> Result<Vec<LocalTrack>, String> {
    ensure_main(&window)?;
    Ok(paths
        .iter()
        .map(|path| local_track_from_path(path))
        .collect())
}

fn is_local_audio(path: &std::path::Path) -> bool {
    path.extension()
        .and_then(|value| value.to_str())
        .map(|ext| {
            let ext = ext.to_ascii_lowercase();
            LOCAL_AUDIO_EXTS.contains(&ext.as_str())
        })
        .unwrap_or(false)
}

fn scan_folder_tracks(root: &std::path::Path) -> LocalScanResult {
    let mut stack = vec![root.to_path_buf()];
    let mut paths = Vec::new();
    let mut truncated = false;
    while let Some(dir) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let Ok(file_type) = entry.file_type() else {
                continue;
            };
            // 不跟随符号链接，避免目录循环和重复导入
            if file_type.is_symlink() {
                continue;
            }
            let entry_path = entry.path();
            if file_type.is_dir() {
                // 跳过隐藏目录（.git、.Trash 等）
                if entry.file_name().to_string_lossy().starts_with('.') {
                    continue;
                }
                stack.push(entry_path);
            } else if file_type.is_file() && is_local_audio(&entry_path) {
                if paths.len() >= MAX_SCAN_FILES {
                    truncated = true;
                    break;
                }
                if let Some(text) = entry_path.to_str() {
                    paths.push(text.to_string());
                }
            }
        }
        if truncated {
            break;
        }
    }
    paths.sort();
    LocalScanResult {
        tracks: paths
            .iter()
            .map(|path| local_track_from_path(path))
            .collect(),
        truncated,
    }
}

#[tauri::command]
pub async fn scan_local_folder(
    window: tauri::Window,
    path: String,
) -> Result<LocalScanResult, String> {
    ensure_main(&window)?;
    // 不 trim 路径本身，避免误改以空格结尾的合法目录名
    let root = std::path::PathBuf::from(&path);
    if path.trim().is_empty() || !root.is_dir() {
        return Err("请选择有效的文件夹".to_string());
    }
    // 遍历和读标签是同步阻塞操作，放到阻塞线程，避免占用异步运行时
    let result = tauri::async_runtime::spawn_blocking(move || scan_folder_tracks(&root))
        .await
        .map_err(|err| format!("扫描文件夹失败：{err}"))?;
    Ok(result)
}

fn missing_local_paths(paths: Vec<String>) -> Vec<String> {
    paths
        .into_iter()
        .filter(|path| !std::path::Path::new(path).is_file())
        .collect()
}

/// 批量检查本地曲目是否还存在，返回已缺失的路径
#[tauri::command]
pub async fn check_local_paths(
    window: tauri::Window,
    paths: Vec<String>,
) -> Result<Vec<String>, String> {
    ensure_main(&window)?;
    let missing = tauri::async_runtime::spawn_blocking(move || missing_local_paths(paths))
        .await
        .map_err(|err| format!("检查本地文件失败：{err}"))?;
    Ok(missing)
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LocalMedia {
    cover: Option<String>,
    lyric: Option<String>,
}

#[tauri::command]
pub async fn get_local_media(window: tauri::Window, path: String) -> Result<LocalMedia, String> {
    ensure_main(&window)?;
    use base64::Engine as _;
    use lofty::file::TaggedFileExt;
    use lofty::tag::ItemKey;

    let file_path = std::path::PathBuf::from(&path);
    if !file_path.is_file() {
        return Err("文件不存在".to_string());
    }

    let mut cover = None;
    let mut lyric = None;
    let encode = |bytes: &[u8]| base64::engine::general_purpose::STANDARD.encode(bytes);

    if let Ok(tagged) = lofty::read_from_path(&file_path) {
        if let Some(tag) = tagged.primary_tag().or_else(|| tagged.first_tag()) {
            for key in [ItemKey::Lyrics, ItemKey::UnsyncLyrics] {
                if let Some(value) = tag.get_string(key) {
                    if !value.trim().is_empty() {
                        lyric = Some(value.to_string());
                        break;
                    }
                }
            }
            if let Some(picture) = tag.pictures().first() {
                let mime = picture
                    .mime_type()
                    .map(|mime| mime.as_str().to_string())
                    .unwrap_or_else(|| "image/jpeg".to_string());
                cover = Some(format!("data:{mime};base64,{}", encode(picture.data())));
            }
        }
    }

    if lyric.is_none() {
        let lrc_path = file_path.with_extension("lrc");
        if let Ok(text) = std::fs::read_to_string(&lrc_path) {
            if !text.trim().is_empty() {
                lyric = Some(text);
            }
        }
    }

    if cover.is_none() {
        for ext in ["jpg", "jpeg", "png"] {
            let image_path = file_path.with_extension(ext);
            if let Ok(bytes) = std::fs::read(&image_path) {
                let mime = if ext == "png" {
                    "image/png"
                } else {
                    "image/jpeg"
                };
                cover = Some(format!("data:{mime};base64,{}", encode(&bytes)));
                break;
            }
        }
    }

    Ok(LocalMedia { cover, lyric })
}

/// 主窗口播放本地歌曲前按需放行资产协议，避免任意本地文件被页面读取
#[tauri::command]
pub fn allow_local_file(
    app: tauri::AppHandle,
    window: tauri::Window,
    path: String,
) -> Result<(), String> {
    ensure_main(&window)?;
    const AUDIO_EXTS: [&str; 10] = [
        "mp3", "flac", "m4a", "aac", "wav", "ogg", "opus", "wma", "aiff", "ape",
    ];
    let file_path = std::fs::canonicalize(&path).map_err(|_| "文件不存在".to_string())?;
    let ext = file_path
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if !AUDIO_EXTS.contains(&ext.as_str()) {
        return Err("仅支持播放本地音频文件".to_string());
    }
    app.asset_protocol_scope()
        .allow_file(&file_path)
        .map_err(|err| err.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scan_folder_recurses_and_filters() {
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root =
            std::env::temp_dir().join(format!("anymusic-scan-{}-{unique}", std::process::id()));
        std::fs::create_dir_all(root.join("album")).unwrap();
        std::fs::create_dir_all(root.join(".hidden")).unwrap();
        std::fs::write(root.join("a.mp3"), b"not audio").unwrap();
        std::fs::write(root.join("album").join("b.FLAC"), b"not audio").unwrap();
        std::fs::write(root.join("note.txt"), b"x").unwrap();
        std::fs::write(root.join(".hidden").join("c.mp3"), b"x").unwrap();

        let result = scan_folder_tracks(&root);
        let names: Vec<String> = result
            .tracks
            .iter()
            .map(|track| track.name.clone())
            .collect();
        // 非音频与隐藏目录被跳过，扩展名大小写不敏感，结果按路径排序
        assert_eq!(names, vec!["a".to_string(), "b".to_string()]);
        assert!(!result.truncated);
        assert!(result
            .tracks
            .iter()
            .all(|track| track.path.starts_with(root.to_str().unwrap())));

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn missing_paths_only_returns_absent_files() {
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root =
            std::env::temp_dir().join(format!("anymusic-missing-{}-{unique}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        let existing = root.join("a.mp3");
        std::fs::write(&existing, b"x").unwrap();
        let absent = root.join("b.mp3");

        let missing = missing_local_paths(vec![
            existing.to_string_lossy().into_owned(),
            absent.to_string_lossy().into_owned(),
        ]);
        assert_eq!(missing, vec![absent.to_string_lossy().into_owned()]);

        let _ = std::fs::remove_dir_all(&root);
    }
}
