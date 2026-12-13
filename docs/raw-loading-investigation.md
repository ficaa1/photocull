# RAW loading

Culling first uses embedded JPEG/TIFF previews or companion JPEGs. By default, Fit and slideshows can use a small camera preview. Zooming to full resolution requests sensor detail when the best camera image is too small. The loupe keeps the available preview in place while the single LibRaw WASM worker renders the image. Full-detail requests use a separate cache entry so a small preview saved during browsing cannot satisfy a later zoom. Results and failures are cached to avoid repeated development.

## Sony a7 III zoom

The ILCE-7M3 stores a small processed JPEG in the ARW. Upscaling that JPEG loses fine detail. A sensor conversion alone can be much lighter or darker, even with camera white balance. The preview worker uses the JPEG as a reference only when a sensor render is already required.

For the full-frame 3:2 mode, the worker aligns the 6024 × 4024 sensor output with the camera’s 6000 × 4000 crop before rotation. When distortion correction is enabled, it uses the shot’s 16 radial samples and scales the result to fill the frame. The geometry follows the [Sony lens correction measurements in Lightcraft](https://github.com/storytold/lightcraft/blob/d58b4d67238ef1aafd8e3394a9f8428a3d91e561/docs/sony-lens-corrections.md). No lens database is needed.

At 1200 × 800, the worker matches the luminance distributions and measures the local color differences. A root mean square difference above 12 levels out of 255 after tone matching rejects the reference. Otherwise it combines the camera color with the aligned sensor detail. A noise estimate limits sharpening. The same process applies to half-size renders when the user requests them. A companion or embedded JPEG large enough for the request bypasses this processing.

Native Develop uses Lightcraft independently of this fallback. See [third-party notices](../THIRD_PARTY_NOTICES.md) for decoder licenses and source, and the [validation guide](validation.md) for preview-stripping fixture preparation.
