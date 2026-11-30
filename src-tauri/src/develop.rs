//! RAW development with Lightcraft's engine (https://github.com/storytold/lightcraft, MIT OR Apache-2.0):
//! live previews with histograms, hand-off files for external editors, and exports.
//!
//! The renderer never names a photo's file: photos are addressed by session and id, and the Node backend
//! (`develop-context`) says which file that is, the same way deletion works.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Instant, SystemTime};

use lightcraft_develop::{DevelopSettings, EmbeddedLens, Upright, WbMode, WbScale};
use lightcraft_engine::export::{
    encode_rendered, ExportFormat, ExportOptions, OutputDepth, OutputSpace, Resize,
};
use lightcraft_lensdb::LensDb;
use lightcraft_pipeline::{RenderRequest, SourceInfo, StageCache};
use lightcraft_raster::{Image, Plane, Rgb32f, Rgba8};
use serde::Deserialize;
use serde_json::{json, Value};
use tauri::ipc::Response;
use tauri::{AppHandle, Emitter, Manager, State};

use crate::backend::Backend;
use crate::export_encode::{self, CheckCancelled, ExtraOptions};
use crate::export_icc::{self, TargetProfile};

/// Preview sizes: a quick one while a slider moves, a sharper one once it settles.
const DRAFT_EDGE: usize = 1600;
const SETTLED_EDGE: usize = 2560;
/// Photos whose decoded preview sources stay in memory (about 50–100 MB each).
const KEEP_OPEN: usize = 3;

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

pub struct Engine {
    pub(crate) data_dir: PathBuf,
    photos: Mutex<Vec<Arc<Photo>>>,
    lens_dir: PathBuf,
    lens_db: Mutex<Option<Arc<LensDb>>>,
    lens_downloading: AtomicBool,
    cancel: Arc<AtomicBool>,
    latest_proof: AtomicU64,
    cancelled_proof: AtomicU64,
    export_work: Arc<tokio::sync::Mutex<()>>,
    exporting: AtomicBool,
    busy: AtomicBool,
}

/// A photo opened for development: its bytes, lens correction and decoded preview sources.
struct Photo {
    file: PathBuf,
    stamp: (u64, Option<SystemTime>),
    bytes: Arc<Vec<u8>>,
    lens: Option<EmbeddedLens>,
    lens_name: Option<String>,
    camera: String,
    lens_model: String,
    full_size: (usize, usize),
    lens_db_generation: usize,
    levels: Mutex<HashMap<usize, Arc<Level>>>,
}

struct Level {
    src: Arc<Rgb32f>,
    info: SourceInfo,
    cache: StageCache,
}

/// What the Node backend knows about a photo (`develop-context`).
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Context {
    file: String,
    name: String,
    raw: bool,
    tiff: Option<String>,
    edited_by: Option<String>,
    #[serde(default)]
    linked: bool,
    handoff_stamp: Option<Value>,
}

fn stamp(path: &Path) -> Result<(u64, Option<SystemTime>), String> {
    let m = std::fs::metadata(path).map_err(|e| format!("{}: {e}", path.display()))?;
    Ok((m.len(), m.modified().ok()))
}

impl Photo {
    fn open(file: PathBuf, db: Option<&LensDb>, generation: usize) -> Result<Photo, String> {
        let stamp = stamp(&file)?;
        let bytes = std::fs::read(&file).map_err(|e| format!("{}: {e}", file.display()))?;
        let raw = lightcraft_raw::probe_info(&bytes)
            .map_err(|e| format!("This RAW file could not be read: {e}"))?;
        let meta = lightcraft_meta::extract(&bytes);
        let camera = format!(
            "{} {}",
            meta.make.clone().unwrap_or_default(),
            meta.model.clone().unwrap_or_default()
        )
        .trim()
        .to_string();
        let lens_model = meta.lens_model.clone().unwrap_or_default();
        let (w, h) = raw.developed_size();
        let (lens, lens_name) = match lightcraft_engine::files::embedded_lens(&raw) {
            Some(lens) => (
                Some(lens),
                Some("Correction embedded in the file".to_string()),
            ),
            None => match db {
                Some(db) => (
                    lightcraft_engine::lens_profiles::lookup(
                        db,
                        &meta,
                        w as f64,
                        h as f64,
                        raw.orientation,
                    ),
                    lightcraft_engine::lens_profiles::profile_name(db, &camera, &lens_model),
                ),
                None => (None, None),
            },
        };
        Ok(Photo {
            file,
            stamp,
            bytes: Arc::new(bytes),
            lens,
            lens_name,
            camera,
            lens_model,
            full_size: (w, h),
            lens_db_generation: generation,
            levels: Mutex::default(),
        })
    }

    /// The decoded source fitted to `edge`, built once per photo and size. `usize::MAX` is full resolution,
    /// which is never kept (about 400 MB).
    fn source(&self, edge: usize) -> Result<(Arc<Rgb32f>, SourceInfo), String> {
        let (src, mut info) = lightcraft_engine::files::load_bytes(&self.bytes, edge)?;
        info.lens = self.lens;
        info.native_long = Some(self.full_size.0.max(self.full_size.1));
        Ok((Arc::new(src), info))
    }

    fn level(&self, edge: usize) -> Result<Arc<Level>, String> {
        let mut levels = lock(&self.levels);
        if let Some(level) = levels.get(&edge) {
            return Ok(level.clone());
        }
        let (src, info) = self.source(edge)?;
        let level = Arc::new(Level {
            src,
            info,
            cache: StageCache::default(),
        });
        levels.insert(edge, level.clone());
        Ok(level)
    }
}

/// PhotoCull's starting point for a raw: Lightcraft's raw defaults with sharpening and noise reduction off
/// (Dehancer's guide asks for neither) and the lens profile on.
fn base_settings(info: &SourceInfo) -> DevelopSettings {
    let mut s = DevelopSettings::for_raw(info.as_shot_temp, info.as_shot_tint);
    s.detail.sharpen_amount = 0.0;
    s.detail.nr_color = 0.0;
    s.detail.nr_luminance = 0.0;
    s.detail.nr_outliers = false;
    s.optics.lens_profile = true;
    s
}

fn merge(into: &mut Value, patch: &Value) {
    match (into, patch) {
        (Value::Object(into), Value::Object(patch)) => {
            for (key, value) in patch {
                merge(into.entry(key.clone()).or_insert(Value::Null), value);
            }
        }
        (_, Value::Null) => {}
        (into, patch) => *into = patch.clone(),
    }
}

/// Develop settings for a photo: the base settings with the recipe's (partial, Lightcraft-shaped) settings on top.
fn settings_for(info: &SourceInfo, patch: &Value) -> Result<DevelopSettings, String> {
    let mut value = serde_json::to_value(base_settings(info)).map_err(|e| e.to_string())?;
    merge(&mut value, patch);
    let mut s: DevelopSettings =
        serde_json::from_value(value).map_err(|e| format!("Invalid develop settings: {e}"))?;
    if s.wb.mode == WbMode::Custom {
        s.wb.scale = WbScale::Kelvin;
    }
    lightcraft_pipeline::local::normalize_wb(&mut s, info);
    Ok(s)
}

fn output_space(name: &str) -> OutputSpace {
    match name {
        "displayP3" | "p3" => OutputSpace::DisplayP3,
        "adobeRgb" | "adobergb" => OutputSpace::AdobeRgb,
        "proPhoto" | "prophoto" => OutputSpace::ProPhoto,
        "rec2020" => OutputSpace::Rec2020,
        _ => OutputSpace::Srgb,
    }
}

fn encode_frame(img: &Rgba8) -> Result<Vec<u8>, String> {
    // Preview pixels are sRGB, like the histogram. The webview/OS owns the
    // display transform; embedding the source space also makes this explicit
    // for WKWebView and WebView2 without changing any export encoding.
    static SRGB: std::sync::OnceLock<Vec<u8>> = std::sync::OnceLock::new();
    let icc = SRGB
        .get_or_init(|| lightcraft_codecs::icc::write_named(lightcraft_codecs::NamedSpace::Srgb));
    let e = lightcraft_codecs::EncodeImage::rgba8(img);
    let meta = lightcraft_codecs::EncodeMeta {
        icc: Some(icc),
        ..Default::default()
    };
    lightcraft_codecs::encode_jpeg(&e, 88, lightcraft_codecs::ChromaSubsampling::S420, &meta)
        .map_err(|e| e.to_string())
}

/// One binary reply: a little-endian u32 header length, the JSON header, then the JPEG frame.
fn pack(header: &Value, frame: Vec<u8>) -> Vec<u8> {
    let header = serde_json::to_vec(header).unwrap_or_default();
    let mut out = Vec::with_capacity(4 + header.len() + frame.len());
    out.extend_from_slice(&(header.len() as u32).to_le_bytes());
    out.extend_from_slice(&header);
    out.extend(frame);
    out
}

fn ms(t: Instant) -> f64 {
    (t.elapsed().as_secs_f64() * 1e4).round() / 10.0
}

fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> impl std::future::Future<Output = Result<T, String>> {
    async move {
        tauri::async_runtime::spawn_blocking(f)
            .await
            .map_err(|e| e.to_string())?
    }
}

impl Engine {
    pub fn new(data_dir: PathBuf) -> Engine {
        Engine {
            photos: Mutex::default(),
            lens_dir: data_dir.join("lensfun"),
            data_dir,
            lens_db: Mutex::default(),
            lens_downloading: AtomicBool::new(false),
            cancel: Arc::default(),
            latest_proof: AtomicU64::new(0),
            cancelled_proof: AtomicU64::new(0),
            export_work: Arc::default(),
            exporting: AtomicBool::new(false),
            busy: AtomicBool::new(false),
        }
    }

    fn lens_db(&self) -> (Option<Arc<LensDb>>, usize) {
        let mut db = lock(&self.lens_db);
        if db.is_none() && lightcraft_engine::lensfun_download::installed(&self.lens_dir) {
            match LensDb::load_dir(&self.lens_dir) {
                Ok((loaded, _)) => *db = Some(Arc::new(loaded)),
                Err(e) => {
                    crate::logs::write(&format!("lens database: {e}"));
                    eprintln!("lens database: {e}");
                }
            }
        }
        let generation = db.as_ref().map_or(0, |d| Arc::as_ptr(d) as usize);
        (db.clone(), generation)
    }

    async fn context(backend: &Backend, session: &str, id: &str) -> Result<Context, String> {
        let value = backend
            .call("develop-context", json!([session, id]))
            .await?;
        serde_json::from_value(value).map_err(|e| e.to_string())
    }

    pub(crate) fn reserve_file_job(&self) -> Result<Busy<'_>, String> {
        Busy::take(&self.busy)
    }

    pub(crate) fn cancel_proofs(&self) {
        self.cancelled_proof
            .fetch_max(self.latest_proof.load(Ordering::SeqCst), Ordering::SeqCst);
    }

    async fn begin_export(
        &self,
    ) -> Result<(Busy<'_>, Busy<'_>, tokio::sync::OwnedMutexGuard<()>), String> {
        let busy = self.reserve_file_job()?;
        let exporting = Busy::take(&self.exporting)?;
        self.cancel.store(false, Ordering::SeqCst);
        self.cancel_proofs();
        Ok((busy, exporting, self.export_work.clone().lock_owned().await))
    }

    pub fn clear_photo_cache(&self) {
        lock(&self.photos).clear();
    }

    /// Reuse a decoded RAW while its file and the lens database are unchanged.
    fn photo(self: &Arc<Self>, file: &Path) -> Result<Arc<Photo>, String> {
        let (db, generation) = self.lens_db();
        let current = stamp(file)?;
        {
            let mut photos = lock(&self.photos);
            if let Some(i) = photos.iter().position(|p| {
                p.file == file && p.stamp == current && p.lens_db_generation == generation
            }) {
                let photo = photos.remove(i);
                photos.insert(0, photo.clone());
                return Ok(photo);
            }
        }
        let photo = Arc::new(Photo::open(file.to_path_buf(), db.as_deref(), generation)?);
        let mut photos = lock(&self.photos);
        photos.retain(|p| p.file != file);
        photos.insert(0, photo.clone());
        photos.truncate(KEEP_OPEN);
        Ok(photo)
    }
}

/// Opens a raw for development: sizes, as-shot white balance, lens correction and the base settings.
#[tauri::command]
pub async fn develop_info(
    engine: State<'_, Arc<Engine>>,
    backend: State<'_, Backend>,
    session: String,
    id: String,
) -> Result<Value, String> {
    let ctx = Engine::context(&backend, &session, &id).await?;
    if !ctx.raw {
        return Err("Only RAW files can be developed.".into());
    }
    let engine = engine.inner().clone();
    blocking(move || {
        let photo = engine.photo(Path::new(&ctx.file))?;
        let level = photo.level(DRAFT_EDGE)?;
        let base = serde_json::to_value(base_settings(&level.info)).map_err(|e| e.to_string())?;
        Ok(json!({
            "name": ctx.name,
            "width": photo.full_size.0, "height": photo.full_size.1,
            "camera": photo.camera, "lens": photo.lens_model,
            "lensProfile": photo.lens_name, "lensCorrection": photo.lens.is_some(),
            "lensDatabase": engine.lens_db().0.is_some(),
            "asShot": { "temp": level.info.as_shot_temp, "tint": level.info.as_shot_tint },
            "base": base,
            "tiff": ctx.tiff,
        }))
    })
    .await
}

fn upright_transform(
    src: &Rgb32f,
    info: &SourceInfo,
    settings: &DevelopSettings,
    mode: Upright,
) -> Result<lightcraft_geom::Homography, String> {
    if matches!(mode, Upright::Off | Upright::Guided) {
        return Err("Choose an automatic Upright mode.".into());
    }
    Ok(lightcraft_pipeline::upright::auto_transform(
        src, info, settings, mode,
    ))
}

#[tauri::command]
pub async fn develop_upright(
    engine: State<'_, Arc<Engine>>,
    backend: State<'_, Backend>,
    session: String,
    id: String,
    settings: Value,
    mode: Upright,
) -> Result<lightcraft_geom::Homography, String> {
    let ctx = Engine::context(&backend, &session, &id).await?;
    if !ctx.raw {
        return Err("Only RAW files can be developed.".into());
    }
    let engine = engine.inner().clone();
    blocking(move || {
        let photo = engine.photo(Path::new(&ctx.file))?;
        let level = photo.level(DRAFT_EDGE)?;
        let s = settings_for(&level.info, &settings)?;
        upright_transform(&level.src, &level.info, &s, mode)
    })
    .await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DevelopPreview {
    Crop,
    Guides,
}

/// Renders a preview with `settings` (partial Lightcraft develop settings) and returns
/// `[u32 header length][JSON header with size, histogram and timing][JPEG]`.
#[tauri::command]
pub async fn develop_render(
    engine: State<'_, Arc<Engine>>,
    backend: State<'_, Backend>,
    session: String,
    id: String,
    settings: Value,
    settled: bool,
    preview: Option<DevelopPreview>,
) -> Result<Response, String> {
    let ctx = Engine::context(&backend, &session, &id).await?;
    let engine = engine.inner().clone();
    blocking(move || {
        let photo = engine.photo(Path::new(&ctx.file))?;
        let edge = if settled { SETTLED_EDGE } else { DRAFT_EDGE };
        let t = Instant::now();
        let level = photo.level(edge)?;
        let load_ms = ms(t);
        let mut s = settings_for(&level.info, &settings)?;
        let mut request = RenderRequest::fit(edge, edge);
        let t = Instant::now();
        let constrained_crop = match preview {
            Some(DevelopPreview::Crop) => {
                let frame = lightcraft_pipeline::plan(&level.src, &level.info, &s, &request).frame;
                s.crop.flip_h = false;
                s.crop.flip_v = false;
                request.apply_crop = false;
                Some(frame.crop.rect)
            }
            Some(DevelopPreview::Guides) => {
                s.geometry = Default::default();
                request.apply_crop = false;
                None
            }
            None => None,
        };
        let r =
            lightcraft_pipeline::render_cached(&level.src, &level.info, &s, &request, &level.cache);
        let render_ms = ms(t);
        let frame = encode_frame(&r.image)?;
        let header = json!({
            "width": r.image.width, "height": r.image.height, "edge": edge,
            "loadMs": load_ms, "renderMs": render_ms,
            "constrainedCrop": constrained_crop,
            "histogram": serde_json::to_value(&r.histogram).unwrap_or(Value::Null),
        });
        Ok(Response::new(pack(&header, frame)))
    })
    .await
}

#[cfg(test)]
mod upright_tests {
    use super::*;
    use lightcraft_geom::Point;

    #[test]
    fn vertical_upright_straightens_converging_edges() {
        let (w, h) = (640, 480);
        let mut image = Rgb32f::new(w, h);
        let centre = w as f64 / 2.0;
        let slopes = [-0.23, -0.14, 0.14, 0.23];
        let edge_x = |slope: f64, y: f64| centre + slope * (y + 600.0);
        for (y, row) in image.data.chunks_exact_mut(w).enumerate() {
            for (x, pixel) in row.iter_mut().enumerate() {
                let bright = slopes
                    .iter()
                    .any(|&slope| (x as f64 + 0.5 - edge_x(slope, y as f64 + 0.5)).abs() < 4.0);
                *pixel = [if bright { 0.9 } else { 0.02 }; 3];
            }
        }
        let transform = upright_transform(
            &image,
            &SourceInfo::default(),
            &DevelopSettings::default(),
            Upright::Vertical,
        )
        .unwrap();
        for slope in slopes {
            let point = |y| {
                transform.apply(Point::new(
                    (edge_x(slope, y) - centre) / centre,
                    (y - h as f64 / 2.0) / centre,
                ))
            };
            let (top, bottom) = (point(60.0), point(420.0));
            assert!((bottom.y - top.y).abs() > 0.5);
            assert!((bottom.x - top.x).abs() < 0.035 * (bottom.y - top.y).abs());
        }
    }
}

fn known_handoff(tiff: Option<&str>) -> Result<PathBuf, String> {
    let path = PathBuf::from(tiff.ok_or("Develop a hand-off file for this photo first.")?);
    let meta = std::fs::symlink_metadata(&path).map_err(|e| e.to_string())?;
    if !path.is_absolute()
        || !meta.is_file()
        || meta.file_type().is_symlink()
        || !path.extension().is_some_and(|s| {
            s.eq_ignore_ascii_case("tif")
                || s.eq_ignore_ascii_case("tiff")
                || s.eq_ignore_ascii_case("png")
                || s.eq_ignore_ascii_case("jpg")
                || s.eq_ignore_ascii_case("jpeg")
        })
    {
        return Err("This photo has no regular hand-off image.".into());
    }
    Ok(path)
}

fn finished_preview(bytes: &[u8], edge: usize) -> Result<Rgba8, String> {
    let decoded =
        lightcraft_codecs::decode(bytes, Default::default()).map_err(|e| e.to_string())?;
    let orientation = lightcraft_geom::Orientation::from_exif(decoded.orientation);
    let img = decoded.to_srgb8().into_oriented(orientation);
    let scale = (edge as f64 / img.width.max(img.height) as f64).min(1.0);
    Ok(resize_rgba(
        &img,
        (img.width as f64 * scale).round().max(1.0) as usize,
        (img.height as f64 * scale).round().max(1.0) as usize,
    ))
}

/// Finished TIFF pixels, without applying the RAW develop settings a second time.
#[tauri::command]
pub async fn develop_result(
    backend: State<'_, Backend>,
    session: String,
    id: String,
) -> Result<Response, String> {
    let ctx = Engine::context(&backend, &session, &id).await?;
    blocking(move || {
        let path = known_handoff(ctx.tiff.as_deref())?;
        let t = Instant::now();
        let bytes = std::fs::read(&path).map_err(|e| e.to_string())?;
        let img = finished_preview(&bytes, SETTLED_EDGE)?;
        let header = json!({"width": img.width, "height": img.height, "loadMs": ms(t), "renderMs": 0, "histogram": null});
        Ok(Response::new(pack(&header, encode_frame(&img)?)))
    }).await
}

#[tauri::command]
pub async fn reveal_develop(
    app: AppHandle,
    backend: State<'_, Backend>,
    session: String,
    id: String,
) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    let ctx = Engine::context(&backend, &session, &id).await?;
    let path = known_handoff(ctx.tiff.as_deref())?;
    app.opener()
        .reveal_item_in_dir(path)
        .map_err(|e| e.to_string())
}

#[derive(Deserialize)]
pub struct TiffItem {
    id: String,
    settings: Value,
}

#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct TiffOptions {
    format: Option<String>,
    compression: Option<String>,
    jpeg_quality: Option<u8>,
    color_space: String,
    bit_depth: Option<u8>,
    /// Explicit consent to replace only this photo's own TIFF (including its external edit).
    replace: bool,
}

fn emit_progress(app: &AppHandle, event: &str, payload: Value) {
    let _ = app.emit(event, payload);
}

/// Busy flag for the batch jobs, so only one runs at a time.
pub(crate) struct Busy<'a>(&'a AtomicBool);
impl<'a> Busy<'a> {
    fn take(flag: &'a AtomicBool) -> Result<Busy<'a>, String> {
        if flag.swap(true, Ordering::SeqCst) {
            return Err("PhotoCull is already developing or exporting photos.".into());
        }
        Ok(Busy(flag))
    }
}
impl Drop for Busy<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

fn render_full(
    photo: &Photo,
    settings: &Value,
    space: OutputSpace,
    depth: OutputDepth,
    size: Option<(usize, usize)>,
) -> Result<lightcraft_pipeline::Rendered, String> {
    let (src, info) = photo.source(usize::MAX)?;
    let s = settings_for(&info, settings)?;
    let (w, h) = size.unwrap_or((src.width, src.height));
    let mut req = RenderRequest::fit(w, h);
    req.space = space;
    req.depth = depth;
    Ok(lightcraft_pipeline::render(&src, &info, &s, &req))
}

fn photo_metadata(photo: &Photo) -> lightcraft_meta::Metadata {
    let mut meta = lightcraft_meta::extract(&photo.bytes);
    meta.software = Some(format!("PhotoCull {}", env!("CARGO_PKG_VERSION")));
    // the pixels are written upright
    meta.orientation = Some(lightcraft_geom::Orientation::Normal);
    meta
}

/// Develops photos to TIFFs in `folder` (named after the RAW) for an external editor. Existing TIFFs are kept
/// unless `replace`: they may already hold external edits. Unrelated TIFFs always get unique names.
#[tauri::command]
pub async fn develop_tiffs(
    app: AppHandle,
    engine: State<'_, Arc<Engine>>,
    backend: State<'_, Backend>,
    session: String,
    folder: String,
    items: Vec<TiffItem>,
    options: TiffOptions,
) -> Result<Value, String> {
    let format = match options.format.as_deref().unwrap_or("tiff") {
        "tiff" => ExportFormat::Tiff,
        "png" => ExportFormat::Png,
        "jpeg" => ExportFormat::Jpeg,
        _ => return Err("Invalid hand-off format.".into()),
    };
    let depth = options.bit_depth.unwrap_or(16);
    if ![8, 16].contains(&depth)
        || format == ExportFormat::Jpeg && depth != 8
        || options
            .jpeg_quality
            .is_some_and(|q| !(1..=100).contains(&q))
    {
        return Err("Invalid hand-off depth or quality.".into());
    }
    let compression = match options.compression.as_deref().unwrap_or("none") {
        "none" => lightcraft_codecs::TiffCompression::None,
        "lzw" => lightcraft_codecs::TiffCompression::Lzw,
        "deflate" => lightcraft_codecs::TiffCompression::Deflate,
        _ => return Err("Invalid hand-off compression.".into()),
    };
    let folder = PathBuf::from(folder);
    if !folder.is_dir() {
        return Err("That folder does not exist.".into());
    }
    let _busy = engine.reserve_file_job()?;
    let plan = backend
        .call(
            "develop-plan",
            json!([
                session,
                items.iter().map(|i| &i.id).collect::<Vec<_>>(),
                folder.to_string_lossy(),
                format.extension()
            ]),
        )
        .await?;
    let mut jobs = Vec::new();
    for item in items {
        let ctx = Engine::context(&backend, &session, &item.id).await?;
        let row = plan
            .as_array()
            .and_then(|rows| {
                rows.iter()
                    .find(|r| r["id"].as_str() == Some(item.id.as_str()))
            })
            .cloned()
            .ok_or("Missing TIFF destination.")?;
        jobs.push((item, ctx, row));
    }
    let ids: Vec<_> = jobs.iter().map(|(item, _, _)| item.id.clone()).collect();
    backend
        .call("handoff-prepare", json!([session, ids]))
        .await?;
    let engine_ref = engine.inner().clone();
    let total = jobs.len();
    let results = blocking(move || {
        let engine = engine_ref;
        engine.cancel.store(false, Ordering::SeqCst);
        let space = output_space(&options.color_space);
        let depth = options.bit_depth.unwrap_or(16);
        let mut results = Vec::new();
        for (i, (item, ctx, row)) in jobs.into_iter().enumerate() {
            if engine.cancel.load(Ordering::SeqCst) {
                results.push(json!({ "id": item.id, "status": "cancelled" }));
                continue;
            }
            emit_progress(&app, "develop-progress", json!({ "done": i, "total": total, "name": ctx.name }));
            let out = PathBuf::from(row["tiff"].as_str().unwrap_or_default());
            let t = Instant::now();
            let result = (|| -> Result<&'static str, String> {
                if !ctx.raw {
                    return Err("Only RAW files can be developed.".into());
                }
                if let Some(error) = row["error"].as_str() { return Err(error.into()); }
                let own = row["own"].as_bool() == Some(true);
                if let Ok(existing) = std::fs::symlink_metadata(&out) {
                    if !own { return Err("A TIFF appeared at this destination. Send again to choose a unique name.".into()); }
                    if !existing.is_file() || existing.file_type().is_symlink() { return Err("Destination is not a regular file.".into()); }
                    if !options.replace { return Ok("exists"); }
                }
                let photo = engine.photo(Path::new(&ctx.file))?;
                let r = render_full(&photo, &item.settings, space, if depth == 16 { OutputDepth::U16 } else { OutputDepth::U8 }, None)?;
                let o = ExportOptions {
                    format,
                    quality: options.jpeg_quality.unwrap_or(90),
                    bit_depth: Some(depth),
                    color_space: space,
                    tiff_compression: compression,
                    ..Default::default()
                };
                let bytes = encode_rendered(&r, &o, Some(&photo_metadata(&photo)))?;
                let partial = out.with_extension(format!("{}.partial", format.extension()));
                use std::io::Write;
                let mut file = std::fs::OpenOptions::new().write(true).create_new(true).open(&partial).map_err(|e| format!("{}: {e}", partial.display()))?;
                let write = file.write_all(&bytes).and_then(|_| file.sync_all());
                drop(file);
                let published = write.map_err(|e| e.to_string()).and_then(|_| publish_export(&partial, &out, own && options.replace));
                if published.is_err() { let _ = std::fs::remove_file(&partial); }
                published?;
                Ok("developed")
            })();
            results.push(match result {
                Ok(status) => json!({ "id": item.id, "status": status, "tiff": out.to_string_lossy(), "ms": ms(t) }),
                Err(error) => json!({ "id": item.id, "status": "failed", "error": error }),
            });
        }
        emit_progress(&app, "develop-progress", json!({ "done": total, "total": total }));
        Ok(results)
    })
    .await;
    let released = backend.call("handoff-release", json!([session, ids])).await;
    let results = results?;
    released?;
    for r in &results {
        if let (Some(id), Some(tiff)) = (r["id"].as_str(), r["tiff"].as_str()) {
            // Reopening a recorded file does not change its edit/export status or canonical cleanup path.
            if r["status"] == "exists" {
                let previous = backend.call("develop-get", json!([session, id])).await?;
                if previous["tiff"].as_str() == Some(tiff) {
                    continue;
                }
            }
            backend
                .call("develop-mark", json!([session, id, { "tiff": tiff }]))
                .await?;
        }
    }
    Ok(json!({ "results": results }))
}

#[tauri::command]
pub fn develop_cancel(engine: State<'_, Arc<Engine>>) {
    engine.cancel.store(true, Ordering::SeqCst);
}

/// Serialize cleanup with rendering, export and external-edit jobs.
#[tauri::command]
pub async fn clean_handoffs(
    engine: State<'_, Arc<Engine>>,
    backend: State<'_, Backend>,
    session: String,
    token: String,
    allow_unexported: bool,
) -> Result<Value, String> {
    let _busy = Busy::take(&engine.busy)?;
    backend
        .call("handoff-clean", json!([session, token, allow_unexported]))
        .await
}

/// Launch only a saved editor, and mark each hand-off when its change is detected.
#[tauri::command]
pub async fn edit_external(
    engine: State<'_, Arc<Engine>>,
    backend: State<'_, Backend>,
    session: String,
    ids: Vec<String>,
    editor_id: String,
) -> Result<Value, String> {
    let editor: crate::external::Editor =
        serde_json::from_value(backend.call("editor-context", json!([editor_id])).await?)
            .map_err(|e| e.to_string())?;
    if ids.is_empty() || ids.len() > 100_000 {
        return Err("Choose photos to edit.".into());
    }
    let engine = engine.inner().clone();
    let _busy = Busy::take(&engine.busy)?;
    let mut files = Vec::new();
    for id in &ids {
        let ctx = Engine::context(&backend, &session, id).await?;
        let file = known_handoff(ctx.tiff.as_deref())?;
        if ctx.linked {
            let folder = file.parent().ok_or("The linked edit has no folder.")?;
            let extension = match file
                .extension()
                .and_then(|s| s.to_str())
                .unwrap_or("")
                .to_ascii_lowercase()
                .as_str()
            {
                "png" => "png",
                "jpg" | "jpeg" => "jpg",
                _ => "tif",
            };
            let plan = backend
                .call(
                    "develop-plan",
                    json!([session, [id], folder.to_string_lossy(), extension]),
                )
                .await?;
            if let Some(error) = plan[0]["error"].as_str() {
                return Err(error.into());
            }
            let target = PathBuf::from(
                plan[0]["tiff"]
                    .as_str()
                    .ok_or("Missing edit copy destination.")?,
            );
            let source = file.clone();
            let destination = target.clone();
            blocking(move || copy_linked_edit(&source, &destination)).await?;
            backend.call("develop-mark", json!([session, id, {"tiff": target.to_string_lossy(), "editedBy": ctx.edited_by}])).await?;
            files.push(target);
        } else {
            files.push(file);
        }
    }
    engine.cancel.store(false, Ordering::SeqCst);
    let cancel = engine.cancel.clone();
    backend
        .call("handoff-prepare", json!([session, ids]))
        .await?;
    let editor_id = editor.id.clone();
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let task = tauri::async_runtime::spawn_blocking(move || {
        crate::external::run(&editor, &files, &cancel, |index| {
            let _ = tx.send(index);
        })
    });
    let mut edited = Vec::new();
    let mut error = None;
    while let Some(index) = rx.recv().await {
        let id = &ids[index];
        match backend
            .call(
                "develop-mark",
                json!([session, id, { "editedBy": editor_id }]),
            )
            .await
        {
            Ok(_) => edited.push(id.clone()),
            Err(e) => error = Some(e),
        }
    }
    let result = task.await.map_err(|e| e.to_string());
    backend
        .call("handoff-release", json!([session, ids]))
        .await?;
    result??;
    if let Some(e) = error {
        return Err(e);
    }
    Ok(json!({ "edited": !edited.is_empty(), "ids": edited }))
}

fn copy_linked_edit(source: &Path, destination: &Path) -> Result<(), String> {
    let before = stamp(source)?;
    let mut input = std::fs::File::open(source).map_err(|e| e.to_string())?;
    let mut output = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(destination)
        .map_err(|e| e.to_string())?;
    let copied = std::io::copy(&mut input, &mut output)
        .and_then(|_| output.sync_all())
        .map_err(|e| e.to_string());
    drop(output);
    let result = copied.and_then(|_| {
        if stamp(source)? == before {
            Ok(())
        } else {
            Err("The linked edit changed while copying; try again.".into())
        }
    });
    if result.is_err() {
        let _ = std::fs::remove_file(destination);
    }
    result
}

#[derive(Deserialize)]
pub struct ExportItem {
    id: String,
    settings: Value,
    dest: String,
    /// Export the externally edited image instead of developing the RAW.
    #[serde(default)]
    edited: bool,
}

#[derive(Deserialize)]
pub struct ExportSource {
    id: String,
    settings: Value,
    edited: bool,
}

#[derive(Deserialize)]
pub struct ExportPresetJob {
    destinations: Vec<Option<String>>,
    options: Value,
    overwrite: bool,
}

fn resize_rgba(img: &Rgba8, w: usize, h: usize) -> Rgba8 {
    if img.width == w && img.height == h {
        return img.clone();
    }
    let mut f = lightcraft_raster::Image::<[f32; 4]>::new(img.width, img.height);
    for (d, s) in f.data.iter_mut().zip(&img.data) {
        *d = s.map(|v| v as f32 / 255.0);
    }
    let g = lightcraft_raster::resample::resize(
        &f,
        w,
        h,
        lightcraft_raster::resample::Filter::Lanczos3,
    );
    let mut out = Rgba8::new(g.width, g.height);
    for (d, s) in out.data.iter_mut().zip(&g.data) {
        *d = s.map(|v| (v * 255.0).round().clamp(0.0, 255.0) as u8);
    }
    out
}

fn resize_working(
    image: Rgb32f,
    alpha: Option<Plane>,
    resize: Option<Resize>,
) -> (Rgb32f, Option<Plane>) {
    use lightcraft_raster::resample::{resize as resample, Filter};
    let Some(resize) = resize else {
        return (image, alpha);
    };
    let (width, height) = resize.apply(image.width as f64, image.height as f64);
    if (width, height) == (image.width, image.height) {
        return (image, alpha);
    }
    let Some(alpha) = alpha else {
        return (resample(&image, width, height, Filter::Lanczos3), None);
    };
    let premultiplied = Image {
        width: image.width,
        height: image.height,
        data: image
            .data
            .into_iter()
            .zip(alpha.data)
            .map(|([r, g, b], a)| {
                let a = a.clamp(0.0, 1.0);
                [r * a, g * a, b * a, a]
            })
            .collect(),
    };
    let resized = resample(&premultiplied, width, height, Filter::Lanczos3);
    drop(premultiplied);
    let mut image = Rgb32f::new(width, height);
    let mut alpha = Plane::new(width, height);
    for ((rgb, coverage), [r, g, b, a]) in
        image.data.iter_mut().zip(&mut alpha.data).zip(resized.data)
    {
        if a > 1e-6 {
            *rgb = [r / a, g / a, b / a];
        }
        *coverage = a.clamp(0.0, 1.0);
    }
    (image, Some(alpha))
}

/// Convert decoded, already finished pixels without running the develop tone/color pipeline again.
fn encode_finished(
    bytes: &[u8],
    o: &ExportOptions,
    extra: &crate::export_encode::ExtraOptions,
    meta: Option<&lightcraft_meta::Metadata>,
    profile: Option<&TargetProfile>,
    check: CheckCancelled<'_>,
) -> Result<Vec<u8>, String> {
    use lightcraft_engine::export::{DeepImage, DeepSamples};
    let mut decoded =
        lightcraft_codecs::decode(bytes, Default::default()).map_err(|e| e.to_string())?;
    check()?;
    let orientation = lightcraft_geom::Orientation::from_exif(decoded.orientation);
    // Profileless Dehancer TIFFs are interpreted as sRGB by the decoder. Honor a real ICC when present.
    if profile.is_none()
        && o.effective_depth() == OutputDepth::U8
        && o.effective_space() == OutputSpace::Srgb
    {
        let img = decoded.to_srgb8().into_oriented(orientation);
        check()?;
        let img = match o.resize {
            Some(r) => {
                let (w, h) = r.apply(img.width as f64, img.height as f64);
                resize_rgba(&img, w, h)
            }
            None => img,
        };
        check()?;
        return export_encode::encode_pixels(&img, o, extra, meta, check);
    }
    // Lightcraft composites any alpha left on the decoded image into the working RGB.
    let alpha = if profile.is_some()
        && (matches!(o.format, ExportFormat::Png | ExportFormat::Tiff)
            || o.format == ExportFormat::Jxl && o.jxl_lossless)
    {
        decoded
            .alpha
            .take()
            .map(|alpha| alpha.into_oriented(orientation))
    } else {
        None
    };
    let img = decoded.to_working().into_oriented(orientation);
    drop(decoded);
    check()?;
    let (img, alpha) = resize_working(img, alpha, o.resize);
    check()?;
    if let Some(profile) = profile {
        let deep = DeepImage {
            width: img.width,
            height: img.height,
            space: OutputSpace::Rec2020,
            samples: DeepSamples::F32(img.data.into_flattened()),
        };
        return export_encode::encode_profile(
            &deep,
            alpha.as_ref(),
            o,
            extra,
            profile,
            meta,
            check,
        );
    }
    let space = o.effective_space();
    let matrix = space.from_working();
    let linear = matches!(
        o.effective_depth(),
        OutputDepth::F32Linear | OutputDepth::F32Hdr
    );
    let values: Vec<f32> = img
        .data
        .iter()
        .flat_map(|p| {
            (0..3).map(move |i| {
                let v = matrix[i][0] * p[0] + matrix[i][1] * p[1] + matrix[i][2] * p[2];
                if linear {
                    v.max(0.0)
                } else {
                    space.trc().encode(v)
                }
            })
        })
        .collect();
    let samples = if linear {
        DeepSamples::F32(values)
    } else {
        DeepSamples::U16(
            values
                .into_iter()
                .map(|v| (v * 65535.0).round().clamp(0.0, 65535.0) as u16)
                .collect(),
        )
    };
    let deep = DeepImage {
        width: img.width,
        height: img.height,
        space,
        samples,
    };
    if o.effective_depth() == OutputDepth::U8 {
        export_encode::encode_pixels(&deep.to_rgba8(), o, extra, meta, check)
    } else {
        export_encode::encode_deep(&deep, o, extra, meta, check)
    }
}

/// Nonempty preset fields replace existing values; keywords merge, then the policy filters them.
fn export_metadata(
    mut m: lightcraft_meta::Metadata,
    o: &ExportOptions,
    overrides: Option<&Value>,
    size: (usize, usize),
) -> Option<lightcraft_meta::Metadata> {
    use lightcraft_engine::export::MetadataPolicy;
    if let Some(v) = overrides {
        for (key, dest) in [
            ("creator", &mut m.artist),
            ("copyright", &mut m.copyright),
            ("title", &mut m.title),
            ("caption", &mut m.caption),
        ] {
            if let Some(text) = v[key].as_str().filter(|s| !s.trim().is_empty()) {
                *dest = Some(text.trim().to_string());
            }
        }
        if let Some(keys) = v["keywords"].as_array() {
            for key in keys
                .iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                if !m.keywords.iter().any(|k| k == key) {
                    m.keywords.push(key.to_string());
                }
            }
        }
    }
    m.orientation = Some(lightcraft_geom::Orientation::Normal);
    m.width = Some(size.0 as u32);
    m.height = Some(size.1 as u32);
    m.software = Some(format!("PhotoCull {}", env!("CARGO_PKG_VERSION")));
    match o.metadata {
        MetadataPolicy::All => {}
        MetadataPolicy::AllExceptCamera => {
            m.make = None;
            m.model = None;
            m.serial_number = None;
            m.lens_make = None;
            m.lens_model = None;
            m.lens_serial_number = None;
            m.lens_spec = None;
            m.iso = None;
            m.f_number = None;
            m.exposure_time = None;
            m.focal_length = None;
            m.focal_length_35mm = None;
            m.flash = None;
            m.exposure_bias = None;
            m.exposure_program = None;
            m.metering_mode = None;
            m.white_balance = None;
            m.focus = None;
        }
        MetadataPolicy::Copyright => {
            m = lightcraft_meta::Metadata {
                artist: m.artist,
                copyright: m.copyright,
                copyright_marked: m.copyright_marked,
                usage_terms: m.usage_terms,
                copyright_url: m.copyright_url,
                ..Default::default()
            };
        }
        MetadataPolicy::None => return None,
    }
    if o.remove_location {
        m.gps = None;
        m.sublocation = None;
        m.city = None;
        m.state = None;
        m.country = None;
    }
    Some(m)
}

/// Publish a complete staging file, retaining the prior destination on any failure.
fn publish_export(partial: &Path, dest: &Path, overwrite: bool) -> Result<(), String> {
    if overwrite {
        return std::fs::rename(partial, dest).map_err(|e| e.to_string());
    }
    match std::fs::hard_link(partial, dest) {
        Ok(()) => {
            let _ = std::fs::remove_file(partial);
            Ok(())
        }
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => Err(e.to_string()),
        Err(_) => {
            // exFAT/FAT have no hard links. Claim a new name, then replace only our placeholder.
            std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(dest)
                .map_err(|e| e.to_string())?;
            if let Err(e) = std::fs::rename(partial, dest) {
                let _ = std::fs::remove_file(dest);
                return Err(e.to_string());
            }
            Ok(())
        }
    }
}

pub(crate) async fn export_card_roots(backend: &Backend) -> Result<Vec<PathBuf>, String> {
    #[derive(Deserialize)]
    struct Device {
        root: PathBuf,
        camera: Option<bool>,
    }
    #[derive(Deserialize)]
    struct Snapshot {
        devices: Vec<Device>,
    }
    let snapshot: Snapshot = serde_json::from_value(backend.call("devices", json!([])).await?)
        .map_err(|e| e.to_string())?;
    let settings = backend.call("settings", json!([])).await?;
    let mut roots: Vec<PathBuf> =
        serde_json::from_value(settings["manualCards"].clone()).map_err(|e| e.to_string())?;
    roots.extend(
        snapshot
            .devices
            .into_iter()
            .filter(|d| d.camera != Some(false))
            .map(|d| d.root),
    );
    roots.retain(|root| root.is_absolute());
    Ok(roots)
}

fn resolve_export_folder(folder: &Path) -> Result<PathBuf, String> {
    match dunce::canonicalize(folder) {
        Ok(resolved) => Ok(resolved),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            let parent = folder.parent().ok_or_else(|| e.to_string())?;
            Ok(resolve_export_folder(parent)?
                .join(folder.file_name().ok_or("Invalid export folder.")?))
        }
        Err(e) => Err(format!("{}: {e}", folder.display())),
    }
}

async fn resolved_card_roots(backend: &Backend) -> Result<Arc<Vec<PathBuf>>, String> {
    let mut roots = export_card_roots(backend).await?;
    let resolved = roots
        .iter()
        .filter_map(|root| resolve_export_folder(root).ok())
        .collect::<Vec<_>>();
    roots.extend(resolved);
    roots.sort_unstable();
    roots.dedup();
    Ok(Arc::new(roots))
}

fn checked_export_folder(folder: &Path, card_roots: &[PathBuf]) -> Result<PathBuf, String> {
    let on_card = |dir: &Path| {
        card_roots.iter().any(|root| {
            dir.starts_with(root)
                || cfg!(windows)
                    && dir.ancestors().any(|parent| {
                        parent
                            .to_string_lossy()
                            .eq_ignore_ascii_case(&root.to_string_lossy())
                    })
        })
    };
    let error = "Choose a destination that isn't on a camera card.";
    if on_card(folder) {
        return Err(error.into());
    }
    let resolved = resolve_export_folder(folder)?;
    if on_card(&resolved) {
        return Err(error.into());
    }
    Ok(resolved)
}

/// Exports photos to the given destinations (planned by the Node backend). Existing files follow `conflict`:
/// "skip" leaves them, "overwrite" replaces them; unique names are planned beforehand.
#[tauri::command]
pub async fn export_photos(
    app: AppHandle,
    engine: State<'_, Arc<Engine>>,
    backend: State<'_, Backend>,
    session: String,
    items: Vec<ExportItem>,
    options: Value,
    overwrite: bool,
    metadata_overrides: Option<Value>,
) -> Result<Value, String> {
    let (_busy, _exporting, _work) = engine.begin_export().await?;
    let card_roots = resolved_card_roots(&backend).await?;
    let (options, profile) = blocking(move || {
        let profile = export_icc::prepare(&options)?;
        Ok((options, profile))
    })
    .await?;
    check_export_destinations(
        items.iter().map(|item| item.dest.as_str()),
        profile.iter().map(|p| p.path.as_path()),
        &card_roots,
    )?;
    let (results, exported) = run_export(
        &app,
        engine.inner(),
        &backend,
        &session,
        ExportJob {
            items,
            options,
            overwrite,
            profile,
            card_roots,
        },
        metadata_overrides,
        None,
    )
    .await?;
    Ok(export_response(&backend, &session, json!({ "results": results }), exported).await)
}

#[tauri::command]
pub async fn export_photo_batch(
    app: AppHandle,
    engine: State<'_, Arc<Engine>>,
    backend: State<'_, Backend>,
    session: String,
    sources: Vec<ExportSource>,
    presets: Vec<ExportPresetJob>,
    metadata_overrides: Option<Value>,
) -> Result<Value, String> {
    if !(2..=100).contains(&presets.len())
        || presets
            .iter()
            .any(|p| p.destinations.len() != sources.len())
    {
        return Err("Invalid export preset batch.".into());
    }
    let (_busy, _exporting, _work) = engine.begin_export().await?;
    let card_roots = resolved_card_roots(&backend).await?;
    let (presets, profiles) = blocking(move || {
        let profiles = export_icc::prepare_batch(presets.iter().map(|p| &p.options))?;
        Ok((presets, profiles))
    })
    .await?;
    check_export_destinations(
        presets
            .iter()
            .flat_map(|p| p.destinations.iter().filter_map(Option::as_deref)),
        profiles
            .iter()
            .flatten()
            .map(|profile| profile.path.as_path()),
        &card_roots,
    )?;
    let preset_count = presets.len();
    let mut completed = Vec::with_capacity(preset_count);
    let mut handoffs: HashMap<String, Value> = HashMap::new();
    for (index, (preset, profile)) in presets.into_iter().zip(profiles).enumerate() {
        if engine.cancel.load(Ordering::SeqCst) {
            break;
        }
        let items: Vec<_> = sources
            .iter()
            .zip(preset.destinations)
            .filter_map(|(source, dest)| {
                dest.map(|dest| ExportItem {
                    id: source.id.clone(),
                    settings: source.settings.clone(),
                    dest,
                    edited: source.edited,
                })
            })
            .collect();
        export_progress(&app, Some(index), 0, items.len(), None);
        let job = ExportJob {
            items,
            options: preset.options,
            overwrite: preset.overwrite,
            profile,
            card_roots: Arc::clone(&card_roots),
        };
        match run_export(
            &app,
            engine.inner(),
            &backend,
            &session,
            job,
            metadata_overrides.clone(),
            Some(index),
        )
        .await
        {
            Ok((results, exported)) => {
                let records: HashMap<_, _> = exported
                    .into_iter()
                    .filter_map(|e| {
                        let id = e["id"].as_str()?.to_owned();
                        Some((id, e))
                    })
                    .collect();
                // Every preset must publish the same version of the hand-off before cleanup.
                if index == 0 {
                    handoffs = records;
                } else {
                    handoffs.retain(|id, record| records.get(id) == Some(&*record));
                }
                completed.push(json!({ "results": results }));
            }
            Err(error) => {
                handoffs.clear();
                completed.push(json!({ "error": error }));
            }
        }
    }
    if completed.len() != preset_count {
        handoffs.clear();
    }
    let cancelled = engine.cancel.load(Ordering::SeqCst);
    let result = json!({ "presets": completed, "cancelled": cancelled });
    Ok(export_response(&backend, &session, result, handoffs.into_values().collect()).await)
}

fn check_export_destinations<'a>(
    paths: impl IntoIterator<Item = &'a str>,
    profile_paths: impl IntoIterator<Item = &'a Path>,
    card_roots: &[PathBuf],
) -> Result<(), String> {
    let protected: std::collections::HashSet<_> = profile_paths
        .into_iter()
        .map(|p| dunce::simplified(p).to_string_lossy().to_lowercase())
        .collect();
    let mut destinations = std::collections::HashSet::new();
    for file in paths {
        let dest = Path::new(file);
        if !dest.is_absolute() {
            return Err("Export destinations must be absolute and unique.".into());
        }
        let parent = dest.parent().ok_or("Invalid export destination.")?;
        let resolved = checked_export_folder(parent, card_roots)?
            .join(dest.file_name().ok_or("Invalid export filename.")?);
        let key = resolved.to_string_lossy().to_lowercase();
        if protected.contains(&key) {
            return Err("Export cannot replace an ICC profile.".into());
        }
        if !destinations.insert(key) {
            return Err("Export destinations must be absolute and unique.".into());
        }
    }
    Ok(())
}

fn export_progress(
    app: &AppHandle,
    preset_index: Option<usize>,
    done: usize,
    total: usize,
    name: Option<&str>,
) {
    let mut progress = json!({ "done": done, "total": total, "name": name });
    if let Some(index) = preset_index {
        progress["presetIndex"] = json!(index);
    }
    emit_progress(app, "export-progress", progress);
}

async fn export_response(
    backend: &Backend,
    session: &str,
    mut result: Value,
    exported: Vec<Value>,
) -> Value {
    match backend
        .call("handoff-exported", json!([session, exported]))
        .await
    {
        Ok(cleanup) => {
            result["cleanup"] = cleanup;
            result["cleanupWarning"] = Value::Null;
        }
        Err(error) => {
            result["cleanup"] = Value::Null;
            result["cleanupWarning"] = json!(error);
        }
    }
    result
}

struct ExportJob {
    items: Vec<ExportItem>,
    options: Value,
    overwrite: bool,
    profile: Option<Arc<TargetProfile>>,
    card_roots: Arc<Vec<PathBuf>>,
}

struct PreparedExport {
    options: ExportOptions,
    extra: ExtraOptions,
    profile: Option<Arc<TargetProfile>>,
}

fn prepare_export(
    engine: &Engine,
    mut options: Value,
    profile: Option<Arc<TargetProfile>>,
) -> Result<(PreparedExport, Option<PathBuf>), String> {
    // Lightcraft's command params use lowercase, but TiffCompression's serde variants are capitalized.
    if let Some(value) = options.get_mut("tiffCompression") {
        if let Some(name) = value.as_str() {
            *value = json!(match name.to_ascii_lowercase().as_str() {
                "none" => "None",
                "deflate" => "Deflate",
                "lzw" => "Lzw",
                "packbits" => "PackBits",
                _ => name,
            });
        }
    }
    let watermark: crate::watermark::Settings = serde_json::from_value(
        options
            .as_object_mut()
            .ok_or("Invalid export options.")?
            .remove("watermark")
            .unwrap_or_else(|| json!({})),
    )
    .map_err(|e| format!("Invalid watermark: {e}"))?;
    if profile.is_some() {
        options["colorSpace"] = json!("rec2020");
    }
    let mut extra: ExtraOptions = serde_json::from_value(options.clone())
        .map_err(|e| format!("Invalid encoder settings: {e}"))?;
    let o: ExportOptions =
        serde_json::from_value(options).map_err(|e| format!("Invalid export settings: {e}"))?;
    if !matches!(
        o.format,
        ExportFormat::Jpeg
            | ExportFormat::Png
            | ExportFormat::Tiff
            | ExportFormat::Webp
            | ExportFormat::Avif
            | ExportFormat::Jxl
    ) {
        return Err("Unsupported export format.".into());
    }
    if !(1..=100).contains(&o.quality)
        || o.ppi == 0
        || o.bit_depth
            .is_some_and(|d| !ExportOptions::bit_depths(o.format).iter().any(|v| v.0 == d))
    {
        return Err("Invalid export quality, resolution or bit depth.".into());
    }
    if o.resize
        .is_some_and(|r| !r.value.is_finite() || r.value <= 0.0 || r.height == 0)
    {
        return Err("Invalid export size.".into());
    }
    let logo_file = watermark.image_source().map(Path::to_owned);
    extra.watermark = if profile.is_some() {
        watermark.prepare(&engine.data_dir, &export_icc::working_options(&o))?
    } else {
        watermark.prepare(&engine.data_dir, &o)?
    };
    Ok((
        PreparedExport {
            options: o,
            extra,
            profile,
        },
        logo_file,
    ))
}

struct EncodedExport {
    bytes: Vec<u8>,
    size: (usize, usize),
    capped: bool,
    staged_xmp: Option<String>,
}

struct ProofJob<'a> {
    latest: &'a AtomicU64,
    cancelled: &'a AtomicU64,
    request_id: u64,
    screen_edge: u32,
}

impl ProofJob<'_> {
    fn check(&self) -> Result<(), String> {
        if self.cancelled.load(Ordering::SeqCst) >= self.request_id
            || self.latest.load(Ordering::SeqCst) > self.request_id
        {
            return Err("Proof cancelled.".into());
        }
        Ok(())
    }

    fn resize(
        &self,
        options: &ExportOptions,
        size: (usize, usize),
    ) -> Result<Option<Resize>, String> {
        let edge = size.0.max(size.1);
        match options.format {
            ExportFormat::Webp if edge > 16_383 => {
                return Err("WebP supports dimensions up to 16383 pixels.".into());
            }
            ExportFormat::Jpeg if edge > 65_535 => {
                return Err("JPEG supports dimensions up to 65535 pixels.".into());
            }
            ExportFormat::Avif if edge > 65_535 => {
                return Err("AVIF supports dimensions up to 65535 pixels.".into());
            }
            _ => {}
        }
        if edge <= 8192 && size.0.saturating_mul(size.1) <= 24_000_000 {
            return Ok(None);
        }
        if options.limit_kb.is_some() {
            return Err("This JPEG is too large to proof with its file size limit. Try a preset with smaller dimensions.".into());
        }
        Ok(Some(Resize {
            dont_enlarge: false,
            ..Resize::long_edge(self.screen_edge.clamp(1, 4096))
        }))
    }
}

fn output_size(o: &ExportOptions, native: (f64, f64)) -> (usize, usize) {
    o.resize.map_or(
        (native.0.round() as usize, native.1.round() as usize),
        |resize| resize.apply(native.0, native.1),
    )
}

impl PreparedExport {
    fn render(
        &self,
        engine: &Arc<Engine>,
        ctx: &Context,
        settings: &Value,
        edited: bool,
        metadata_overrides: Option<&Value>,
        proof: Option<&ProofJob<'_>>,
    ) -> Result<EncodedExport, String> {
        let check = || proof.map_or(Ok(()), ProofJob::check);
        let options = |native| -> Result<_, String> {
            check()?;
            let mut o = std::borrow::Cow::Borrowed(&self.options);
            let size = output_size(&o, native);
            let resize = proof.map(|job| job.resize(&o, size)).transpose()?.flatten();
            if let Some(resize) = resize {
                o.to_mut().resize = Some(resize);
                return Ok((o, resize.apply(native.0, native.1), true));
            }
            Ok((o, size, false))
        };
        check()?;
        let source = std::fs::read(&ctx.file).map_err(|e| format!("{}: {e}", ctx.file))?;
        check()?;
        let meta = lightcraft_meta::extract(&source);
        let profile = self.profile.as_deref();
        let (bytes, size, capped, meta) = if edited || !ctx.raw {
            let data = if edited {
                let tiff = ctx
                    .tiff
                    .as_deref()
                    .ok_or("This photo has no external edit.")?;
                std::fs::read(tiff).map_err(|e| format!("{tiff}: {e}"))?
            } else {
                source
            };
            let header = lightcraft_codecs::read_header(&data).map_err(|e| e.to_string())?;
            let orientation = lightcraft_geom::Orientation::from_exif(header.orientation);
            let (w, h) = (f64::from(header.width), f64::from(header.height));
            let native = if orientation.swaps_axes() {
                (h, w)
            } else {
                (w, h)
            };
            let (o, size, capped) = options(native)?;
            let meta = export_metadata(meta, &o, metadata_overrides, size);
            check()?;
            let bytes = encode_finished(&data, &o, &self.extra, meta.as_ref(), profile, &check)?;
            (bytes, size, capped, meta)
        } else {
            drop(source);
            check()?;
            let photo = engine.photo(Path::new(&ctx.file))?;
            check()?;
            let (src, info) = photo.source(usize::MAX)?;
            check()?;
            let settings = settings_for(&info, settings)?;
            let native = lightcraft_pipeline::native_output_size(src.width, src.height, &settings);
            let (o, size, capped) = options(native)?;
            let mut req = RenderRequest::fit(size.0, size.1);
            (req.space, req.depth) = export_icc::render_space(&o, profile);
            let r = lightcraft_pipeline::render(&src, &info, &settings, &req);
            check()?;
            let size = (r.image.width, r.image.height);
            let meta = export_metadata(meta, &o, metadata_overrides, size);
            let bytes = if let Some(profile) = profile {
                let deep = r
                    .deep
                    .as_ref()
                    .ok_or("ICC export needs a full-precision render.")?;
                export_encode::encode_profile(
                    deep,
                    None,
                    &o,
                    &self.extra,
                    profile,
                    meta.as_ref(),
                    &check,
                )?
            } else {
                export_encode::encode_rendered(&r, &o, &self.extra, meta.as_ref(), &check)?
            };
            (bytes, size, capped, meta)
        };
        check()?;
        let staged_xmp = if proof.is_none() && self.options.format == ExportFormat::Avif {
            meta.as_ref().map(|m| lightcraft_meta::write_xmp(m, None))
        } else {
            None
        };
        Ok(EncodedExport {
            bytes,
            size,
            capped,
            staged_xmp,
        })
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProofRequest {
    session: String,
    id: String,
    settings: Value,
    edited: bool,
    options: Value,
    metadata_overrides: Option<Value>,
    screen_edge: u32,
    request_id: u64,
}

impl ProofRequest {
    fn job<'a>(&self, engine: &'a Engine) -> ProofJob<'a> {
        ProofJob {
            latest: &engine.latest_proof,
            cancelled: &engine.cancelled_proof,
            request_id: self.request_id,
            screen_edge: self.screen_edge,
        }
    }
}

fn render_proof(
    engine: &Arc<Engine>,
    ctx: &Context,
    request: ProofRequest,
) -> Result<Vec<u8>, String> {
    let job = request.job(engine);
    job.check()?;
    let profile = export_icc::prepare(&request.options)?;
    job.check()?;
    let (preset, _) = prepare_export(engine, request.options, profile)?;
    let EncodedExport {
        bytes,
        size,
        capped,
        ..
    } = preset.render(
        engine,
        ctx,
        &request.settings,
        request.edited,
        request.metadata_overrides.as_ref(),
        Some(&job),
    )?;
    let (mime, bytes) = export_encode::proof_frame(preset.options.format, bytes, &|| job.check())?;
    job.check()?;
    Ok(pack(
        &json!({ "width": size.0, "height": size.1, "capped": capped, "mime": mime }),
        bytes,
    ))
}

#[tauri::command]
pub async fn proof_render(
    engine: State<'_, Arc<Engine>>,
    backend: State<'_, Backend>,
    request: ProofRequest,
) -> Result<Response, String> {
    let engine = engine.inner().clone();
    engine
        .latest_proof
        .fetch_max(request.request_id, Ordering::SeqCst);
    let job = request.job(&engine);
    job.check()?;
    if engine.exporting.load(Ordering::SeqCst) {
        return Err("Proof cancelled.".into());
    }
    let work = engine.export_work.clone().lock_owned().await;
    job.check()?;
    if engine.exporting.load(Ordering::SeqCst) {
        return Err("Proof cancelled.".into());
    }
    let ctx = Engine::context(&backend, &request.session, &request.id).await?;
    blocking(move || {
        let _work = work;
        render_proof(&engine, &ctx, request).map(Response::new)
    })
    .await
}

#[tauri::command]
pub fn proof_cancel(engine: State<'_, Arc<Engine>>, request_id: u64) {
    engine
        .cancelled_proof
        .fetch_max(request_id, Ordering::SeqCst);
}

async fn run_export(
    app: &AppHandle,
    engine: &Arc<Engine>,
    backend: &Backend,
    session: &str,
    job: ExportJob,
    metadata_overrides: Option<Value>,
    preset_index: Option<usize>,
) -> Result<(Vec<Value>, Vec<Value>), String> {
    let ExportJob {
        items,
        options,
        overwrite,
        profile,
        card_roots,
    } = job;
    if items.is_empty() && preset_index.is_some() {
        return Ok((vec![], vec![]));
    }
    let (preset, logo_file) = prepare_export(engine, options, profile)?;
    let mut protected = Vec::new();
    if let Some(file) = logo_file {
        protected.push(dunce::canonicalize(file).map_err(|_| "Choose the watermark PNG again.")?);
    }
    let mut jobs = Vec::new();
    let mut edited_exports = Vec::new();
    for item in items {
        if preset_index.is_some() && engine.cancel.load(Ordering::SeqCst) {
            return Ok((vec![], vec![]));
        }
        let ctx = Engine::context(backend, session, &item.id).await?;
        if ctx.tiff.is_some() && (item.edited || ctx.edited_by.is_none()) {
            edited_exports
                .push(json!({"id": item.id, "path": ctx.tiff, "stamp": ctx.handoff_stamp}));
        }
        for file in std::iter::once(&ctx.file).chain(ctx.tiff.iter()) {
            if let Ok(path) = dunce::canonicalize(file) {
                protected.push(path);
            }
        }
        jobs.push((item, ctx));
    }
    let worker_engine = Arc::clone(engine);
    let total = jobs.len();
    let progress_app = app.clone();
    let results = blocking(move || {
        let engine = worker_engine;
        let done = Mutex::new(0usize);
        let results = ordered_export_map(jobs, export_workers(), |(item, ctx)| {
            if engine.cancel.load(Ordering::SeqCst) {
                return json!({ "id": item.id, "status": "cancelled" });
            }
            let t = Instant::now();
            let result = (|| -> Result<&'static str, String> {
                let requested = Path::new(&item.dest);
                if !requested.is_absolute() { return Err("Choose an absolute export destination.".into()); }
                let filename = requested.file_name().ok_or("Invalid export filename.")?;
                let parent = checked_export_folder(requested.parent().ok_or("Invalid export destination.")?, &card_roots)?;
                let dest = parent.join(filename);
                if dest.exists() && !overwrite {
                    return Ok("exists");
                }
                let verify_parent = || {
                    if checked_export_folder(&parent, &card_roots)? == parent {
                        Ok(())
                    } else {
                        Err("The export destination changed. Choose the folder again.".into())
                    }
                };
                std::fs::create_dir_all(&parent).map_err(|e| format!("{}: {e}", parent.display()))?;
                verify_parent()?;
                if let Ok(existing) = std::fs::symlink_metadata(&dest) {
                    if !existing.is_file() || existing.file_type().is_symlink() { return Err("Destination is not a regular file.".into()); }
                }
                if protected.iter().any(|p| p.to_string_lossy().eq_ignore_ascii_case(&dest.to_string_lossy())) {
                    return Err("Export cannot replace a source image or developed TIFF.".into());
                }
                let EncodedExport { bytes, staged_xmp, .. } = preset.render(
                    &engine, &ctx, &item.settings, item.edited, metadata_overrides.as_ref(), None,
                )?;
                if engine.cancel.load(Ordering::SeqCst) { return Ok("cancelled"); }
                verify_parent()?;
                let partial = parent.join(format!("{}.partial", filename.to_string_lossy()));
                let discard = || {
                    if verify_parent().is_ok() { let _ = std::fs::remove_file(&partial); }
                };
                // Exclusive staging creation never clobbers a stale partial file or follows its symlink.
                let mut file = std::fs::OpenOptions::new().write(true).create_new(true).open(&partial).map_err(|e| format!("{}: {e}", partial.display()))?;
                let write = (|| -> Result<(), String> {
                    use std::io::Write;
                    file.write_all(&bytes).and_then(|_| file.sync_all()).map_err(|e| e.to_string())?;
                    drop(file);
                    // Lightcraft's AVIF muxer omits XMP. Embed it on the staging file before publication.
                    if let Some(xmp) = &staged_xmp {
                        verify_parent()?;
                        let backend = progress_app.state::<Backend>();
                        tauri::async_runtime::block_on(backend.call("export-embed-xmp", json!([partial.to_string_lossy(), xmp])))?;
                    }
                    Ok(())
                })();
                if write.is_err() { discard(); }
                write?;
                if engine.cancel.load(Ordering::SeqCst) {
                    discard();
                    return Ok("cancelled");
                }
                let published = verify_parent().and_then(|_| publish_export(&partial, &dest, overwrite));
                if published.is_err() { discard(); }
                published?;
                Ok("exported")
            })();
            let row = match result {
                Ok(status) => json!({ "id": item.id, "status": status, "dest": item.dest, "name": ctx.name, "ms": ms(t) }),
                Err(error) => json!({ "id": item.id, "status": "failed", "dest": item.dest, "error": error }),
            };
            let mut count = lock(&done); *count += 1;
            export_progress(&progress_app, preset_index, *count, total, Some(&ctx.name));
            row
        });
        Ok(results)
    })
    .await?;
    if preset_index.is_none() || !engine.cancel.load(Ordering::SeqCst) {
        export_progress(app, preset_index, total, total, None);
    }
    let written: std::collections::HashSet<_> = results
        .iter()
        .filter(|r| r["status"] == "exported")
        .filter_map(|r| r["id"].as_str())
        .collect();
    let exported = edited_exports
        .into_iter()
        .filter(|e| e["id"].as_str().is_some_and(|id| written.contains(id)))
        .collect();
    Ok((results, exported))
}

// A 33 MP float source alone is ~400 MB, with multiple render/codec buffers in flight.
// Use at most half the logical cores and three photos; do not retain full-resolution sources.
fn export_workers() -> usize {
    (std::thread::available_parallelism().map_or(2, usize::from) / 2).clamp(1, 3)
}
fn ordered_export_map<T: Send, R: Send, F: Fn(T) -> R + Sync>(
    jobs: Vec<T>,
    workers: usize,
    work: F,
) -> Vec<R> {
    let total = jobs.len();
    let queue = Mutex::new(jobs.into_iter().enumerate());
    let out = Mutex::new((0..total).map(|_| None).collect::<Vec<Option<R>>>());
    std::thread::scope(|scope| {
        for _ in 0..workers.min(total) {
            let (queue, out, work) = (&queue, &out, &work);
            scope.spawn(move || loop {
                let Some((i, job)) = lock(queue).next() else {
                    break;
                };
                let result = work(job);
                lock(out)[i] = Some(result);
            });
        }
    });
    out.into_inner()
        .unwrap_or_else(PoisonError::into_inner)
        .into_iter()
        .map(Option::unwrap)
        .collect()
}

// Export-only tests; no camera fixtures or develop-view state required.
#[cfg(test)]
mod export_tests {
    use super::*;
    use lightcraft_engine::export::encode_with_metadata;
    use lightcraft_engine::export::{MetadataPolicy, Resize, ResizeMode};

    #[test]
    fn proof_render_matches_finished_export_at_full_size_and_caps_large_presets() {
        use lightcraft_codecs::{decode, icc::write_named, NamedSpace};
        let unique = SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir =
            std::env::temp_dir().join(format!("photocull-proof-{}-{unique}", std::process::id()));
        std::fs::create_dir(&dir).unwrap();
        let dir = dunce::canonicalize(dir).unwrap();
        let file = dir.join("source.png");
        let mut image = Rgba8::new(96, 64);
        for (i, pixel) in image.data.iter_mut().enumerate() {
            *pixel = [(i * 7) as u8, (i / 3) as u8, (i * 19) as u8, 255];
        }
        let source = lightcraft_codecs::encode_png(
            &lightcraft_codecs::EncodeImage::rgba8(&image),
            &Default::default(),
        )
        .unwrap();
        std::fs::write(&file, &source).unwrap();
        let ctx: Context =
            serde_json::from_value(json!({ "file": file, "name": "source.png", "raw": false }))
                .unwrap();
        let profile_path = dir.join("print.icc");
        let custom = write_named(NamedSpace::AdobeRgb);
        std::fs::write(&profile_path, &custom).unwrap();
        let mut selected =
            serde_json::to_value(export_icc::get_profile(profile_path.clone()).unwrap()).unwrap();
        selected["intent"] = json!("perceptual");
        let engine = Arc::new(Engine::new(dir.clone()));
        let request = |options: &Value| {
            serde_json::from_value::<ProofRequest>(json!({
                "session": "folder", "id": "source", "edited": false, "settings": {},
                "options": options, "screenEdge": 64, "requestId": 1,
            }))
            .unwrap()
        };
        fn unpack(bytes: &[u8]) -> (Value, &[u8]) {
            let len = u32::from_le_bytes(bytes[..4].try_into().unwrap()) as usize;
            (
                serde_json::from_slice(&bytes[4..4 + len]).unwrap(),
                &bytes[4 + len..],
            )
        }
        for (space, expected_icc) in [
            ("displayP3", write_named(NamedSpace::DisplayP3)),
            ("custom", custom.clone()),
        ] {
            let options = json!({
                "format": "jpeg", "colorSpace": space, "iccProfile": selected,
                "quality": 37, "metadata": "none", "sharpen": "screen", "sharpenAmount": "high",
                "resize": { "mode": "longEdge", "value": 72 },
            });
            let proof = render_proof(&engine, &ctx, request(&options)).unwrap();
            let (header, jpeg) = unpack(&proof);
            assert_eq!(
                header,
                json!({ "width": 72, "height": 48, "capped": false, "mime": "image/jpeg" })
            );
            let decoded = decode(jpeg, Default::default()).unwrap();
            assert_eq!(
                (decoded.width, decoded.height, decoded.bit_depth),
                (72, 48, 8)
            );
            assert_eq!(decoded.icc.unwrap(), expected_icc);
            let profile = export_icc::prepare(&options).unwrap();
            let (export, _) = prepare_export(&engine, options.clone(), profile).unwrap();
            assert_eq!(
                jpeg,
                export
                    .render(&engine, &ctx, &json!({}), false, None, None)
                    .unwrap()
                    .bytes
                    .as_slice()
            );
            let mut high = options.clone();
            high["quality"] = json!(95);
            let high = render_proof(&engine, &ctx, request(&high)).unwrap();
            assert_ne!(jpeg, unpack(&high).1);
            let mut no_sharpen = options;
            no_sharpen["sharpen"] = json!("none");
            let no_sharpen = render_proof(&engine, &ctx, request(&no_sharpen)).unwrap();
            assert_ne!(jpeg, unpack(&no_sharpen).1);
        }
        let mut options = json!({
            "format": "jpeg", "metadata": "none",
            "resize": { "mode": "longEdge", "value": 18000, "dontEnlarge": false },
        });
        let proof = render_proof(&engine, &ctx, request(&options)).unwrap();
        let (header, jpeg) = unpack(&proof);
        assert_eq!(
            header,
            json!({ "width": 64, "height": 43, "capped": true, "mime": "image/jpeg" })
        );
        let decoded = decode(jpeg, Default::default()).unwrap();
        assert_eq!((decoded.width, decoded.height), (64, 43));
        options["limitKb"] = json!(10);
        assert!(render_proof(&engine, &ctx, request(&options))
            .unwrap_err()
            .contains("file size limit"));
        options["format"] = json!("webp");
        assert!(render_proof(&engine, &ctx, request(&options))
            .unwrap_err()
            .contains("16383"));
        options = json!({
            "format": "tiff", "bitDepth": 16, "colorSpace": "custom", "iccProfile": selected,
        });
        let proof = render_proof(&engine, &ctx, request(&options)).unwrap();
        let (header, png) = unpack(&proof);
        assert_eq!(header["mime"], "image/png");
        let decoded = decode(png, Default::default()).unwrap();
        assert_eq!(
            (decoded.width, decoded.height, decoded.bit_depth),
            (96, 64, 16)
        );
        assert_eq!(decoded.icc.unwrap(), custom);
        std::fs::remove_file(profile_path).unwrap();
        assert!(render_proof(&engine, &ctx, request(&options))
            .unwrap_err()
            .contains("missing or unreadable"));
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);
        assert_eq!(std::fs::read(file).unwrap(), source);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn parallel_export_preserves_order_and_cancels_queued_work() {
        use std::sync::atomic::AtomicUsize;
        let active = AtomicUsize::new(0);
        let peak = AtomicUsize::new(0);
        let rows = ordered_export_map((0..12).collect(), 3, |i| {
            let n = active.fetch_add(1, Ordering::SeqCst) + 1;
            peak.fetch_max(n, Ordering::SeqCst);
            std::thread::sleep(std::time::Duration::from_millis((12 - i) as u64));
            active.fetch_sub(1, Ordering::SeqCst);
            i
        });
        assert_eq!(rows, (0..12).collect::<Vec<_>>());
        assert!(peak.load(Ordering::SeqCst) <= 3);
        assert!(peak.load(Ordering::SeqCst) > 1);
        let cancelled = AtomicBool::new(false);
        let barrier = std::sync::Barrier::new(3);
        let rows = ordered_export_map((0..20).collect(), 3, |i| {
            if cancelled.load(Ordering::SeqCst) {
                return None;
            }
            if i < 3 {
                barrier.wait();
                if i == 0 {
                    cancelled.store(true, Ordering::SeqCst);
                }
                barrier.wait();
            }
            Some(i)
        });
        assert_eq!(rows[..3], [Some(0), Some(1), Some(2)]);
        assert!(rows[3..].iter().all(Option::is_none));
        let failures = ordered_export_map((0..5).collect(), 3, |i| {
            if i == 2 {
                Err("codec error")
            } else {
                Ok(i)
            }
        });
        assert_eq!(
            failures,
            vec![Ok(0), Ok(1), Err("codec error"), Ok(3), Ok(4)]
        );
    }

    #[test]
    fn publication_preserves_existing_files_unless_overwrite_is_explicit() {
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir =
            std::env::temp_dir().join(format!("photocull-export-{}-{unique}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let dest = dir.join("photo.jpg");
        let partial = dir.join("photo.jpg.partial");
        std::fs::write(&dest, b"existing").unwrap();
        std::fs::write(&partial, b"finished").unwrap();
        assert!(publish_export(&partial, &dest, false).is_err());
        assert_eq!(std::fs::read(&dest).unwrap(), b"existing");
        publish_export(&partial, &dest, true).unwrap();
        assert_eq!(std::fs::read(&dest).unwrap(), b"finished");
        assert!(!partial.exists());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn metadata_overrides_are_filtered_and_location_is_removed() {
        let meta = lightcraft_meta::Metadata {
            model: Some("camera".into()),
            serial_number: Some("serial".into()),
            city: Some("Paris".into()),
            keywords: vec!["existing".into()],
            ..Default::default()
        };
        let overrides = json!({"creator": "Test Photographer", "copyright": "Copyright", "title": "Title", "caption": "Caption", "keywords": ["existing", "new"]});
        let o = ExportOptions {
            metadata: MetadataPolicy::AllExceptCamera,
            remove_location: true,
            ..Default::default()
        };
        let m = export_metadata(meta.clone(), &o, Some(&overrides), (120, 80)).unwrap();
        assert_eq!(m.artist.as_deref(), Some("Test Photographer"));
        assert_eq!(m.keywords, vec!["existing", "new"]);
        assert!(m.model.is_none() && m.serial_number.is_none() && m.city.is_none());
        assert_eq!((m.width, m.height), (Some(120), Some(80)));
        let m = export_metadata(
            meta.clone(),
            &ExportOptions {
                metadata: MetadataPolicy::Copyright,
                ..o.clone()
            },
            Some(&overrides),
            (120, 80),
        )
        .unwrap();
        assert_eq!(m.copyright.as_deref(), Some("Copyright"));
        assert!(m.title.is_none() && m.keywords.is_empty());
        assert!(export_metadata(
            meta,
            &ExportOptions {
                metadata: MetadataPolicy::None,
                ..o
            },
            Some(&overrides),
            (120, 80)
        )
        .is_none());
    }

    #[test]
    fn custom_rgb_export_lists_profiles_converts_pixels_and_embeds_the_original_bytes() {
        use lightcraft_codecs::{decode, icc::write_named, NamedSpace};
        let unique = SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir =
            std::env::temp_dir().join(format!("photocull-icc-{}-{unique}", std::process::id()));
        let profiles = dir.join("nested");
        std::fs::create_dir_all(&profiles).unwrap();
        let path = profiles.join("Adobe.ICM");
        let mut icc = write_named(NamedSpace::AdobeRgb);
        icc[80..84].copy_from_slice(b"test");
        std::fs::write(&path, &icc).unwrap();
        for (name, space) in [
            ("gray.icc", b"GRAY"),
            ("cmyk.icc", b"CMYK"),
            ("lab.icc", b"Lab "),
        ] {
            let mut bytes = icc.clone();
            bytes[16..20].copy_from_slice(space);
            std::fs::write(dir.join(name), bytes).unwrap();
        }
        std::fs::write(dir.join("invalid.icc"), &icc[..132]).unwrap();
        assert_eq!(
            serde_json::to_value(export_icc::list_profiles(vec![dir.clone()])).unwrap(),
            json!([{ "path": path, "description": "Adobe RGB (1998) compatible" }])
        );

        let selected = export_icc::get_profile(path.clone()).unwrap();
        let mut request =
            json!({ "format": "png", "colorSpace": "custom", "iccProfile": selected });
        let profile = export_icc::prepare(&request).unwrap().unwrap();
        let mut image = Rgba8::new(16, 16);
        image.data.fill([210, 42, 78, 255]);
        let source = encode_with_metadata(
            &image,
            &ExportOptions {
                format: ExportFormat::Png,
                ..Default::default()
            },
            None,
        )
        .unwrap();
        let extra = Default::default();
        for (format, depth) in [
            (ExportFormat::Jpeg, 8),
            (ExportFormat::Png, 8),
            (ExportFormat::Png, 16),
            (ExportFormat::Tiff, 8),
            (ExportFormat::Tiff, 16),
            (ExportFormat::Jxl, 8),
            (ExportFormat::Jxl, 16),
        ] {
            let o = ExportOptions {
                format,
                bit_depth: Some(depth),
                jxl_lossless: format == ExportFormat::Jxl,
                color_space: OutputSpace::Rec2020,
                ..Default::default()
            };
            let bytes =
                encode_finished(&source, &o, &extra, None, Some(&profile), &|| Ok(())).unwrap();
            let decoded = decode(&bytes, Default::default()).unwrap();
            assert_eq!(
                decoded.icc.as_deref(),
                Some(icc.as_slice()),
                "{format:?} {depth}-bit"
            );
            assert_eq!(decoded.bit_depth, depth, "{format:?}");
            let built_in = encode_finished(
                &source,
                &ExportOptions {
                    color_space: OutputSpace::AdobeRgb,
                    ..o
                },
                &extra,
                None,
                None,
                &|| Ok(()),
            )
            .unwrap();
            let built_in = decode(&built_in, Default::default()).unwrap();
            let tolerance = if format == ExportFormat::Jpeg {
                0.015
            } else if depth == 8 {
                0.008
            } else {
                0.002
            };
            let a = decoded.to_srgb8();
            let b = built_in.to_srgb8();
            // Compare deep output before rounding it for display.
            if depth == 16 {
                for (actual, expected) in decoded.image.data[0].iter().zip(built_in.image.data[0]) {
                    assert!(
                        (actual - expected).abs() < tolerance,
                        "{format:?}: {actual} vs {expected}"
                    );
                }
            } else {
                for (&actual, &expected) in a.data[0][..3].iter().zip(&b.data[0][..3]) {
                    assert!(
                        (f32::from(actual) - f32::from(expected)).abs() / 255.0 < tolerance,
                        "{format:?}: {actual} vs {expected}"
                    );
                }
            }
        }

        let mut transparent = Rgba8::new(64, 32);
        for (i, pixel) in transparent.data.iter_mut().enumerate() {
            let alpha = match i % 64 {
                0..=15 => 0,
                16..=47 => 96,
                _ => 255,
            };
            *pixel = [210, 42, 78, alpha];
        }
        let exif = lightcraft_meta::write_exif(&lightcraft_meta::Metadata {
            orientation: Some(lightcraft_geom::Orientation::Rotate90),
            ..Default::default()
        });
        let source = lightcraft_codecs::encode_png(
            &lightcraft_codecs::EncodeImage::rgba8(&transparent),
            &lightcraft_codecs::EncodeMeta {
                exif: Some(&exif),
                ..Default::default()
            },
        )
        .unwrap();
        for format in [ExportFormat::Png, ExportFormat::Tiff, ExportFormat::Jxl] {
            for depth in [8, 16] {
                let o = ExportOptions {
                    format,
                    bit_depth: Some(depth),
                    jxl_lossless: format == ExportFormat::Jxl,
                    resize: Some(Resize::long_edge(32)),
                    ..Default::default()
                };
                let bytes =
                    encode_finished(&source, &o, &extra, None, Some(&profile), &|| Ok(())).unwrap();
                let decoded = decode(&bytes, Default::default()).unwrap();
                assert_eq!(
                    (decoded.width, decoded.height, decoded.bit_depth),
                    (16, 32, depth)
                );
                assert_eq!(decoded.icc.as_deref(), Some(icc.as_slice()));
                let image = decoded.to_srgb8();
                for (y, expected) in [(3, 0), (16, 96), (28, 255)] {
                    assert_eq!(image.get(8, y)[3], expected, "{format:?} {depth}-bit");
                }
                let partial = image.get(8, 16);
                for (&actual, expected) in partial[..3].iter().zip([210, 42, 78]) {
                    assert!(actual.abs_diff(expected) <= 2, "{format:?} {depth}-bit");
                }
            }
        }

        request["iccProfile"]["intent"] = json!("perceptual");
        assert!(export_icc::prepare(&request).unwrap().is_some());
        let mut changed = icc;
        changed[84] ^= 1;
        std::fs::write(&path, changed).unwrap();
        assert!(export_icc::prepare(&request)
            .err()
            .unwrap()
            .contains("Adobe RGB (1998) compatible” has changed"));
        std::fs::remove_file(&path).unwrap();
        assert!(export_icc::prepare(&request)
            .err()
            .unwrap()
            .contains("Adobe RGB (1998) compatible” is missing"));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn finished_pixels_honor_enlargement_depth_and_output_profile() {
        let mut img = Rgba8::new(12, 8);
        img.data.fill([128, 90, 50, 255]);
        let source = encode_with_metadata(
            &img,
            &ExportOptions {
                format: ExportFormat::Png,
                ..Default::default()
            },
            None,
        )
        .unwrap();
        let o = ExportOptions {
            format: ExportFormat::Png,
            bit_depth: Some(16),
            color_space: OutputSpace::DisplayP3,
            resize: Some(Resize {
                mode: ResizeMode::LongEdge,
                value: 24.0,
                height: 24,
                dont_enlarge: false,
            }),
            ..Default::default()
        };
        let bytes =
            encode_finished(&source, &o, &Default::default(), None, None, &|| Ok(())).unwrap();
        let decoded = lightcraft_codecs::decode(&bytes, Default::default()).unwrap();
        assert_eq!(
            (decoded.width, decoded.height, decoded.bit_depth),
            (24, 16, 16)
        );
        assert!(decoded.icc.is_some());
        let back = decoded.to_srgb8();
        for (a, b) in back.data[0][..3].iter().zip([128i16, 90, 50]) {
            assert!((*a as i16 - b).abs() <= 1);
        }
        let up = resize_rgba(&img, 24, 16);
        assert_eq!((up.width, up.height), (24, 16));
    }
}

/// Whether the lensfun lens database (CC BY-SA 3.0; downloaded on request, never bundled) is installed.
#[tauri::command]
pub fn lens_database(engine: State<'_, Arc<Engine>>) -> Value {
    json!({
        "installed": engine.lens_db().0.is_some(),
        "downloading": engine.lens_downloading.load(Ordering::SeqCst),
        "megabytes": lightcraft_engine::lensfun_download::download_megabytes(),
    })
}

/// Downloads the lensfun database (pinned commit, checked SHA-256s) into PhotoCull's data folder.
#[tauri::command]
pub async fn download_lens_database(
    app: AppHandle,
    engine: State<'_, Arc<Engine>>,
) -> Result<Value, String> {
    use lightcraft_engine::lensfun_download::{mirrors, COMMIT, FILES};
    if engine.lens_downloading.swap(true, Ordering::SeqCst) {
        return Err("The lens database is already downloading.".into());
    }
    let engine = engine.inner().clone();
    let result = blocking({
        let engine = engine.clone();
        move || {
            let dir = engine.lens_dir.clone();
            let staging = dir.with_extension("download");
            std::fs::create_dir_all(&staging).map_err(|e| format!("{}: {e}", staging.display()))?;
            let specs: Vec<lightcraft_fetch::FileSpec<'_>> = FILES
                .iter()
                .map(|(name, size, sha)| lightcraft_fetch::FileSpec { name, size: Some(*size), sha256: Some(sha), max: 64 << 20 })
                .collect();
            let cancel = AtomicBool::new(false);
            lightcraft_fetch::download(&specs, &mirrors(), &staging, &lightcraft_fetch::Options::default(), &cancel, &mut |p| {
                let _ = app.emit("lens-database-progress", json!({ "done": p.done, "total": p.total }));
            })
            .map_err(|e| format!("Could not download the lens database: {e}"))?;
            std::fs::write(
                staging.join(lightcraft_engine::lensfun_download::MARKER),
                format!("lensfun lens database (data/db), commit {COMMIT}\nfrom https://github.com/lensfun/lensfun, downloaded by PhotoCull.\nLicence: Creative Commons Attribution-ShareAlike 3.0, by the lensfun contributors.\n"),
            )
            .map_err(|e| e.to_string())?;
            if dir.exists() {
                std::fs::remove_dir_all(&dir).map_err(|e| format!("{}: {e}", dir.display()))?;
            }
            std::fs::rename(&staging, &dir).map_err(|e| format!("{}: {e}", dir.display()))?;
            *lock(&engine.lens_db) = None;
            lock(&engine.photos).clear();
            Ok(())
        }
    })
    .await;
    engine.lens_downloading.store(false, Ordering::SeqCst);
    result?;
    Ok(json!({ "installed": engine.lens_db().0.is_some() }))
}

#[cfg(test)]
mod result_tests {
    use super::*;
    use lightcraft_engine::export::encode_with_metadata;

    #[test]
    fn linked_edits_are_copied_without_overwriting_existing_files() {
        let unique = SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir =
            std::env::temp_dir().join(format!("photocull-linked-{}-{unique}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let source = dir.join("original.tif");
        let destination = dir.join("copy.tif");
        std::fs::write(&source, b"saved external edit").unwrap();
        copy_linked_edit(&source, &destination).unwrap();
        assert_eq!(std::fs::read(&destination).unwrap(), b"saved external edit");
        std::fs::write(&destination, b"another edit").unwrap();
        assert!(copy_linked_edit(&source, &destination).is_err());
        assert_eq!(std::fs::read(&destination).unwrap(), b"another edit");
        assert_eq!(std::fs::read(&source).unwrap(), b"saved external edit");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn preview_profile_is_srgb_without_changing_encoded_pixels() {
        let mut image = Rgba8::new(12, 8);
        image.data.fill([114, 175, 203, 255]);
        let tagged = encode_frame(&image).unwrap();
        let old = lightcraft_codecs::encode_jpeg(
            &lightcraft_codecs::EncodeImage::rgba8(&image),
            88,
            lightcraft_codecs::ChromaSubsampling::S420,
            &Default::default(),
        )
        .unwrap();
        let decode = |bytes: &[u8]| lightcraft_codecs::decode(bytes, Default::default()).unwrap();
        assert_eq!(
            decode(&tagged).icc.unwrap(),
            lightcraft_codecs::icc::write_named(lightcraft_codecs::NamedSpace::Srgb)
        );
        // ICC APP2 metadata is the only change; JPEG quantization is identical.
        let scan = old.windows(2).position(|m| m == [0xff, 0xda]).unwrap();
        assert!(tagged.ends_with(&old[scan..]));
    }

    #[test]
    fn known_handoff_requires_a_recorded_absolute_regular_image() {
        let unique = SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir =
            std::env::temp_dir().join(format!("photocull-result-{}-{unique}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let tiff = dir.join("photo.tif");
        std::fs::write(&tiff, b"pixels").unwrap();
        assert_eq!(known_handoff(tiff.to_str()).unwrap(), tiff);
        assert!(known_handoff(None).is_err());
        assert!(known_handoff(Some("relative.tif")).is_err());
        assert!(known_handoff(dir.to_str()).is_err());
        let other = dir.join("photo.txt");
        std::fs::write(&other, b"pixels").unwrap();
        assert!(known_handoff(other.to_str()).is_err());
        #[cfg(unix)]
        {
            let link = dir.join("link.tif");
            std::os::unix::fs::symlink(&tiff, &link).unwrap();
            assert!(known_handoff(link.to_str()).is_err());
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn finished_preview_reads_optional_dehancer_fixture() {
        let Ok(file) = std::env::var("PHOTOCULL_DEHANCER_TIFF") else {
            return;
        };
        let bytes = std::fs::read(known_handoff(Some(&file)).unwrap()).unwrap();
        let preview = finished_preview(&bytes, SETTLED_EDGE).unwrap();
        assert_eq!(preview.width.max(preview.height), SETTLED_EDGE);
        let jpeg = encode_frame(&preview).unwrap();
        assert!(jpeg.starts_with(&[0xff, 0xd8]));
    }

    #[test]
    fn finished_tiff_preview_preserves_color_and_fits_without_enlarging() {
        let mut image = Rgba8::new(12, 8);
        image.data.fill([200, 80, 30, 255]);
        let bytes = encode_with_metadata(
            &image,
            &ExportOptions {
                format: ExportFormat::Tiff,
                bit_depth: Some(8),
                ..Default::default()
            },
            None,
        )
        .unwrap();
        let small = finished_preview(&bytes, 6).unwrap();
        assert_eq!((small.width, small.height), (6, 4));
        for (actual, expected) in small.data[0][..3].iter().zip([200i16, 80, 30]) {
            assert!((*actual as i16 - expected).abs() <= 1);
        }
        let native = finished_preview(&bytes, 100).unwrap();
        assert_eq!((native.width, native.height), (12, 8));
        assert!(finished_preview(b"broken TIFF", 6).is_err());
    }
}
