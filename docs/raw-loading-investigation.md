# RAW loading

Culling first uses embedded JPEG/TIFF previews or companion JPEGs. By default, Fit and slideshows can use a small camera preview. Zooming to full resolution requests sensor detail when the best camera image is too small. The loupe keeps the available preview in place while the single LibRaw WASM worker renders the image. Full-detail requests use a separate cache entry so a small preview saved during browsing cannot satisfy a later zoom. Results and failures are cached to avoid repeated development.

Native Develop uses Lightcraft independently of this fallback. See [third-party notices](../THIRD_PARTY_NOTICES.md) for decoder licenses and source, and the [validation guide](validation.md) for preview-stripping fixture preparation.
