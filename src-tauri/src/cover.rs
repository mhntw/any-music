use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};

use crate::bili::BILI_UA;
use crate::{ensure_main, http_client};

// ── 封面取色（动态背景）─────────────────────────────────
const COVER_COLOR_MAX_BYTES: usize = 8 * 1024 * 1024;

async fn download_cover_bytes(url: &str) -> Result<Vec<u8>, String> {
    let client = http_client(10)?;
    let mut builder = client.get(url).header("User-Agent", BILI_UA);
    if url.contains("hdslb.com") || url.contains("bili") {
        builder = builder.header("Referer", "https://www.bilibili.com");
    }
    let response = builder
        .send()
        .await
        .map_err(|err| format!("封面请求失败：{err}"))?
        .error_for_status()
        .map_err(|err| format!("封面请求失败：HTTP {err}"))?;
    let bytes = response.bytes().await.map_err(|err| err.to_string())?;
    if bytes.len() > COVER_COLOR_MAX_BYTES {
        return Err("封面文件过大".to_string());
    }
    Ok(bytes.to_vec())
}

// 统计主要色块：鲜艳、不过暗的像素权重更高，再压暗到适合背景的亮度
pub(crate) fn cover_color_from_bytes(bytes: &[u8]) -> Result<String, String> {
    let image = image::load_from_memory(bytes).map_err(|err| format!("封面解码失败：{err}"))?;
    let small = image.thumbnail(32, 32).to_rgba8();
    let mut buckets = vec![(0f64, 0f64, 0f64, 0f64); 16 * 16 * 16];
    for pixel in small.pixels() {
        let [r, g, b, a] = pixel.0;
        if a < 128 {
            continue;
        }
        let max = r.max(g).max(b) as f64 / 255.0;
        let min = r.min(g).min(b) as f64 / 255.0;
        let saturation = if max > 0.0 { (max - min) / max } else { 0.0 };
        let weight = 0.15 + saturation * 3.0 + max * 0.6;
        let index = (((r >> 4) as usize) << 8) | (((g >> 4) as usize) << 4) | ((b >> 4) as usize);
        let bucket = &mut buckets[index];
        bucket.0 += weight;
        bucket.1 += r as f64 * weight;
        bucket.2 += g as f64 * weight;
        bucket.3 += b as f64 * weight;
    }
    let best = buckets
        .iter()
        .max_by(|left, right| left.0.total_cmp(&right.0))
        .filter(|bucket| bucket.0 > 0.0)
        .ok_or_else(|| "封面没有可用的颜色".to_string())?;
    Ok(cover_hex(
        (best.1 / best.0).round() as u8,
        (best.2 / best.0).round() as u8,
        (best.3 / best.0).round() as u8,
    ))
}

fn rgb_to_hsv(r: u8, g: u8, b: u8) -> (f64, f64, f64) {
    let r = r as f64 / 255.0;
    let g = g as f64 / 255.0;
    let b = b as f64 / 255.0;
    let max = r.max(g).max(b);
    let min = r.min(g).min(b);
    let delta = max - min;
    let hue = if delta == 0.0 {
        0.0
    } else if max == r {
        ((g - b) / delta).rem_euclid(6.0)
    } else if max == g {
        (b - r) / delta + 2.0
    } else {
        (r - g) / delta + 4.0
    };
    let saturation = if max == 0.0 { 0.0 } else { delta / max };
    (hue / 6.0, saturation, max)
}

fn hsv_to_rgb(hue: f64, saturation: f64, value: f64) -> (u8, u8, u8) {
    let h = hue.rem_euclid(1.0) * 6.0;
    let sector = h.floor();
    let fraction = h - sector;
    let p = value * (1.0 - saturation);
    let q = value * (1.0 - saturation * fraction);
    let t = value * (1.0 - saturation * (1.0 - fraction));
    let (r, g, b) = match sector as i32 {
        0 => (value, t, p),
        1 => (q, value, p),
        2 => (p, value, t),
        3 => (p, q, value),
        4 => (t, p, value),
        _ => (value, p, q),
    };
    let to_byte = |channel: f64| (channel * 255.0).round().clamp(0.0, 255.0) as u8;
    (to_byte(r), to_byte(g), to_byte(b))
}

// 统一亮度并压低饱和度：底色只保留轻微色调，固定的紫色强调色才不会和封面撞色
pub(crate) fn cover_hex(r: u8, g: u8, b: u8) -> String {
    let (hue, saturation, value) = rgb_to_hsv(r, g, b);
    let (saturation, value) = if saturation < 0.06 {
        // 接近灰白的封面保持中性色，只约束亮度
        (saturation, value.clamp(0.14, 0.24))
    } else {
        (saturation.clamp(0.28, 0.55), value.clamp(0.18, 0.36))
    };
    let (r, g, b) = hsv_to_rgb(hue, saturation, value);
    format!("#{r:02x}{g:02x}{b:02x}")
}

#[tauri::command]
pub async fn cover_color(window: tauri::Window, url: String) -> Result<String, String> {
    ensure_main(&window)?;
    let url = url.trim().to_string();
    if url.is_empty() {
        return Err("封面地址为空".to_string());
    }
    let bytes = if url.starts_with("data:image/") {
        let encoded = url
            .split_once(',')
            .map(|(_, value)| value)
            .ok_or_else(|| "封面数据格式不正确".to_string())?;
        if encoded.len() > COVER_COLOR_MAX_BYTES / 3 * 4 {
            return Err("封面数据过大".to_string());
        }
        BASE64
            .decode(encoded)
            .map_err(|_| "封面数据解码失败".to_string())?
    } else if url.starts_with("http://") || url.starts_with("https://") {
        download_cover_bytes(&url).await?
    } else {
        return Err("封面地址不支持".to_string());
    };
    tauri::async_runtime::spawn_blocking(move || cover_color_from_bytes(&bytes))
        .await
        .map_err(|err| err.to_string())?
}
