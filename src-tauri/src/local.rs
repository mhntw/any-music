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

#[tauri::command]
pub async fn read_local_music(
    window: tauri::Window,
    paths: Vec<String>,
) -> Result<Vec<LocalTrack>, String> {
    ensure_main(&window)?;
    use lofty::file::{AudioFile, TaggedFileExt};

    let mut list = Vec::new();
    for path in paths {
        let file_path = std::path::PathBuf::from(&path);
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

        list.push(LocalTrack {
            id: format!("local:{path}"),
            name,
            singer,
            album_name: album,
            interval: if seconds > 0 {
                format!("{:02}:{:02}", seconds / 60, seconds % 60)
            } else {
                "--:--".to_string()
            },
            path,
        });
    }
    Ok(list)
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
