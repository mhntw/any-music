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
// 曲库仍存 localStorage，单条记录约 300～400 字节，上限过高会在保存时超出配额
const MAX_SCAN_FILES: usize = 5_000;

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LocalScanResult {
    tracks: Vec<LocalTrack>,
    truncated: bool,
}

// 读取盒子：返回 (type, size, 头部字节数)，标准盒子头 8 字节，size==1 时用 64 位长度
fn box_header(file: &mut std::fs::File, offset: u64) -> Option<([u8; 4], u64, u64)> {
    use std::io::{Read, Seek, SeekFrom};
    file.seek(SeekFrom::Start(offset)).ok()?;
    let mut head = [0u8; 8];
    file.read_exact(&mut head).ok()?;
    let size32 = u32::from_be_bytes(head[0..4].try_into().ok()?) as u64;
    let kind = [head[4], head[5], head[6], head[7]];
    if size32 == 1 {
        let mut ext = [0u8; 8];
        file.read_exact(&mut ext).ok()?;
        return Some((kind, u64::from_be_bytes(ext), 16));
    }
    Some((kind, size32, 8))
}

fn mvhd_duration(file: &mut std::fs::File, mut offset: u64, end: u64) -> Option<u64> {
    use std::io::Read;
    while offset + 8 <= end {
        let (kind, size, header) = box_header(file, offset)?;
        if size < header || offset + size > end {
            return None;
        }
        if &kind == b"mvhd" {
            let mut body = [0u8; 32];
            let read_len = ((size - header).min(32)) as usize;
            file.read_exact(&mut body[..read_len]).ok()?;
            // version 0：timescale 在 12..16，duration 在 16..20；version 1 都用 64 位
            let (timescale, duration) = if body[0] == 1 {
                (
                    u32::from_be_bytes(body[20..24].try_into().ok()?),
                    u64::from_be_bytes(body[24..32].try_into().ok()?),
                )
            } else {
                (
                    u32::from_be_bytes(body[12..16].try_into().ok()?),
                    u32::from_be_bytes(body[16..20].try_into().ok()?) as u64,
                )
            };
            if timescale == 0 {
                return None;
            }
            return Some(duration / timescale as u64);
        }
        offset += size;
    }
    None
}

/// 分片 MP4（B站等平台的 DASH 音频）每个轨道的 mdhd 时长是 0，lofty 读到 0 秒；
/// 这里退回读 moov/mvhd 里的整体时长。只有 MP4 系列容器需要，其他格式直接返回 None。
fn mp4_movie_duration(path: &std::path::Path) -> Option<u64> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    if !matches!(ext.as_str(), "m4a" | "mp4" | "m4v" | "mov") {
        return None;
    }

    let mut file = std::fs::File::open(path).ok()?;
    let len = file.metadata().ok()?.len();
    let mut offset = 0u64;
    // moov 可能在文件头，也可能在尾部，按顶层盒子逐个跳过
    while offset + 8 <= len {
        let (kind, mut size, header) = box_header(&mut file, offset)?;
        if size == 0 {
            size = len.saturating_sub(offset);
        }
        if size < header {
            return None;
        }
        if &kind == b"moov" {
            return mvhd_duration(&mut file, offset + header, offset + size);
        }
        offset = offset.checked_add(size)?;
    }
    None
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

    if seconds == 0 {
        // 分片 MP4 的轨道时长是 0，lofty 读不到时退回读整体时长
        seconds = mp4_movie_duration(&file_path).unwrap_or(0);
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
        // 与酷我/网易云的时长格式保持一致，分钟不补前导零（4:12 而不是 04:12）
        interval: if seconds > 0 {
            crate::format_seconds(seconds)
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

fn local_duration_seconds(path: &str) -> u64 {
    use lofty::file::AudioFile;
    let seconds = lofty::read_from_path(std::path::Path::new(path))
        .map(|tagged| tagged.properties().duration().as_secs())
        .unwrap_or(0);
    if seconds > 0 {
        return seconds;
    }
    mp4_movie_duration(std::path::Path::new(path)).unwrap_or(0)
}

/// 按文件批量读取时长，供界面补全旧记录里缺失的时长；读不出来时返回空字符串
#[tauri::command]
pub async fn local_durations(
    window: tauri::Window,
    paths: Vec<String>,
) -> Result<Vec<(String, String)>, String> {
    ensure_main(&window)?;
    let rows = tauri::async_runtime::spawn_blocking(move || {
        paths
            .into_iter()
            .map(|path| {
                let seconds = local_duration_seconds(&path);
                let interval = if seconds > 0 {
                    crate::format_seconds(seconds)
                } else {
                    String::new()
                };
                (path, interval)
            })
            .collect::<Vec<_>>()
    })
    .await
    .map_err(|err| format!("读取时长失败：{err}"))?;
    Ok(rows)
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
        .filter(|path| {
            let file = std::path::Path::new(path);
            if file.is_file() {
                return false;
            }
            // 外置盘/网络盘未挂载时父目录也不存在，此时不判定为缺失，
            // 避免整库被误标成失效后一键移除记录
            file.parent().map(|parent| parent.is_dir()).unwrap_or(true)
        })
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

// 本地内嵌封面统一缩到 400px 再编码成 JPEG：原图常见 1000px 以上，
// 直接转 base64 传进页面会占用大量内存；原图本来就小则原样返回，避免二次压缩
const LOCAL_COVER_MAX: u32 = 400;
const LOCAL_COVER_QUALITY: u8 = 80;

fn cover_data_url(bytes: &[u8], mime: &str) -> String {
    use base64::Engine as _;
    use std::io::Cursor;

    let encode = |data: &[u8]| base64::engine::general_purpose::STANDARD.encode(data);
    if let Ok(image) = image::load_from_memory(bytes) {
        if image.width() <= LOCAL_COVER_MAX && image.height() <= LOCAL_COVER_MAX {
            return format!("data:{mime};base64,{}", encode(bytes));
        }
        let scaled = image.resize(
            LOCAL_COVER_MAX,
            LOCAL_COVER_MAX,
            image::imageops::FilterType::Lanczos3,
        );
        let mut out = Vec::new();
        let encoded = image::codecs::jpeg::JpegEncoder::new_with_quality(
            &mut Cursor::new(&mut out),
            LOCAL_COVER_QUALITY,
        )
        .encode_image(&scaled.to_rgb8())
        .is_ok();
        if encoded {
            return format!("data:image/jpeg;base64,{}", encode(&out));
        }
    }
    // 解码失败（格式异常）时退回原图，至少不让封面丢失
    format!("data:{mime};base64,{}", encode(bytes))
}

#[tauri::command]
pub async fn get_local_media(window: tauri::Window, path: String) -> Result<LocalMedia, String> {
    ensure_main(&window)?;
    use lofty::file::TaggedFileExt;
    use lofty::tag::ItemKey;

    let file_path = std::path::PathBuf::from(&path);
    if !file_path.is_file() {
        return Err("文件不存在".to_string());
    }

    let mut cover = None;
    let mut lyric = None;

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
                cover = Some(cover_data_url(picture.data(), &mime));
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
                cover = Some(cover_data_url(&bytes, mime));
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

    #[test]
    fn missing_paths_skip_absent_parent() {
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let unmounted = std::env::temp_dir().join(format!(
            "anymusic-unmounted-{}-{unique}/song.mp3",
            std::process::id()
        ));
        // 父目录不存在（外置盘未挂载）时不能把整库标成缺失
        assert!(missing_local_paths(vec![unmounted.to_string_lossy().into_owned()]).is_empty());
    }

    #[test]
    fn fragmented_mp4_duration_falls_back_to_mvhd() {
        // 构造只有 ftyp + moov(mvhd) 的分片 MP4：轨道时长缺失时改读整体时长
        let mut mvhd = Vec::new();
        mvhd.extend_from_slice(&108u32.to_be_bytes());
        mvhd.extend_from_slice(b"mvhd");
        mvhd.extend_from_slice(&[0u8; 4]); // version + flags
        mvhd.extend_from_slice(&[0u8; 8]); // creation + modification
        mvhd.extend_from_slice(&1000u32.to_be_bytes()); // timescale
        mvhd.extend_from_slice(&342053u32.to_be_bytes()); // duration
        mvhd.resize(108, 0);

        let mut moov = Vec::new();
        moov.extend_from_slice(&((mvhd.len() as u32) + 8).to_be_bytes());
        moov.extend_from_slice(b"moov");
        moov.extend_from_slice(&mvhd);

        let mut ftyp = Vec::new();
        ftyp.extend_from_slice(&16u32.to_be_bytes());
        ftyp.extend_from_slice(b"ftyp");
        ftyp.extend_from_slice(b"M4A ");
        ftyp.extend_from_slice(&0u32.to_be_bytes());

        let root = std::env::temp_dir().join(format!("anymusic-fmp4-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&root);
        let path = root.join("probe.m4a");
        std::fs::write(&path, [ftyp, moov].concat()).expect("write probe");
        assert_eq!(mp4_movie_duration(&path), Some(342));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn cover_data_url_shrinks_large_image() {
        let image = image::RgbaImage::from_fn(800, 600, |x, y| {
            image::Rgba([(x % 256) as u8, (y % 256) as u8, 128, 255])
        });
        let mut png = Vec::new();
        image
            .write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png)
            .expect("encode png");

        let url = cover_data_url(&png, "image/png");
        assert!(url.starts_with("data:image/jpeg;base64,"));
        use base64::Engine as _;
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(url.trim_start_matches("data:image/jpeg;base64,"))
            .expect("decode base64");
        let decoded = image::load_from_memory(&bytes).expect("load jpeg");
        // 800x600 等比缩到长边 400
        assert_eq!((decoded.width(), decoded.height()), (400, 300));
    }

    #[test]
    fn cover_data_url_keeps_small_image() {
        let image = image::RgbImage::from_pixel(200, 200, image::Rgb([10, 20, 30]));
        let mut png = Vec::new();
        image
            .write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png)
            .expect("encode png");

        let url = cover_data_url(&png, "image/png");
        // 原图不超过 400px：保留原始编码，不做二次压缩
        assert_eq!(
            url,
            format!("data:image/png;base64,{}", {
                use base64::Engine as _;
                base64::engine::general_purpose::STANDARD.encode(&png)
            })
        );
    }
}
