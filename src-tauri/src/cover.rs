use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};

use crate::bili::BILI_UA;
use crate::{ensure_main, http_client, read_body_limited};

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
    read_body_limited(response, COVER_COLOR_MAX_BYTES).await
}

// 统计主要色块：鲜艳、不过暗、靠近画面中心的像素权重更高，再压暗到适合背景的亮度
pub(crate) fn cover_color_from_bytes(bytes: &[u8]) -> Result<String, String> {
    let image = image::load_from_memory(bytes).map_err(|err| format!("封面解码失败：{err}"))?;
    let small = image.thumbnail(32, 32).to_rgba8();
    let (width, height) = small.dimensions();
    // 归一化到中心距离：角落为 1，中心为 0；四周常见的黑边、水印据此降权
    let half_w = (width as f64 - 1.0) / 2.0;
    let half_h = (height as f64 - 1.0) / 2.0;
    let max_dist = (half_w * half_w + half_h * half_h).sqrt().max(1.0);
    let mut buckets = vec![(0f64, 0f64, 0f64, 0f64); 16 * 16 * 16];
    for (x, y, pixel) in small.enumerate_pixels() {
        let [r, g, b, a] = pixel.0;
        if a < 128 {
            continue;
        }
        let max = r.max(g).max(b) as f64 / 255.0;
        let min = r.min(g).min(b) as f64 / 255.0;
        let saturation = if max > 0.0 { (max - min) / max } else { 0.0 };
        let dx = x as f64 - half_w;
        let dy = y as f64 - half_h;
        let distance = (dx * dx + dy * dy).sqrt() / max_dist;
        let center = 1.0 - distance * 0.65;
        // 亮度参与排序：暗色边框即使面积大也会被压下去，避免整块背景取自黑边
        let weight = (0.15 + saturation * 3.0 + max * 0.6) * center;
        let index = (((r >> 4) as usize) << 8) | (((g >> 4) as usize) << 4) | ((b >> 4) as usize);
        let bucket = &mut buckets[index];
        bucket.0 += weight;
        bucket.1 += r as f64 * weight;
        bucket.2 += g as f64 * weight;
        bucket.3 += b as f64 * weight;
    }
    // 先挑有色彩倾向的色块：大面积白底、黑边往往权重最大，但取出来是无意义的灰。
    // 只有找不到彩色块时才退回纯权重最大的桶
    let mut best: Option<(f64, f64, f64, f64)> = None;
    let mut fallback: Option<(f64, f64, f64, f64)> = None;
    for bucket in &buckets {
        if bucket.0 <= 0.0 {
            continue;
        }
        let (r, g, b) = (
            bucket.1 / bucket.0,
            bucket.2 / bucket.0,
            bucket.3 / bucket.0,
        );
        let max = r.max(g).max(b);
        let min = r.min(g).min(b);
        let saturation = if max > 0.0 { (max - min) / max } else { 0.0 };
        let candidate = (bucket.0, r, g, b);
        let fallback_better = match fallback {
            Some(item) => bucket.0 > item.0,
            None => true,
        };
        if fallback_better {
            fallback = Some(candidate);
        }
        // 近灰（白底/黑边）和过暗的色块不参与主色评选
        if saturation >= CHROMATIC_MIN && max >= CHROMATIC_LIGHT {
            let best_better = match best {
                Some(item) => bucket.0 > item.0,
                None => true,
            };
            if best_better {
                best = Some(candidate);
            }
        }
    }
    // 彩色候选的权重要达到最大桶的一定比例才采用，否则退回纯权重最大的桶（黑白封面保持中性）
    let picked = match (best, fallback) {
        (Some(chromatic), Some(fallback)) if chromatic.0 >= fallback.0 * CHROMATIC_SHARE => {
            chromatic
        }
        (_, Some(fallback)) => fallback,
        _ => return Err("封面没有可用的颜色".to_string()),
    };
    cover_hex(
        picked.1.round() as u8,
        picked.2.round() as u8,
        picked.3.round() as u8,
    )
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

// 品牌紫 #6d58f0 约在色相 0.69，命中这个区间的底色会推开，避免按钮和进度条融进背景
const BRAND_HUE: f64 = 0.69;
const BRAND_HUE_GAP: f64 = 0.06;
// 主色候选的门槛：彩度太低（白底/黑边）或过暗的色块不作为主色；
// 同时要求它占的权重要够，避免黑白照片里的一点偏色被当成主题色
const CHROMATIC_MIN: f64 = 0.18;
const CHROMATIC_LIGHT: f64 = 0.12;
const CHROMATIC_SHARE: f64 = 0.45;
// 背景统一压到的相对亮度（sRGB 线性空间）：只压暗、不改色相与饱和度关系。
// 过暗的封面用下限兜住，避免背景黑成一片
const TARGET_LUMA: f64 = 0.045;
const MIN_LUMA: f64 = 0.03;

fn srgb_to_linear(channel: u8) -> f64 {
    let value = channel as f64 / 255.0;
    if value <= 0.04045 {
        value / 12.92
    } else {
        ((value + 0.055) / 1.055).powf(2.4)
    }
}

fn linear_to_srgb(value: f64) -> u8 {
    let encoded = if value <= 0.0031308 {
        value * 12.92
    } else {
        1.055 * value.powf(1.0 / 2.4) - 0.055
    };
    (encoded * 255.0).round().clamp(0.0, 255.0) as u8
}

// 亮度统一：整体压到目标亮度，过暗的封面用下限兜住；色相和饱和度关系原样保留，
// 这样背景看起来就是"同一颜色调暗"，而不是被调成另一种颜色。
// 纯黑封面没有可用颜色时返回错误，由前端保留当前背景
pub(crate) fn cover_hex(r: u8, g: u8, b: u8) -> Result<String, String> {
    let (mut hue, saturation, value) = rgb_to_hsv(r, g, b);
    if (hue - BRAND_HUE).abs() < BRAND_HUE_GAP {
        hue = if hue < BRAND_HUE {
            BRAND_HUE - BRAND_HUE_GAP
        } else {
            BRAND_HUE + BRAND_HUE_GAP
        };
    }
    let (r, g, b) = hsv_to_rgb(hue, saturation, value);
    let (red, green, blue) = (srgb_to_linear(r), srgb_to_linear(g), srgb_to_linear(b));
    let luma = 0.2126 * red + 0.7152 * green + 0.0722 * blue;
    if luma <= 1e-6 {
        return Err("封面没有可用的颜色".to_string());
    }
    let scale = luma.clamp(MIN_LUMA, TARGET_LUMA) / luma;
    Ok(format!(
        "#{:02x}{:02x}{:02x}",
        linear_to_srgb(red * scale),
        linear_to_srgb(green * scale),
        linear_to_srgb(blue * scale)
    ))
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
