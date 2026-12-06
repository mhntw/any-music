use serde_json::{json, Value};

use crate::bili::BILI_UA;
use crate::{ensure_main, http_client, url_encode, MusicInfo};

/// 网易云公开搜索：作为酷我的补充来源，返回与酷我一致的结构
#[tauri::command]
pub async fn search_wy(
    window: tauri::Window,
    keyword: String,
    limit: u32,
    page: Option<u32>,
) -> Result<Vec<MusicInfo>, String> {
    ensure_main(&window)?;
    let keyword = keyword.trim();
    if keyword.is_empty() {
        return Ok(Vec::new());
    }

    let limit = limit.clamp(1, 50);
    let offset = page.unwrap_or(0).saturating_mul(limit);
    let url = format!(
        "https://music.163.com/api/search/get?s={}&type=1&limit={limit}&offset={offset}",
        url_encode(keyword)
    );

    let client = http_client(15)?;
    let response = client
        .get(&url)
        .header("Referer", "https://music.163.com")
        .header("User-Agent", BILI_UA)
        .send()
        .await
        .map_err(|err| format!("网易云搜索失败：{err}"))?;
    if !response.status().is_success() {
        return Err(format!(
            "网易云搜索失败：HTTP {}",
            response.status().as_u16()
        ));
    }
    let search: Value = response
        .json()
        .await
        .map_err(|err| format!("网易云搜索结果解析失败：{err}"))?;
    let songs = search
        .pointer("/result/songs")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    let tracks = songs
        .iter()
        .filter_map(|song| {
            let id = song.get("id").and_then(Value::as_u64)?;
            if id == 0 {
                return None;
            }
            let singer = song
                .get("artists")
                .and_then(Value::as_array)
                .map(|list| {
                    list.iter()
                        .filter_map(|artist| artist.get("name").and_then(Value::as_str))
                        .collect::<Vec<_>>()
                        .join("/")
                })
                .unwrap_or_default();
            let album = song.get("album");
            let album_name = album
                .and_then(|value| value.get("name"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let album_id = album
                .and_then(|value| value.get("id"))
                .and_then(Value::as_u64)
                .unwrap_or(0)
                .to_string();
            // 接口返回的是毫秒，统一转成和酷我一致的 mm:ss
            let seconds = song.get("duration").and_then(Value::as_u64).unwrap_or(0) / 1000;
            Some(MusicInfo {
                id: id.to_string(),
                name: song
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or("未知歌曲")
                    .to_string(),
                singer: if singer.is_empty() {
                    "未知歌手".to_string()
                } else {
                    singer
                },
                album_name,
                album_id,
                source: "wy".to_string(),
                songmid: id.to_string(),
                interval: format!("{}:{:02}", seconds / 60, seconds % 60),
                types: Vec::new(),
                img: None,
                other_source: None,
                type_url: json!({}),
                play_count: None,
            })
        })
        .collect();

    Ok(tracks)
}
