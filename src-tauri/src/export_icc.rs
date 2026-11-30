use lightcraft_engine::export::{ExportFormat, ExportOptions, OutputDepth, OutputSpace};
use moxcms::{
    ColorProfile, Layout, RenderingIntent, ToneReprCurve, TransformF32Executor, TransformOptions,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tauri::{AppHandle, Manager, WebviewWindow};
use tauri_plugin_dialog::DialogExt;

// The JPEG ICC chunk count is limited to 255.
const MAX_BYTES: u64 = 15 * 1024 * 1024;
const MAX_ENTRIES: usize = 2048;
const MAX_PROFILES: usize = 512;
const MAX_DEPTH: usize = 6;
const MAX_TAGS: usize = 1024;
const MAX_DESCRIPTION_BYTES: usize = 32 * 1024;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ListedProfile {
    path: String,
    description: String,
}

#[derive(Clone, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProfileFile {
    path: String,
    description: String,
    size: u64,
    sha256: String,
}

#[derive(Clone, Copy, Default, Deserialize, Eq, Hash, PartialEq)]
#[serde(rename_all = "camelCase")]
enum Intent {
    #[default]
    RelativeColorimetric,
    Perceptual,
}

#[derive(Deserialize, Eq, Hash, PartialEq)]
#[serde(rename_all = "camelCase")]
struct Selection {
    #[serde(flatten)]
    file: ProfileFile,
    #[serde(default)]
    intent: Intent,
}

fn profile_roots(home: Option<PathBuf>) -> Vec<PathBuf> {
    let mut roots = Vec::new();
    if cfg!(target_os = "macos") {
        roots.push(PathBuf::from("/Library/ColorSync/Profiles"));
        roots.extend(home.map(|p| p.join("Library/ColorSync/Profiles")));
        roots.push(PathBuf::from("/System/Library/ColorSync/Profiles"));
    } else if cfg!(target_os = "windows") {
        roots.extend(
            std::env::var_os("WINDIR")
                .map(|p| PathBuf::from(p).join(r"System32\spool\drivers\color")),
        );
    } else {
        roots.push(PathBuf::from("/usr/share/color/icc"));
        if let Some(home) = home {
            roots.extend([home.join(".local/share/icc"), home.join(".color/icc")]);
        }
    }
    roots
}

fn has_icc_extension(path: &Path) -> bool {
    path.extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("icc") || ext.eq_ignore_ascii_case("icm"))
}

fn profile_file(path: &Path) -> Option<(File, u64)> {
    if !path.is_absolute() || !has_icc_extension(path) || !fs::metadata(path).ok()?.is_file() {
        return None;
    }
    let file = File::open(path).ok()?;
    let meta = file.metadata().ok()?;
    (meta.is_file() && (132..=MAX_BYTES).contains(&meta.len())).then_some((file, meta.len()))
}

fn u32_at(bytes: &[u8], at: usize) -> Option<usize> {
    Some(u32::from_be_bytes(bytes.get(at..at + 4)?.try_into().ok()?) as usize)
}

fn description_text(tag: &[u8]) -> Option<String> {
    let text = match tag.get(..4)? {
        b"desc" => {
            let len = u32_at(tag, 8)?;
            String::from_utf8_lossy(tag.get(12..12usize.checked_add(len)?)?).into_owned()
        }
        b"mluc" => {
            let count = u32_at(tag, 8)?.min(MAX_TAGS);
            let record_size = u32_at(tag, 12)?;
            if record_size < 12 {
                return None;
            }
            let mut records = tag.get(16..)?.chunks_exact(record_size).take(count);
            let record = records
                .clone()
                .find(|r| &r[..2] == b"en")
                .or_else(|| records.next())?;
            let len = u32_at(record, 4)?;
            let at = u32_at(record, 8)?;
            let text = tag.get(at..at.checked_add(len)?)?;
            String::from_utf16_lossy(
                &text
                    .chunks_exact(2)
                    .map(|b| u16::from_be_bytes([b[0], b[1]]))
                    .collect::<Vec<_>>(),
            )
        }
        _ => return None,
    };
    let description: String = text
        .trim_matches(char::is_control)
        .trim()
        .chars()
        .filter(|c| !c.is_control())
        .take(256)
        .collect();
    (!description.is_empty()).then_some(description)
}

fn profile_description(file: &mut (impl Read + Seek), size: u64, path: &Path) -> Option<String> {
    let mut header = [0; 132];
    file.read_exact(&mut header).ok()?;
    let declared = u32_at(&header, 0)?;
    let count = u32_at(&header, 128)?;
    let table_end = 132 + 12 * count.min(MAX_TAGS);
    if count > MAX_TAGS
        || declared < table_end
        || declared as u64 > size
        || &header[36..40] != b"acsp"
        || &header[16..20] != b"RGB "
        || !matches!(&header[12..16], b"mntr" | b"prtr" | b"spac")
        || !matches!(&header[20..24], b"XYZ " | b"Lab ")
    {
        return None;
    }
    let mut table = vec![0; table_end - header.len()];
    file.read_exact(&mut table).ok()?;
    let mut tags = HashMap::new();
    for tag in table.chunks_exact(12) {
        let name: [u8; 4] = tag[..4].try_into().ok()?;
        let at = u32_at(tag, 4)?;
        let len = u32_at(tag, 8)?;
        if at < table_end
            || len < 8
            || at.checked_add(len)? > declared
            || tags.insert(name, (at, len)).is_some()
        {
            return None;
        }
    }
    let matrix = &header[20..24] == b"XYZ "
        && [b"rXYZ", b"gXYZ", b"bXYZ", b"rTRC", b"gTRC", b"bTRC"]
            .iter()
            .all(|name| tags.contains_key(*name));
    let lut = (tags.contains_key(b"B2A0") || tags.contains_key(b"B2A1"))
        && (tags.contains_key(b"A2B0") || tags.contains_key(b"A2B1"));
    if !matrix && !lut {
        return None;
    }
    if let Some(&(at, len)) = tags
        .get(b"desc")
        .filter(|(_, len)| *len <= MAX_DESCRIPTION_BYTES)
    {
        let mut tag = vec![0; len];
        file.seek(SeekFrom::Start(at as u64)).ok()?;
        file.read_exact(&mut tag).ok()?;
        if let Some(description) = description_text(&tag) {
            return Some(description);
        }
    }
    let stem: String = path
        .file_stem()?
        .to_str()?
        .chars()
        .filter(|c| !c.is_control())
        .take(256)
        .collect();
    Some(if stem.trim().is_empty() {
        "ICC profile".into()
    } else {
        stem
    })
}

pub(crate) fn list_profiles(roots: Vec<PathBuf>) -> Vec<ListedProfile> {
    let mut pending: Vec<_> = roots.into_iter().rev().map(|path| (path, 0)).collect();
    let mut visited = 0;
    let mut candidates = 0;
    let mut profiles = Vec::new();
    'scan: while let Some((dir, depth)) = pending.pop() {
        let Ok(entries) = fs::read_dir(dir) else {
            continue;
        };
        for entry in entries {
            if visited == MAX_ENTRIES || candidates == MAX_PROFILES {
                break 'scan;
            }
            visited += 1;
            let Ok(entry) = entry else { continue };
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            let path = entry.path();
            if kind.is_dir() && depth < MAX_DEPTH {
                pending.push((path, depth + 1));
            } else if (kind.is_file() || kind.is_symlink()) && has_icc_extension(&path) {
                candidates += 1;
                if let Some((mut file, size)) = profile_file(&path) {
                    if let (Some(path_text), Some(description)) =
                        (path.to_str(), profile_description(&mut file, size, &path))
                    {
                        profiles.push(ListedProfile {
                            path: path_text.into(),
                            description,
                        });
                    }
                }
            }
        }
    }
    profiles.sort_by_cached_key(|p| (p.description.to_lowercase(), p.path.clone()));
    profiles
}

fn read_bytes(mut file: File, size: u64) -> std::io::Result<Vec<u8>> {
    file.rewind()?;
    let mut bytes = Vec::with_capacity(size as usize);
    file.take(size + 1).read_to_end(&mut bytes)?;
    Ok(bytes)
}

pub(crate) fn get_profile(path: PathBuf) -> Result<ProfileFile, String> {
    const INVALID: &str =
        "Choose a valid RGB display, printer or color space ICC profile up to 15 MiB.";
    let path_text = path
        .to_str()
        .ok_or("This ICC profile path is unsupported.")?;
    let (file, size) = profile_file(&path).ok_or(INVALID)?;
    let bytes = read_bytes(file, size).map_err(|_| INVALID)?;
    if bytes.len() as u64 != size {
        return Err(INVALID.into());
    }
    let description =
        profile_description(&mut std::io::Cursor::new(&bytes), size, &path).ok_or(INVALID)?;
    let profile = ProfileFile {
        path: path_text.into(),
        description,
        size: bytes.len() as u64,
        sha256: format!("{:x}", Sha256::digest(&bytes)),
    };
    let valid = [Intent::RelativeColorimetric, Intent::Perceptual]
        .into_iter()
        .any(|intent| transform(&bytes, intent).is_some());
    if !valid {
        return Err(format!(
            "PhotoCull could not use “{}” as an RGB export profile.",
            profile.description
        ));
    }
    Ok(profile)
}

#[tauri::command]
pub(crate) async fn installed_export_profiles(
    app: AppHandle,
) -> Result<Vec<ListedProfile>, String> {
    let home = app.path().home_dir().ok();
    tauri::async_runtime::spawn_blocking(move || list_profiles(profile_roots(home)))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn read_export_profile(path: String) -> Result<ProfileFile, String> {
    tauri::async_runtime::spawn_blocking(move || get_profile(PathBuf::from(path)))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub(crate) async fn pick_export_profile(
    window: WebviewWindow,
) -> Result<Option<ProfileFile>, String> {
    let Some(file) = window
        .dialog()
        .file()
        .set_parent(&window)
        .set_title("Choose ICC profile")
        .add_filter("ICC profiles", &["icc", "icm"])
        .blocking_pick_file()
    else {
        return Ok(None);
    };
    let path = file.into_path().map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || get_profile(path).map(Some))
        .await
        .map_err(|e| e.to_string())?
}

pub(crate) fn working_options(o: &ExportOptions) -> ExportOptions {
    ExportOptions {
        format: ExportFormat::Tiff,
        bit_depth: Some(32),
        color_space: OutputSpace::Rec2020,
        ..o.clone()
    }
}

fn transform(bytes: &[u8], intent: Intent) -> Option<(Arc<TransformF32Executor>, f32)> {
    std::panic::catch_unwind(|| {
        let mut target = ColorProfile::new_from_slice(bytes).ok()?;
        // Some profiles share a single lookup table between rendering intents.
        match intent {
            Intent::RelativeColorimetric => {
                if target.lut_b_to_a_colorimetric.is_none() {
                    target.lut_b_to_a_colorimetric = target.lut_b_to_a_perceptual.take();
                }
                if target.lut_a_to_b_colorimetric.is_none() {
                    target.lut_a_to_b_colorimetric = target.lut_a_to_b_perceptual.take();
                }
            }
            Intent::Perceptual if target.lut_b_to_a_perceptual.is_none() => {
                target.lut_b_to_a_perceptual = target.lut_b_to_a_colorimetric.take();
            }
            Intent::Perceptual => {}
        }
        let mut source = ColorProfile::new_bt2020();
        source.cicp = None;
        let linear = ToneReprCurve::Parametric(vec![1.0]);
        source.red_trc = Some(linear.clone());
        source.green_trc = Some(linear.clone());
        source.blue_trc = Some(linear);
        let opts = TransformOptions {
            rendering_intent: match intent {
                Intent::RelativeColorimetric => RenderingIntent::RelativeColorimetric,
                Intent::Perceptual => RenderingIntent::Perceptual,
            },
            ..Default::default()
        };
        let forward = source
            .create_transform_f32(Layout::Rgb, &target, Layout::Rgb, opts)
            .ok()?;
        let mut black = 0.0;
        if intent == Intent::RelativeColorimetric {
            let back = target
                .create_transform_f32(Layout::Rgb, &source, Layout::Rgb, opts)
                .ok()?;
            let mut device = [0.0; 3];
            let mut rgb = [0.0; 3];
            forward.transform(&[0.0; 3], &mut device).ok()?;
            back.transform(&device, &mut rgb).ok()?;
            let y = 0.2627 * rgb[0] + 0.6780 * rgb[1] + 0.0593 * rgb[2];
            // Ignore transform residue near zero when the profile reaches black.
            if y.is_finite() && y > 1e-6 {
                black = y.min(0.5);
            }
        }
        Some((forward, black))
    })
    .ok()
    .flatten()
}

pub(crate) struct TargetProfile {
    pub(crate) bytes: Vec<u8>,
    pub(crate) path: PathBuf,
    description: String,
    forward: Arc<TransformF32Executor>,
    black: f32,
}

pub(crate) fn prepare(options: &Value) -> Result<Option<Arc<TargetProfile>>, String> {
    prepare_target(options, &mut HashMap::new())
}

pub(crate) fn prepare_batch<'a>(
    options: impl Iterator<Item = &'a Value>,
) -> Result<Vec<Option<Arc<TargetProfile>>>, String> {
    let mut cached = HashMap::new();
    options
        .map(|options| prepare_target(options, &mut cached))
        .collect()
}

fn prepare_target(
    options: &Value,
    cached: &mut HashMap<Selection, Arc<TargetProfile>>,
) -> Result<Option<Arc<TargetProfile>>, String> {
    if options.get("colorSpace").and_then(Value::as_str) != Some("custom") {
        return Ok(None);
    }
    let selection: Selection =
        serde_json::from_value(options.get("iccProfile").cloned().unwrap_or(Value::Null))
            .map_err(|_| "Choose an ICC profile for this export.")?;
    let profile = &selection.file;
    let supported = match options["format"].as_str() {
        Some("jpeg" | "png") => true,
        Some("tiff") => options["bitDepth"].as_u64() != Some(32),
        Some("jxl") => options["jxlLossless"].as_bool() == Some(true),
        _ => false,
    };
    if !supported {
        return Err(format!(
            "“{}” needs JPEG, PNG, 8- or 16-bit TIFF, or lossless JPEG XL.",
            profile.description
        ));
    }
    if let Some(target) = cached.get(&selection) {
        return Ok(Some(Arc::clone(target)));
    }
    let path = Path::new(&profile.path);
    let missing = || {
        format!(
            "ICC profile “{}” is missing or unreadable. Choose it again in Color space.",
            profile.description
        )
    };
    let changed = || {
        format!(
            "ICC profile “{}” has changed. Choose it again in Color space.",
            profile.description
        )
    };
    let (file, size) = profile_file(path).ok_or_else(|| {
        if fs::metadata(path).is_ok() {
            changed()
        } else {
            missing()
        }
    })?;
    if size != profile.size {
        return Err(changed());
    }
    let bytes = read_bytes(file, size).map_err(|_| missing())?;
    if bytes.len() as u64 != size || format!("{:x}", Sha256::digest(&bytes)) != profile.sha256 {
        return Err(changed());
    }
    if profile_description(&mut std::io::Cursor::new(&bytes), size, path).is_none() {
        return Err(format!(
            "“{}” is not a valid RGB export profile.",
            profile.description
        ));
    }
    let (forward, black) = transform(&bytes, selection.intent).ok_or_else(|| {
        format!(
            "PhotoCull could not convert to “{}” with the selected rendering intent.",
            profile.description
        )
    })?;
    let target = Arc::new(TargetProfile {
        bytes,
        path: fs::canonicalize(path).map_err(|_| missing())?,
        description: profile.description.clone(),
        forward,
        black,
    });
    cached.insert(selection, Arc::clone(&target));
    Ok(Some(target))
}

impl TargetProfile {
    pub(crate) fn convert<T>(
        &self,
        values: &[f32],
        alpha: Option<&[f32]>,
        quantize: impl Fn(f32) -> T,
        check: crate::export_encode::CheckCancelled<'_>,
    ) -> Result<Vec<T>, String> {
        const CHUNK: usize = 4096 * 3;
        let mut compensated = Vec::new();
        let mut output = vec![0.0; CHUNK.min(values.len())];
        let mut samples = Vec::with_capacity(values.len() + alpha.map_or(0, <[f32]>::len));
        let mut alpha = alpha.map(|values| values.iter().copied());
        for chunk in values.chunks(CHUNK) {
            check()?;
            let input: &[f32] =
                if self.black > 0.0 || chunk.iter().any(|v| !(0.0..=1.0).contains(v)) {
                    compensated.clear();
                    compensated.extend(chunk.iter().map(|&v| {
                        let v = if v.is_finite() {
                            v.clamp(0.0, 1.0)
                        } else {
                            0.0
                        };
                        v.mul_add(1.0 - self.black, self.black)
                    }));
                    &compensated
                } else {
                    chunk
                };
            let dst = &mut output[..chunk.len()];
            std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                self.forward.transform(input, dst)
            }))
            .ok()
            .and_then(Result::ok)
            .ok_or_else(|| format!("Could not convert pixels to “{}”.", self.description))?;
            if let Some(alpha) = &mut alpha {
                for (rgb, coverage) in dst.chunks_exact(3).zip(alpha) {
                    samples.extend(rgb.iter().copied().map(&quantize));
                    samples.push(quantize(coverage));
                }
            } else {
                samples.extend(dst.iter().copied().map(&quantize));
            }
        }
        Ok(samples)
    }
}

pub(crate) fn render_space(
    o: &ExportOptions,
    profile: Option<&TargetProfile>,
) -> (OutputSpace, OutputDepth) {
    if profile.is_some() {
        (OutputSpace::Rec2020, OutputDepth::F32Linear)
    } else {
        (o.effective_space(), o.effective_depth())
    }
}
