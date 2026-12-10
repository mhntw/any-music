use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use flate2::read::ZlibDecoder;
use serde_json::{json, Value};
use std::io::Read;

use crate::bili::BILI_UA;
use crate::{ensure_main, http_client, read_body_limited, url_encode};

const KW_LYRIC_MAX_BYTES: usize = 8 * 1024 * 1024;
const KW_LYRIC_MAX_INFLATED: u64 = 20 * 1024 * 1024;

fn normalize_lyric_match(text: &str) -> String {
    text.chars()
        .filter(|ch| ch.is_alphanumeric())
        .flat_map(|ch| ch.to_lowercase())
        .collect()
}

/// 网易云公开搜索：歌名一致 + 歌手/时长加权，取最可信的歌曲 id
async fn netease_find_song(
    client: &reqwest::Client,
    name: &str,
    singer: &str,
    duration: u64,
) -> Result<(u64, Option<String>), String> {
    let query = format!("{name} {singer}").trim().to_string();
    if let Some(found) = netease_search_once(client, &query, name, singer, duration).await? {
        return Ok(found);
    }
    // 组合关键词可能因歌名/歌手写法差异搜不到，退回纯歌名再试一次（仍校验歌手与时长）
    if !singer.is_empty() {
        if let Some(found) = netease_search_once(client, name, name, singer, duration).await? {
            return Ok(found);
        }
    }
    Err("网易云未找到匹配歌曲".to_string())
}

/// 单次网易云搜索，按「歌名一致 + 歌手命中 + 时长接近」挑选
async fn netease_search_once(
    client: &reqwest::Client,
    query: &str,
    name: &str,
    singer: &str,
    duration: u64,
) -> Result<Option<(u64, Option<String>)>, String> {
    let url = format!(
        "https://music.163.com/api/search/get?s={}&type=1&limit=10&offset=0",
        url_encode(query)
    );
    let search: Value = client
        .get(&url)
        .header("Referer", "https://music.163.com")
        .header("User-Agent", BILI_UA)
        .send()
        .await
        .map_err(|err| format!("网易云搜索失败：{err}"))?
        .json()
        .await
        .map_err(|err| format!("网易云搜索结果解析失败：{err}"))?;

    let target_name = normalize_lyric_match(name);
    let target_singer = normalize_lyric_match(singer);
    let songs = search
        .pointer("/result/songs")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    // 只接受歌名完全一致的候选，再按歌手命中与时长接近程度打分
    let mut best: Option<(i64, u64, Option<String>)> = None;
    for song in &songs {
        let song_name = song.get("name").and_then(Value::as_str).unwrap_or("");
        if normalize_lyric_match(song_name) != target_name {
            continue;
        }
        let song_id = song.get("id").and_then(Value::as_u64).unwrap_or(0);
        if song_id == 0 {
            continue;
        }
        let song_seconds = song.get("duration").and_then(Value::as_u64).unwrap_or(0) / 1000;
        let mut diff = 0;
        if duration > 0 && song_seconds > 0 {
            diff = duration.abs_diff(song_seconds);
            // 时长差超过 5 秒基本是另一个版本，排除
            if diff > 5 {
                continue;
            }
        }
        let artists_key = normalize_lyric_match(
            &song
                .get("artists")
                .and_then(Value::as_array)
                .map(|list| {
                    list.iter()
                        .filter_map(|artist| artist.get("name").and_then(Value::as_str))
                        .collect::<Vec<_>>()
                        .join("/")
                })
                .unwrap_or_default(),
        );
        let mut score = 100 - diff as i64 * 4;
        let artist_overlap = !target_singer.is_empty()
            && !artists_key.is_empty()
            && (artists_key.contains(&target_singer) || target_singer.contains(&artists_key));
        // 歌手对不上基本是翻唱/同名版本，不作为推荐种子
        if !target_singer.is_empty() && !artist_overlap {
            continue;
        }
        if artist_overlap {
            score += 40;
        }
        // 搜索结果自带专辑封面，和歌词来自同一首匹配结果
        let cover = song
            .get("album")
            .and_then(|album| album.get("picUrl"))
            .and_then(Value::as_str)
            .map(str::to_string);
        if best
            .as_ref()
            .map(|(current, _, _)| score > *current)
            .unwrap_or(true)
        {
            best = Some((score, song_id, cover));
        }
    }

    Ok(best.map(|(_, song_id, cover)| (song_id, cover)))
}

/// 网易云公开接口（明文 GET）：先按歌名搜索，再用 lv=-1 取 LRC
#[tauri::command]
pub async fn netease_lyric(
    window: tauri::Window,
    name: String,
    singer: Option<String>,
    duration: Option<u64>,
) -> Result<Value, String> {
    ensure_main(&window)?;
    let name = name.trim();
    if name.is_empty() {
        return Err("网易云歌词：歌名为空".to_string());
    }
    let singer = singer.unwrap_or_default();
    let singer = singer.trim();

    let client = http_client(8)?;
    let (song_id, mut cover) =
        netease_find_song(&client, name, singer, duration.unwrap_or(0)).await?;

    // 搜索接口已经不返回专辑封面，用歌曲详情补齐
    if cover.is_none() {
        let detail_url = format!("https://music.163.com/api/song/detail?ids=[{song_id}]");
        if let Ok(resp) = client
            .get(&detail_url)
            .header("Referer", "https://music.163.com")
            .header("User-Agent", BILI_UA)
            .send()
            .await
        {
            if let Ok(detail_json) = resp.json::<Value>().await {
                cover = detail_json
                    .pointer("/songs/0/album/picUrl")
                    .and_then(Value::as_str)
                    .map(str::to_string);
            }
        }
    }

    let url = format!("https://music.163.com/api/song/lyric?id={song_id}&lv=-1");
    let detail: Value = client
        .get(&url)
        .header("Referer", "https://music.163.com")
        .header("User-Agent", BILI_UA)
        .send()
        .await
        .map_err(|err| format!("网易云歌词请求失败：{err}"))?
        .json()
        .await
        .map_err(|err| format!("网易云歌词解析失败：{err}"))?;
    let lyric = detail
        .pointer("/lrc/lyric")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    // 歌词可能缺失，但封面仍可用于兜底，因此不再把空歌词当作错误
    Ok(json!({ "lyric": lyric, "cover": cover }))
}

/// 单条评论裁剪成前端需要的字段，避免把整包结构传给页面
fn map_comment(comment: &Value) -> Option<Value> {
    let content = comment
        .get("content")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if content.is_empty() {
        return None;
    }
    let user = comment.get("user");
    let avatar = user
        .and_then(|value| value.get("avatarUrl"))
        .and_then(Value::as_str)
        .unwrap_or("");
    // 打包后页面处于安全上下文，http 头像会被 WebView 拦截，统一升级为 https
    let avatar = avatar
        .strip_prefix("http://")
        .map(|rest| format!("https://{rest}"))
        .unwrap_or_else(|| avatar.to_string());
    Some(json!({
        "id": comment.get("commentId").and_then(Value::as_u64).unwrap_or(0),
        "content": content,
        "nickname": user
            .and_then(|value| value.get("nickname"))
            .and_then(Value::as_str)
            .unwrap_or("匿名用户"),
        "avatar": avatar,
        "liked": comment.get("likedCount").and_then(Value::as_u64).unwrap_or(0),
        "location": comment
            .get("ipLocation")
            .and_then(|value| value.get("location"))
            .and_then(Value::as_str)
            .unwrap_or(""),
    }))
}

/// 网易云公开评论（只读）：热评 + 最新分页；wy 曲目可直接传歌曲 id
#[tauri::command]
pub async fn netease_comments(
    window: tauri::Window,
    id: Option<String>,
    name: String,
    singer: Option<String>,
    duration: Option<u64>,
    limit: Option<u32>,
    offset: Option<u32>,
) -> Result<Value, String> {
    ensure_main(&window)?;
    let limit = limit.unwrap_or(20).clamp(1, 50);
    let offset = offset.unwrap_or(0);
    let client = http_client(10)?;

    let direct = id
        .as_deref()
        .and_then(|value| value.trim().parse::<u64>().ok())
        .filter(|value| *value > 0);
    let song_id = match direct {
        Some(value) => value,
        None => {
            let name = name.trim();
            if name.is_empty() {
                return Err("网易云评论：歌名为空".to_string());
            }
            match netease_find_song(
                &client,
                name,
                singer.as_deref().unwrap_or("").trim(),
                duration.unwrap_or(0),
            )
            .await
            {
                Ok((id, _)) => id,
                // 匹配不到对应歌曲属于正常情况，按“暂无评论”处理，不把报错甩给界面
                Err(err) if err.contains("未找到匹配歌曲") => {
                    return Ok(json!({
                        "total": 0,
                        "more": false,
                        "hot": json!([]),
                        "comments": json!([]),
                    }));
                }
                Err(err) => return Err(err),
            }
        }
    };

    let url = format!(
        "https://music.163.com/api/v1/resource/comments/R_SO_4_{song_id}?limit={limit}&offset={offset}"
    );
    let data: Value = client
        .get(&url)
        .header("Referer", "https://music.163.com")
        .header("User-Agent", BILI_UA)
        .send()
        .await
        .map_err(|err| format!("网易云评论请求失败：{err}"))?
        .json()
        .await
        .map_err(|err| format!("网易云评论解析失败：{err}"))?;

    let collect = |key: &str| -> Vec<Value> {
        data.get(key)
            .and_then(Value::as_array)
            .map(|list| list.iter().filter_map(map_comment).collect())
            .unwrap_or_default()
    };

    Ok(json!({
        "total": data.get("total").and_then(Value::as_u64).unwrap_or(0),
        "more": data.get("more").and_then(Value::as_bool).unwrap_or(false),
        "hot": collect("hotComments"),
        "comments": collect("comments"),
    }))
}

/// 网易云热搜榜：音乐向、更新及时；失败返回空列表
async fn netease_hot_words() -> Vec<String> {
    let client = match http_client(8) {
        Ok(client) => client,
        Err(_) => return Vec::new(),
    };
    let json: Value = match client
        .get("https://music.163.com/api/hotsearchlist/get")
        .header("Referer", "https://music.163.com")
        .header("User-Agent", BILI_UA)
        .send()
        .await
    {
        Ok(resp) => match resp.json().await {
            Ok(json) => json,
            Err(_) => return Vec::new(),
        },
        Err(_) => return Vec::new(),
    };
    let mut words: Vec<String> = Vec::new();
    let Some(list) = json.pointer("/data").and_then(Value::as_array) else {
        return words;
    };
    for item in list {
        let word = item
            .get("searchWord")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        if word.is_empty() || words.iter().any(|item| item == word) {
            continue;
        }
        words.push(word.to_string());
        if words.len() >= 12 {
            break;
        }
    }
    words
}

/// 酷我热词：网易云热搜不可用时的兜底
async fn kuwo_hot_words() -> Result<Vec<String>, String> {
    let client = http_client(10)?;
    let url = "https://hotword.kuwo.cn/hotword.s?prod=kwplayer_ar_9.2.2.1&corp=kuwo&newver=3&mode=0&uid=794762570&vipver=9.2.2.1&encoding=utf8";
    let text = client
        .get(url)
        .header("User-Agent", BILI_UA)
        .send()
        .await
        .map_err(|err| format!("热门搜索请求失败：{err}"))?
        .text()
        .await
        .map_err(|err| format!("热门搜索读取失败：{err}"))?;
    let body = text.strip_prefix("TEXT=").unwrap_or(&text);
    let mut list: Vec<String> = Vec::new();
    for line in body.lines() {
        let word = line.trim();
        if word.is_empty() || list.iter().any(|item| item == word) {
            continue;
        }
        list.push(word.to_string());
        if list.len() >= 12 {
            break;
        }
    }
    if list.is_empty() {
        return Err("热门搜索暂无内容".to_string());
    }
    Ok(list)
}

/// 热搜词：优先网易云热搜榜，失败时回退酷我
#[tauri::command]
pub async fn hot_search_words(window: tauri::Window) -> Result<Vec<String>, String> {
    ensure_main(&window)?;
    let words = netease_hot_words().await;
    if !words.is_empty() {
        return Ok(words);
    }
    kuwo_hot_words().await
}

#[tauri::command]
pub async fn get_kw_pic(window: tauri::Window, songmid: String) -> Result<String, String> {
    ensure_main(&window)?;
    let url = format!(
        "https://artistpicserver.kuwo.cn/pic.web?corp=kuwo&type=rid_pic&pictype=500&size=500&rid={}",
        url_encode(&songmid)
    );
    let client = http_client(15)?;
    let text = client
        .get(&url)
        .send()
        .await
        .map_err(|err| format!("封面请求失败：{err}"))?
        .error_for_status()
        .map_err(|err| format!("封面请求失败：HTTP {err}"))?
        .text()
        .await
        .map_err(|err| format!("读取封面结果失败：{err}"))?;
    let pic = text.trim().to_string();
    if !(pic.starts_with("http://") || pic.starts_with("https://")) {
        return Err(format!(
            "封面地址不合法：{}",
            pic.chars().take(120).collect::<String>()
        ));
    }
    Ok(pic)
}

fn find_bytes(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() {
        return Some(0);
    }
    haystack
        .windows(needle.len())
        .position(|item| item == needle)
}

fn decode_kw_lyric(raw: &[u8]) -> Result<String, String> {
    if raw.len() < 10 || !raw[..10].eq_ignore_ascii_case(b"tp=content") {
        return Ok(String::new());
    }
    let split = find_bytes(raw, b"\r\n\r\n").ok_or_else(|| "歌词数据缺少分隔符".to_string())?;
    // 限制解压后的输出，避免压缩炸弹把小响应放大到占满内存
    let mut decoder = ZlibDecoder::new(&raw[split + 4..]).take(KW_LYRIC_MAX_INFLATED + 1);
    let mut inflated = Vec::new();
    decoder
        .read_to_end(&mut inflated)
        .map_err(|err| format!("歌词解压失败：{err}"))?;
    if inflated.len() as u64 > KW_LYRIC_MAX_INFLATED {
        return Err("歌词内容过大".to_string());
    }

    let encoded = BASE64
        .decode(&inflated)
        .map_err(|err| format!("歌词解码失败：{err}"))?;
    let key = b"yeelion";
    let decoded: Vec<u8> = encoded
        .iter()
        .enumerate()
        .map(|(index, byte)| byte ^ key[index % key.len()])
        .collect();
    String::from_utf8(decoded).map_err(|err| format!("歌词不是有效文本：{err}"))
}

fn clean_lrc_text(text: &str) -> String {
    let mut result = String::new();
    let mut skipping = false;
    for ch in text.chars() {
        if ch == '<' {
            skipping = true;
            continue;
        }
        if skipping {
            if ch == '>' {
                skipping = false;
            }
            continue;
        }
        result.push(ch);
    }
    result.trim().to_string()
}

fn is_lrc_time(time: &str) -> bool {
    let parts: Vec<&str> = time.split(':').collect();
    if parts.len() != 2 || parts[0].is_empty() || parts[1].is_empty() {
        return false;
    }
    parts[0].chars().all(|ch| ch.is_ascii_digit())
        && parts[1].chars().all(|ch| ch.is_ascii_digit() || ch == '.')
        && parts[1].chars().any(|ch| ch.is_ascii_digit())
}

fn parse_lrc_time(time: &str) -> f64 {
    let mut parts = time.split(':');
    let minute = parts
        .next()
        .and_then(|value| value.parse::<f64>().ok())
        .unwrap_or(0.0);
    let second = parts
        .next()
        .and_then(|value| value.parse::<f64>().ok())
        .unwrap_or(0.0);
    minute * 60.0 + second
}

fn parse_lrc_line(line: &str) -> Option<(String, String)> {
    if !line.starts_with('[') {
        return None;
    }
    let close = line.find(']')?;
    let time = &line[1..close];
    if !is_lrc_time(time) {
        return None;
    }
    Some((time.to_string(), clean_lrc_text(&line[close + 1..])))
}

fn is_lrc_tag_line(line: &str) -> bool {
    if !line.starts_with('[') || !line.ends_with(']') || line.len() < 3 {
        return false;
    }
    let inner = &line[1..line.len() - 1];
    !is_lrc_time(inner) && inner.contains(':')
}

pub(crate) fn parse_kw_lrc(lrc_text: &str) -> Result<Value, String> {
    let mut tags: Vec<String> = Vec::new();
    let mut lines: Vec<(f64, String, String)> = Vec::new();

    for raw_line in lrc_text.lines() {
        let line = raw_line.trim();
        if let Some((time, text)) = parse_lrc_line(line) {
            if !text.is_empty() {
                lines.push((parse_lrc_time(&time), time, text));
            }
        } else if is_lrc_tag_line(line) {
            tags.push(line.to_string());
        }
    }

    if lines.is_empty() {
        return Err("歌词无有效时间轴".to_string());
    }
    lines.sort_by(|left, right| left.0.total_cmp(&right.0));

    let mut output = tags;
    output.extend(
        lines
            .into_iter()
            .map(|(_, time, text)| format!("[{time}]{text}")),
    );
    Ok(json!({
        "lyric": output.join("\n"),
        "tlyric": "",
        "lxlyric": "",
    }))
}

#[tauri::command]
pub async fn get_kw_lyric(window: tauri::Window, songmid: String) -> Result<Value, String> {
    ensure_main(&window)?;
    let url = format!(
        "https://mlyric.kuwo.cn/mobi.s?f=web&type=lyric&lrcx=1&rid={}&encode=utf8",
        url_encode(&songmid)
    );
    let client = http_client(15)?;
    let response = client
        .get(&url)
        .send()
        .await
        .map_err(|err| format!("歌词请求失败：{err}"))?
        .error_for_status()
        .map_err(|err| format!("歌词请求失败：HTTP {err}"))?;
    let raw = read_body_limited(response, KW_LYRIC_MAX_BYTES).await?;
    let lrc_text = decode_kw_lyric(&raw)?;
    parse_kw_lrc(&lrc_text)
}
