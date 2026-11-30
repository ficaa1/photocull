//! Export codec options missing from the pinned Lightcraft export layer.
use lightcraft_engine::export::{ExportFormat, ExportOptions, OutputDepth};
use lightcraft_pipeline::{DeepSamples, Rendered};
use lightcraft_raster::{Plane, Rgba8};
use serde::Deserialize;

pub(crate) type CheckCancelled<'a> = &'a dyn Fn() -> Result<(), String>;

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AvifSpeed {
    Faster,
    Balanced,
    Smaller,
}
#[derive(Clone, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ExtraOptions {
    pub webp_lossless: bool,
    pub avif_speed: AvifSpeed,
    #[serde(skip)]
    pub watermark: Option<crate::watermark::Watermark>,
}
impl Default for ExtraOptions {
    fn default() -> Self {
        Self {
            webp_lossless: false,
            avif_speed: AvifSpeed::Faster,
            watermark: None,
        }
    }
}
impl AvifSpeed {
    fn value(self) -> u8 {
        match self {
            Self::Faster => 10,
            Self::Balanced => 8,
            Self::Smaller => 6,
        }
    }
}

pub fn encode_rendered(
    r: &Rendered,
    o: &ExportOptions,
    extra: &ExtraOptions,
    meta: Option<&lightcraft_meta::Metadata>,
    check: CheckCancelled<'_>,
) -> Result<Vec<u8>, String> {
    if o.effective_depth() != OutputDepth::U8 {
        if let Some(deep) = &r.deep {
            return encode_deep(deep, o, extra, meta, check);
        }
    }
    encode_pixels(&r.image, o, extra, meta, check)
}

pub(crate) fn proof_frame(
    format: ExportFormat,
    bytes: Vec<u8>,
    check: CheckCancelled<'_>,
) -> Result<(&'static str, Vec<u8>), String> {
    use lightcraft_codecs::{EncodeImage, EncodeMeta, NamedSpace, Samples, SpaceOrigin};
    let mime = match format {
        ExportFormat::Jpeg => "image/jpeg",
        ExportFormat::Png => "image/png",
        ExportFormat::Webp => "image/webp",
        ExportFormat::Avif => "image/avif",
        ExportFormat::Jxl | ExportFormat::Tiff => "",
        _ => return Err("Unsupported proof format.".into()),
    };
    if !mime.is_empty() {
        return Ok((mime, bytes));
    }
    // TIFF and JPEG XL need a display format that all webviews can load.
    let decoded =
        lightcraft_codecs::decode(&bytes, Default::default()).map_err(|e| e.to_string())?;
    check()?;
    drop(bytes);
    if decoded.space.origin == SpaceOrigin::IccUnsupported {
        return Err("The exported ICC profile could not be read for display.".into());
    }
    let space = NamedSpace::Rec2020;
    let matrix = decoded.space.to_working().to_f32();
    let original_icc = decoded
        .icc
        .as_deref()
        .zip(decoded.space.trc.as_ref())
        .filter(|_| decoded.space.origin == SpaceOrigin::IccMatrixTrc && !decoded.grayscale);
    let icc = original_icc.map_or_else(
        || lightcraft_codecs::icc::write_named(space),
        |(icc, _)| icc.to_vec(),
    );
    let levels = if decoded.bit_depth == 8 { 255 } else { 65535 };
    let tables = original_icc.filter(|_| !decoded.float).map(|(_, trc)| {
        trc.each_ref().map(|curve| {
            (0..=levels)
                .map(|i| curve.to_linear(i as f32 / levels as f32))
                .collect::<Vec<_>>()
        })
    });
    let curve = space.trc();
    let channels = if decoded.alpha.is_some() { 4 } else { 3 };
    let quantize = |v: f32| (v.clamp(0.0, 1.0) * 65535.0).round() as u16;
    let mut pixels = vec![0; decoded.image.data.len() * channels];
    lightcraft_raster::par_rows(&mut pixels, decoded.image.width * channels, |y, row| {
        for (x, (out, rgb)) in row
            .chunks_exact_mut(channels)
            .zip(decoded.image.row(y))
            .enumerate()
        {
            for c in 0..3 {
                out[c] = if let Some(tables) = &tables {
                    let table = &tables[c];
                    let i = table.partition_point(|&v| v < rgb[c]).min(levels);
                    let lower = i.saturating_sub(1);
                    let best = if rgb[c] - table[lower] < table[i] - rgb[c] {
                        lower
                    } else {
                        i
                    };
                    (best * (65535 / levels)) as u16
                } else if let Some((_, trc)) = original_icc {
                    quantize(trc[c].from_linear(rgb[c]))
                } else {
                    let [r, g, b] = matrix[c];
                    quantize(curve.from_linear(r * rgb[0] + g * rgb[1] + b * rgb[2]))
                };
            }
            if let Some(alpha) = &decoded.alpha {
                out[3] = quantize(alpha.row(y)[x]);
            }
        }
    });
    let image = EncodeImage::new(
        decoded.width,
        decoded.height,
        channels as u8,
        Samples::U16(&pixels),
    );
    let meta = EncodeMeta {
        icc: Some(&icc),
        ..Default::default()
    };
    check()?;
    lightcraft_codecs::encode_png(&image, &meta)
        .map(|png| ("image/png", png))
        .map_err(|e| e.to_string())
}

pub(crate) fn encode_profile(
    deep: &lightcraft_pipeline::DeepImage,
    alpha: Option<&Plane>,
    o: &ExportOptions,
    extra: &ExtraOptions,
    profile: &crate::export_icc::TargetProfile,
    meta: Option<&lightcraft_meta::Metadata>,
    check: CheckCancelled<'_>,
) -> Result<Vec<u8>, String> {
    use lightcraft_codecs::{
        encode_jxl, encode_png, encode_tiff, EncodeImage, EncodeMeta, JxlOptions, Samples,
    };
    let mut deep = std::borrow::Cow::Borrowed(deep);
    if let Some(mark) = &extra.watermark {
        mark.deep(deep.to_mut());
    }
    if o.sharpen != lightcraft_engine::export::SharpenFor::None {
        lightcraft_engine::export::output_sharpen_deep(deep.to_mut(), o.sharpen, o.sharpen_amount);
    }
    let DeepSamples::F32(values) = &deep.samples else {
        return Err("ICC export needs a full-precision render.".into());
    };
    let exif = meta.map(lightcraft_meta::write_exif);
    let xmp = meta.map(|m| lightcraft_meta::write_xmp(m, None));
    let meta = EncodeMeta {
        icc: Some(&profile.bytes),
        exif: exif.as_deref(),
        xmp: xmp.as_deref(),
        ppi: Some(o.ppi),
    };
    let encode = |samples: Samples<'_>| {
        check()?;
        let channels = if alpha.is_some() { 4 } else { 3 };
        let img = EncodeImage::new(deep.width as u32, deep.height as u32, channels, samples);
        match o.format {
            ExportFormat::Jpeg => return encode_jpeg_checked(&img, o, &meta, check),
            ExportFormat::Tiff => encode_tiff(&img, o.tiff_compression, &meta),
            ExportFormat::Png => encode_png(&img, &meta),
            ExportFormat::Jxl => encode_jxl(
                &img,
                &JxlOptions {
                    quality: o.quality,
                    lossless: o.jxl_lossless,
                    effort: o.jxl_effort,
                    progressive: o.jxl_progressive,
                    ..Default::default()
                },
                &meta,
            ),
            _ => return Err("This format cannot embed the selected ICC profile.".into()),
        }
        .map_err(|e| e.to_string())
    };
    let alpha = alpha.map(|plane| plane.data.as_slice());
    if o.effective_depth() == OutputDepth::U8 {
        let samples = profile.convert(
            values,
            alpha,
            |v| (v.clamp(0.0, 1.0) * 255.0).round() as u8,
            check,
        )?;
        encode(Samples::U8(&samples))
    } else {
        let samples = profile.convert(
            values,
            alpha,
            |v| (v.clamp(0.0, 1.0) * 65535.0).round() as u16,
            check,
        )?;
        encode(Samples::U16(&samples))
    }
}

fn encode_jpeg_checked(
    image: &lightcraft_codecs::EncodeImage<'_>,
    o: &ExportOptions,
    meta: &lightcraft_codecs::EncodeMeta<'_>,
    check: CheckCancelled<'_>,
) -> Result<Vec<u8>, String> {
    use lightcraft_codecs::{encode_jpeg, ChromaSubsampling};
    let Some(kb) = o.limit_kb else {
        check()?;
        return encode_jpeg(image, o.quality, ChromaSubsampling::S444, meta)
            .map_err(|e| e.to_string());
    };
    let limit = u64::from(kb) * 1024;
    let (mut low, mut high) = (1, o.quality.min(100));
    let mut best = None;
    while low <= high {
        check()?;
        let quality = low + (high - low) / 2;
        let bytes = encode_jpeg(image, quality, ChromaSubsampling::S420, meta)
            .map_err(|e| e.to_string())?;
        if bytes.len() as u64 <= limit {
            best = Some(bytes);
            low = quality + 1;
        } else {
            high = quality - 1;
        }
    }
    best.ok_or_else(|| format!("Cannot fit within {kb} KB."))
}

pub fn encode_deep(
    deep: &lightcraft_pipeline::DeepImage,
    o: &ExportOptions,
    extra: &ExtraOptions,
    meta: Option<&lightcraft_meta::Metadata>,
    check: CheckCancelled<'_>,
) -> Result<Vec<u8>, String> {
    let mut deep = std::borrow::Cow::Borrowed(deep);
    if let Some(mark) = &extra.watermark {
        mark.deep(deep.to_mut());
    }
    if o.format != ExportFormat::Avif {
        check()?;
        return lightcraft_engine::export::encode_deep(&deep, o, meta);
    }
    if o.sharpen != lightcraft_engine::export::SharpenFor::None {
        lightcraft_engine::export::output_sharpen_deep(deep.to_mut(), o.sharpen, o.sharpen_amount);
    }
    let DeepSamples::U16(samples) = &deep.samples else {
        return Err("AVIF needs integer samples.".into());
    };
    let exif = meta.map(lightcraft_meta::write_exif);
    let em = lightcraft_codecs::EncodeMeta {
        exif: exif.as_deref(),
        ..Default::default()
    };
    check()?;
    lightcraft_codecs::encode_avif(
        &lightcraft_codecs::EncodeImage::new(
            deep.width as u32,
            deep.height as u32,
            3,
            lightcraft_codecs::Samples::U16(samples),
        ),
        o.quality,
        extra.avif_speed.value(),
        &em,
    )
    .map_err(|e| e.to_string())
}

pub fn encode_pixels(
    img: &Rgba8,
    o: &ExportOptions,
    extra: &ExtraOptions,
    meta: Option<&lightcraft_meta::Metadata>,
    check: CheckCancelled<'_>,
) -> Result<Vec<u8>, String> {
    let mut img = std::borrow::Cow::Borrowed(img);
    if let Some(mark) = &extra.watermark {
        mark.rgba(img.to_mut());
    }
    let jpeg_limit = o.format == ExportFormat::Jpeg && o.limit_kb.is_some();
    if !jpeg_limit
        && (!matches!(o.format, ExportFormat::Webp | ExportFormat::Avif)
            || o.format == ExportFormat::Webp && extra.webp_lossless)
    {
        check()?;
        return lightcraft_engine::export::encode_with_metadata(&img, o, meta);
    }
    if o.sharpen != lightcraft_engine::export::SharpenFor::None {
        lightcraft_engine::export::output_sharpen(img.to_mut(), o.sharpen, o.sharpen_amount);
    }
    let profile = lightcraft_codecs::icc::write_named(lightcraft_engine::export::named_space(
        o.effective_space(),
    ));
    let exif = meta.map(lightcraft_meta::write_exif);
    let xmp = meta.map(|m| lightcraft_meta::write_xmp(m, None));
    let em = lightcraft_codecs::EncodeMeta {
        icc: Some(&profile),
        exif: exif.as_deref(),
        xmp: xmp.as_deref(),
        ppi: Some(o.ppi),
    };
    check()?;
    if jpeg_limit {
        return encode_jpeg_checked(&lightcraft_codecs::EncodeImage::rgba8(&img), o, &em, check);
    }
    if o.format == ExportFormat::Avif {
        return lightcraft_codecs::encode_avif(
            &lightcraft_codecs::EncodeImage::rgba8(&img),
            o.quality,
            extra.avif_speed.value(),
            &em,
        )
        .map_err(|e| e.to_string());
    }
    if img.width > 16383 || img.height > 16383 {
        return Err("WebP supports dimensions up to 16383 pixels.".into());
    }
    let rgba = img.data.as_flattened();
    let encoded = webp::Encoder::from_rgba(rgba, img.width as u32, img.height as u32)
        .encode_simple(false, o.quality as f32)
        .map_err(|e| format!("WebP encoding failed: {e:?}"))?;
    let alpha = img.data.iter().any(|p| p[3] != 255);
    // Add standard extended RIFF chunks while retaining the encoder's image/alpha bitstream.
    let mut body = b"WEBP".to_vec();
    let mut vp8x = vec![
        0x20 | if alpha { 0x10 } else { 0 }
            | if exif.is_some() { 0x08 } else { 0 }
            | if xmp.is_some() { 0x04 } else { 0 },
        0,
        0,
        0,
    ];
    vp8x.extend_from_slice(&((img.width - 1) as u32).to_le_bytes()[..3]);
    vp8x.extend_from_slice(&((img.height - 1) as u32).to_le_bytes()[..3]);
    chunk(&mut body, b"VP8X", &vp8x);
    chunk(&mut body, b"ICCP", &profile);
    let mut pos = 12;
    while pos + 8 <= encoded.len() {
        let size = u32::from_le_bytes(encoded[pos + 4..pos + 8].try_into().unwrap()) as usize;
        let end = pos + 8 + size + (size & 1);
        if end > encoded.len() {
            return Err("Invalid WebP encoder output.".into());
        }
        if &encoded[pos..pos + 4] != b"VP8X" {
            body.extend_from_slice(&encoded[pos..end]);
        }
        pos = end;
    }
    if let Some(exif) = exif {
        chunk(&mut body, b"EXIF", &exif);
    }
    if let Some(xmp) = xmp {
        chunk(&mut body, b"XMP ", xmp.as_bytes());
    }
    let mut out = b"RIFF".to_vec();
    out.extend_from_slice(&(body.len() as u32).to_le_bytes());
    out.extend(body);
    Ok(out)
}
fn chunk(out: &mut Vec<u8>, name: &[u8; 4], data: &[u8]) {
    out.extend_from_slice(name);
    out.extend_from_slice(&(data.len() as u32).to_le_bytes());
    out.extend_from_slice(data);
    if data.len() & 1 != 0 {
        out.push(0);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn png_mark(
        anchor: &str,
        pixel: [u8; 4],
        options: &ExportOptions,
    ) -> crate::watermark::Watermark {
        let mut src = Rgba8::new(2, 1);
        src.data.fill(pixel);
        let bytes = lightcraft_codecs::encode_png(
            &lightcraft_codecs::EncodeImage::rgba8(&src),
            &Default::default(),
        )
        .unwrap();
        let settings: crate::watermark::Settings = serde_json::from_value(serde_json::json!({
            "enabled": true, "text": "©", "textPng": bytes, "scale": 40, "padding": 10,
            "opacity": 50, "anchor": anchor,
        }))
        .unwrap();
        settings
            .prepare(std::path::Path::new(""), options)
            .unwrap()
            .unwrap()
    }

    #[test]
    fn resized_watermark_respects_every_anchor_and_png_alpha() {
        for (anchor, left, top) in [
            ("topLeft", 1, 1),
            ("topCenter", 8, 1),
            ("topRight", 15, 1),
            ("centerLeft", 1, 4),
            ("center", 8, 4),
            ("centerRight", 15, 4),
            ("bottomLeft", 1, 7),
            ("bottomCenter", 8, 7),
            ("bottomRight", 15, 7),
        ] {
            let mark = png_mark(anchor, [255, 255, 255, 128], &ExportOptions::default());
            let mut image = Rgba8::new(20, 10);
            image.data.fill([0, 0, 0, 255]);
            mark.rgba(&mut image);
            for (i, pixel) in image.data.iter().enumerate() {
                let within =
                    (left..left + 4).contains(&(i % 20)) && (top..top + 2).contains(&(i / 20));
                assert_eq!(
                    *pixel,
                    if within {
                        [64, 64, 64, 255]
                    } else {
                        [0, 0, 0, 255]
                    },
                    "{anchor} at {i}"
                );
            }
        }
    }

    #[test]
    fn translucent_red_png_over_black_keeps_green_and_blue_zero() {
        for (format, depth, red) in [
            (ExportFormat::Png, 8, 64),
            (ExportFormat::Png, 16, 64),
            (ExportFormat::Tiff, 32, 137),
        ] {
            let options = ExportOptions {
                format,
                bit_depth: Some(depth),
                ..Default::default()
            };
            let mark = png_mark("topLeft", [255, 0, 0, 128], &options);
            let mut image = Rgba8::new(20, 10);
            image.data.fill([0, 0, 0, 255]);
            let rendered = Rendered {
                histogram: lightcraft_raster::Histogram::of_srgb8(&image),
                image,
                deep: (depth != 8).then(|| lightcraft_pipeline::DeepImage {
                    width: 20,
                    height: 10,
                    space: options.effective_space(),
                    samples: if depth == 32 {
                        DeepSamples::F32(vec![0.; 600])
                    } else {
                        DeepSamples::U16(vec![0; 600])
                    },
                }),
            };
            let extra = ExtraOptions {
                watermark: Some(mark),
                ..Default::default()
            };
            let bytes = encode_rendered(&rendered, &options, &extra, None, &|| Ok(())).unwrap();
            let pixels = lightcraft_codecs::decode(&bytes, Default::default())
                .unwrap()
                .to_srgb8();
            assert_eq!(pixels.data[21], [red, 0, 0, 255], "{depth}-bit {format:?}");
        }
    }

    #[test]
    fn watermark_blends_at_native_precision_and_preserves_float_headroom() {
        use lightcraft_engine::export::{DeepImage, OutputSpace};
        for float in [false, true] {
            let depth = if float { 32 } else { 16 };
            let options = ExportOptions {
                format: ExportFormat::Tiff,
                bit_depth: Some(depth),
                ..Default::default()
            };
            let mark = png_mark("topLeft", [255; 4], &options);
            let mut image = DeepImage {
                width: 20,
                height: 10,
                space: OutputSpace::Srgb,
                samples: if float {
                    DeepSamples::F32(vec![2.0; 600])
                } else {
                    DeepSamples::U16(vec![1000; 600])
                },
            };
            mark.deep(&mut image);
            let pixel = 3 * 21;
            match image.samples {
                DeepSamples::U16(s) => {
                    assert_eq!(s[0], 1000);
                    assert!((i32::from(s[pixel]) - 33268).abs() <= 1);
                }
                DeepSamples::F32(s) => {
                    assert_eq!(s[0], 2.0);
                    assert!((s[pixel] - 1.5).abs() < 0.0001);
                }
            }
        }
    }

    #[test]
    fn every_export_format_encodes_the_watermark_at_its_supported_depths() {
        use lightcraft_pipeline::DeepImage;
        use ExportFormat::*;
        for format in [Jpeg, Png, Tiff, Jxl, Webp, Avif] {
            for &(depth, _) in ExportOptions::bit_depths(format) {
                let o = ExportOptions {
                    format,
                    bit_depth: Some(depth),
                    quality: 95,
                    ..Default::default()
                };
                let extra = ExtraOptions {
                    watermark: Some(png_mark("topLeft", [255; 4], &o)),
                    ..Default::default()
                };
                let mut image = Rgba8::new(64, 64);
                image.data.fill([0, 0, 0, 255]);
                let deep = (depth != 8).then(|| DeepImage {
                    width: 64,
                    height: 64,
                    space: o.effective_space(),
                    samples: if depth == 32 {
                        DeepSamples::F32(vec![0.; 64 * 64 * 3])
                    } else {
                        DeepSamples::U16(vec![0; 64 * 64 * 3])
                    },
                });
                let r = Rendered {
                    histogram: lightcraft_raster::Histogram::of_srgb8(&image),
                    image,
                    deep,
                };
                let bytes = encode_rendered(&r, &o, &extra, None, &|| Ok(())).unwrap();
                if format == Avif {
                    // AVIF is encode-only in Lightcraft.
                    assert_eq!(&bytes[4..12], b"ftypavif");
                    assert_ne!(
                        bytes,
                        encode_rendered(&r, &o, &ExtraOptions::default(), None, &|| Ok(()))
                            .unwrap()
                    );
                    continue;
                }
                let decoded = lightcraft_codecs::decode(&bytes, Default::default())
                    .unwrap()
                    .to_srgb8();
                assert!(
                    decoded.data[12 * 64 + 15][0] > 100,
                    "{format:?} {depth}-bit watermark"
                );
                assert!(
                    decoded.data[40 * 64 + 40][0] < 25,
                    "{format:?} {depth}-bit background"
                );
            }
        }
    }

    #[test]
    fn image_presets_require_a_picked_png_before_preview_and_export() {
        use std::{
            fs,
            time::{SystemTime, UNIX_EPOCH},
        };
        let dir = std::env::temp_dir().join(format!(
            "photocull-mark-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir(&dir).unwrap();
        let file = dir.join("logo.png");
        let mut image = Rgba8::new(2, 1);
        image.data.fill([255; 4]);
        let bytes = lightcraft_codecs::encode_png(
            &lightcraft_codecs::EncodeImage::rgba8(&image),
            &Default::default(),
        )
        .unwrap();
        fs::write(&file, bytes).unwrap();
        let file = dunce::canonicalize(file).unwrap();
        let settings = || {
            serde_json::from_value::<crate::watermark::Settings>(serde_json::json!({
                "enabled": true, "type":"image", "imagePath":file
            }))
            .unwrap()
        };
        assert!(settings().prepare(&dir, &Default::default()).is_err());
        assert!(crate::watermark::preview(&dir, file.to_str().unwrap()).is_err());
        let path = crate::watermark::approve(&dir, &file).unwrap();
        assert!(settings()
            .prepare(&dir, &Default::default())
            .unwrap()
            .is_some());
        assert!(crate::watermark::preview(&dir, &path)
            .unwrap()
            .starts_with(b"\x89PNG"));
        fs::write(&file, b"invalid").unwrap();
        assert!(settings().prepare(&dir, &Default::default()).is_err());
        fs::remove_file(&file).unwrap();
        assert!(crate::watermark::preview(&dir, &path)
            .unwrap_err()
            .contains("missing"));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn watermark_rejects_malformed_rasters_and_renders_headless_text() {
        let options = ExportOptions::default();
        for png in [vec![1, 2, 3], {
            let mut header = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR".to_vec();
            header.extend_from_slice(&[255; 17]);
            header
        }] {
            let settings: crate::watermark::Settings = serde_json::from_value(serde_json::json!({
                "enabled":true, "text":"test", "textPng":png
            }))
            .unwrap();
            assert!(settings
                .prepare(std::path::Path::new(""), &options)
                .is_err());
        }
        let settings: crate::watermark::Settings = serde_json::from_value(serde_json::json!({
            "enabled":true, "text":"© Studio", "scale":50
        }))
        .unwrap();
        let mut image = Rgba8::new(200, 100);
        settings
            .prepare(std::path::Path::new(""), &options)
            .unwrap()
            .unwrap()
            .rgba(&mut image);
        assert!(image.data.iter().any(|p| p[3] > 0 && p[0] == 255));
    }

    #[test]
    fn lossy_webp_quality_profile_metadata_and_readback() {
        let mut img = Rgba8::new(128, 96);
        for (i, p) in img.data.iter_mut().enumerate() {
            *p = [
                ((i % 128) * 255 / 127) as u8,
                ((i / 128) * 255 / 95) as u8,
                (((i % 128) + (i / 128)) * 255 / 222) as u8,
                255,
            ];
        }
        let o = ExportOptions {
            format: ExportFormat::Webp,
            quality: 80,
            ..Default::default()
        };
        let meta = lightcraft_meta::Metadata {
            artist: Some("PhotoCull test".into()),
            ..Default::default()
        };
        let bytes =
            encode_pixels(&img, &o, &ExtraOptions::default(), Some(&meta), &|| Ok(())).unwrap();
        assert!(bytes.windows(4).any(|s| s == b"VP8 "));
        let d = lightcraft_codecs::decode(&bytes, Default::default()).unwrap();
        assert_eq!((d.width, d.height), (128, 96));
        assert!(d.icc.is_some());
        assert_eq!(
            lightcraft_meta::extract(&bytes).artist.as_deref(),
            Some("PhotoCull test")
        );
        let back = d.to_srgb8();
        let error: f64 = img
            .data
            .iter()
            .zip(back.data.iter())
            .flat_map(|(a, b)| (0..3).map(move |i| (a[i] as f64 - b[i] as f64).abs()))
            .sum::<f64>()
            / (128.0 * 96.0 * 3.0);
        assert!(error < 5.0, "mean channel error {error}");
        let low = encode_pixels(
            &img,
            &ExportOptions {
                quality: 10,
                ..o.clone()
            },
            &ExtraOptions::default(),
            None,
            &|| Ok(()),
        )
        .unwrap();
        assert!(low.len() < bytes.len());
        let lossless = encode_pixels(
            &img,
            &o,
            &ExtraOptions {
                webp_lossless: true,
                ..Default::default()
            },
            None,
            &|| Ok(()),
        )
        .unwrap();
        assert_eq!(
            lightcraft_codecs::decode(&lossless, Default::default())
                .unwrap()
                .to_srgb8()
                .data,
            img.data
        );
    }
}
