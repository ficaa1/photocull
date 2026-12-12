//! Background focus ranking on cached, oriented display previews.
use crate::backend::Backend;
use serde_json::json;
use std::sync::{
    atomic::{AtomicU64, Ordering},
    OnceLock,
};
use tauri::State;

static EPOCH: AtomicU64 = AtomicU64::new(0);
static WORKER: OnceLock<tokio::sync::Semaphore> = OnceLock::new();

#[tauri::command]
pub fn sharpness_cancel() {
    EPOCH.fetch_add(1, Ordering::Relaxed);
}

fn cancelled(epoch: u64) -> bool {
    EPOCH.load(Ordering::Relaxed) != epoch
}

// Match detailScore in renderer/culling.js. Three scanlines keep memory independent of height.
fn measure(
    width: usize,
    height: usize,
    pixels: &[[u8; 4]],
    focus: Option<(f64, f64, f64, f64)>,
    epoch: u64,
) -> Result<f64, String> {
    if width < 3 || height < 3 || pixels.len() != width * height {
        return Err("Preview is too small for focus analysis.".into());
    }
    let bounds = |center: f64, size: f64, length: usize| {
        let radius = size.max(0.12) / 2.0;
        let start = (((center - radius) * length as f64).ceil() as usize).clamp(1, length - 2);
        let end = (((center + radius) * length as f64).floor() as usize).clamp(start, length - 2);
        start..=end
    };
    let (xs, ys) = focus
        .map(|(x, y, w, h)| (bounds(x, w, width), bounds(y, h, height)))
        .unwrap_or((1..=width - 2, 1..=height - 2));
    let samples = (xs.end() - xs.start() + 1) * (ys.end() - ys.start() + 1);
    let mut frame = [0_u32; 4 * 255 + 1];
    let mut region = [0_u32; 4 * 255 + 1];
    let mut gradients = 0.0;
    let mut peak = 0;
    let mut rows = vec![0_i32; width * 3];
    for (y, line) in pixels.chunks_exact(width).enumerate() {
        if y % 32 == 0 && cancelled(epoch) {
            return Err("Focus analysis cancelled.".into());
        }
        let offset = (y % 3) * width;
        for (out, pixel) in rows[offset..].iter_mut().zip(line) {
            *out = 2126 * pixel[0] as i32 + 7152 * pixel[1] as i32 + 722 * pixel[2] as i32;
        }
        if y < 2 {
            continue;
        }
        let prev = &rows[((y - 2) % 3) * width..];
        let row = &rows[((y - 1) % 3) * width..];
        let next = &rows[offset..];
        let in_band = ys.contains(&(y - 1));
        for x in 1..width - 1 {
            let lap = row[x - 1] + row[x + 1] + prev[x] + next[x] - 4 * row[x];
            let magnitude = ((lap.abs() + 5000) / 10000) as usize;
            frame[magnitude] += 1;
            peak = peak.max(magnitude);
            if in_band && xs.contains(&x) {
                region[magnitude] += 1;
                let dx = (row[x + 1] - row[x - 1]) as f64 / 10000.0;
                let dy = (next[x] - prev[x]) as f64 / 10000.0;
                gradients += dx * dx + dy * dy;
            }
        }
    }
    let count = (width - 2) * (height - 2);
    let mut median = 0;
    let mut cumulative = frame[0] as usize;
    while cumulative * 2 < count {
        median += 1;
        cumulative += frame[median] as usize;
    }
    // About two standard deviations of Gaussian noise, capped for uniformly textured areas.
    let floor = (3.0 * median as f64).min(peak as f64 / 2.0);
    let (mut edges, mut noise) = (0.0, 0.0);
    for (i, &hits) in region.iter().enumerate().take(peak + 1) {
        edges += (i as f64 - floor).max(0.0).powi(2) * hits as f64;
        noise += (i as f64).min(floor).powi(2) * hits as f64;
    }
    // For independent grain the two central differences have 4/20 of the Laplacian's noise power.
    Ok((edges + (gradients - noise / 5.0).max(0.0) / 2.0) / samples as f64)
}

#[tauri::command]
pub async fn sharpness_score(
    backend: State<'_, Backend>,
    session: String,
    id: String,
) -> Result<f64, String> {
    let epoch = EPOCH.load(Ordering::Relaxed);
    let _permit = WORKER
        .get_or_init(|| tokio::sync::Semaphore::new(1))
        .acquire()
        .await
        .map_err(|e| e.to_string())?;
    if cancelled(epoch) {
        return Err("Focus analysis cancelled.".into());
    }
    let source = backend
        .call("analysis-source", json!([session, id]))
        .await?;
    if cancelled(epoch) {
        return Err("Focus analysis cancelled.".into());
    }
    if let Some(score) = source["score"].as_f64() {
        return Ok(score);
    }
    let file = source["file"]
        .as_str()
        .ok_or("No cached preview available.")?
        .to_owned();
    let key = source["key"]
        .as_str()
        .ok_or("No photo identity available.")?
        .to_owned();
    let focus = &source["focus"];
    let point = focus["x"].as_f64().zip(focus["y"].as_f64()).map(|(x, y)| {
        (
            x,
            y,
            focus["width"].as_f64().unwrap_or(0.025),
            focus["height"].as_f64().unwrap_or(0.025),
        )
    });
    let score = tauri::async_runtime::spawn_blocking(move || {
        let _priority = BackgroundPriority::new();
        if cancelled(epoch) {
            return Err("Focus analysis cancelled.".to_string());
        }
        let bytes = std::fs::read(file).map_err(|e| e.to_string())?;
        let decoded =
            lightcraft_codecs::decode(&bytes, Default::default()).map_err(|e| e.to_string())?;
        let orientation = lightcraft_geom::Orientation::from_exif(decoded.orientation);
        let image = decoded.to_srgb8().into_oriented(orientation);
        measure(image.width, image.height, &image.data, point, epoch)
    })
    .await
    .map_err(|e| e.to_string())??;
    if cancelled(epoch) {
        return Err("Focus analysis cancelled.".into());
    }
    backend
        .call("analysis-store", json!([session, id, key, score]))
        .await?;
    Ok(score)
}

struct BackgroundPriority;
impl BackgroundPriority {
    fn new() -> Self {
        #[cfg(windows)]
        unsafe {
            SetThreadPriority(GetCurrentThread(), -1);
        }
        Self
    }
}
impl Drop for BackgroundPriority {
    fn drop(&mut self) {
        #[cfg(windows)]
        unsafe {
            SetThreadPriority(GetCurrentThread(), 0);
        }
    }
}
#[cfg(windows)]
#[link(name = "kernel32")]
extern "system" {
    fn GetCurrentThread() -> *mut std::ffi::c_void;
    fn SetThreadPriority(thread: *mut std::ffi::c_void, priority: i32) -> i32;
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn sharp_edges_rank_above_blurred_edges() {
        let (w, h) = (96, 64);
        let sharp: Vec<[u8; 4]> = (0..w * h)
            .map(|i| {
                let v = if ((i % w) / 4 + (i / w) / 4) % 2 == 0 {
                    230
                } else {
                    25
                };
                [v, v, v, 255]
            })
            .collect();
        let mut blurred = sharp.clone();
        for _ in 0..6 {
            let old = blurred.clone();
            for y in 1..h - 1 {
                for x in 1..w - 1 {
                    let i = y * w + x;
                    let v = ((old[i][0] as u16
                        + old[i - 1][0] as u16
                        + old[i + 1][0] as u16
                        + old[i - w][0] as u16
                        + old[i + w][0] as u16)
                        / 5) as u8;
                    blurred[i] = [v, v, v, 255];
                }
            }
        }
        let epoch = EPOCH.load(Ordering::Relaxed);
        assert!(
            measure(w, h, &sharp, None, epoch).unwrap()
                > measure(w, h, &blurred, None, epoch).unwrap() * 4.0
        );
        assert_eq!(
            measure(w, h, &vec![[128, 128, 128, 255]; w * h], None, epoch).unwrap(),
            0.0
        );
    }
    #[test]
    fn focus_region_can_outweigh_a_busy_background() {
        let (w, h) = (160, 100);
        let mut subject = vec![[128, 128, 128, 255]; w * h];
        let mut background = subject.clone();
        for y in 0..h {
            for x in 0..w {
                if (28..52).contains(&x) && (38..62).contains(&y) {
                    let v = if (x / 4) % 2 == 0 { 98 } else { 158 };
                    subject[y * w + x] = [v, v, v, 255];
                } else if x >= 80 {
                    let v = if (x / 4) % 2 == 0 { 18 } else { 238 };
                    background[y * w + x] = [v, v, v, 255];
                }
            }
        }
        let epoch = EPOCH.load(Ordering::Relaxed);
        let score = |pixels: &[[u8; 4]], point| measure(w, h, pixels, point, epoch).unwrap();
        let left = Some((0.25, 0.5, 0.025, 0.025));
        let right = Some((0.75, 0.5, 0.025, 0.025));
        assert!(score(&subject, None) < score(&background, None));
        assert!(score(&subject, left) > score(&background, left));
        assert!(score(&subject, right) < score(&background, right));
        assert!(measure(1, 1, &[], None, epoch).is_err());
        assert!(measure(w, h, &subject, None, epoch.wrapping_add(1)).is_err());
    }

    #[test]
    fn defined_edges_outrank_soft_stripes_with_grain() {
        let (w, h) = (160, 100);
        let mut seed = 82_u32;
        let mut sharp = Vec::new();
        let mut soft = Vec::new();
        for i in 0_usize..w * h {
            seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
            let a = if i % 16 < 8 { 105 } else { 145 };
            let b = 117 + 2 * (i % 16).abs_diff(8) as u8 + (seed >> 27) as u8 - 16;
            sharp.push([a, a, a, 255]);
            soft.push([b, b, b, 255]);
        }
        let epoch = EPOCH.load(Ordering::Relaxed);
        assert!(
            measure(w, h, &sharp, None, epoch).unwrap()
                > measure(w, h, &soft, None, epoch).unwrap()
        );
    }
}
