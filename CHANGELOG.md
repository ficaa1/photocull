# Changelog

All notable changes to PhotoCull are documented here. This file follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.11.0] - 2026-12-28

This release is about waiting less. The times below were measured with synthetic photos and simulated slow drives and connections.

### Filters

- Filter photos by stars. Open **Filters** and choose a minimum such as **★★★ or more**, an exact rating or **No stars**. The star filter works together with search, colors, flags and the other filters.

### Opening and browsing

- Search, filters and burst stacks work right after you open a folder. PhotoCull reads the headers of JPEG and Sony ARW files itself, then ExifTool checks every photo in the background. For 1,000 full-size JPEGs the wait drops from 9 s to 0.5 s. Nikon NEF, DNG and most other RAW files still wait for ExifTool.
- Grid thumbnails of JPEGs use the full HD preview that many cameras store in the file. After a fast scroll through 100 photos on a slow card, the thumbnails appear after 0.6 s instead of 23 s. A photo with damaged image data can still show a clean thumbnail; the damage shows in Review.
- Photos you have scrolled past stop loading, so the ones on screen come first. The Linux app gets no faster from this.

### Server mode

- Reopening a folder from another device finishes much sooner, because the page asks for many photos at once. Over a connection with a 30 ms round trip, 300 photos take 0.6 s instead of 22 s.
- If the connection drops while a folder is being read, the page shows **Connection lost. Retrying…** and continues where it stopped.
- The server compresses the page, and browsers keep its files until the next version. On slow 4G a reload is usable after 0.4 s instead of 9 s. Restart the server after updating its files, and don't let a reverse proxy cache `/`.
- Phones and tablets load previews that fit their screen. When you zoom in, a sharper preview loads first and the full image after it.

### Rename, copy and Tether

- Batch Rename and its Undo refresh the photos once instead of twice per photo. Renaming 100 photos in Review takes 0.2 s instead of 2.4 s.
- Copying picks again into a folder that already has most of them is faster and no longer runs out of memory with thousands of photos.
- In long tethered shoots without RAW files on the computer, the camera fires sooner after you press the on-screen shutter. With 5,000 photos it takes 0.3 s instead of 5.8 s.

### Fixed

- Good photos no longer show "Preview unavailable" after you switch views, page through the Copy dialog or use a window with more than 128 photos on screen.

## [0.10.0] - 2026-12-13

### Review and Grid

- Review and Grid keep the current thumbnail in view as you move through a shoot. Clearing a search keeps your filters, and finishing the unreviewed photos shows a summary with shortcuts to the results.
- See how many photos you’re rating beside the stars. Tap the count to return to the current photo. **Clear** removes a flag, with separate controls for **Undo** and **Redo**.
- Press **Ctrl/Cmd+F** to search, **Home** or **End** to jump to the first or last visible photo, or **Page Up** and **Page Down** to move a page at a time. Hold **Shift** with the navigation keys to extend your selection.
- Compact layouts keep the review panel and Compare controls within reach on smaller windows.

### RAW zoom and speed

- At 100% zoom, PhotoCull keeps the preview on screen while it loads full detail. With the default settings, it uses a full-size camera JPEG when available and renders sensor detail when the preview is too small.
- For full-frame 3:2 Sony a7 III ARWs, PhotoCull uses the embedded JPEG as a reference to match its color and contrast when it can align the images. The match is approximate and leaves Develop and finished-image exports unchanged.
- Moving through large folders and search results takes less work. Focus analysis reuses cached previews, and adjusting the Focus Mask reuses the detail map for the current photo.

### Bursts and focus

- Open **Compare burst** to see the visible frames together. Use **Zoom to AF** (**Shift+A**) to inspect each linked photo at its own recorded focus point.
- **Keep sharpest** shows ranked crops and warns before changing previous picks or flags on filtered-out frames. Sharpness scoring favors detail at the recorded focus point and gives less weight to noise.
- The Live View focus meter accounts for changes in the sampled area. Highlight and shadow percentages now match the exposure warnings.

### Fixed

- **Delete rejects** and **Empty trash** stop if the photos change after you open the confirmation. Review the updated selection before deleting.
- Auto-advance stays on the last photo when it still matches the current filter.

## [0.9.9] - 2026-12-02

### Tether

- **Recover from card…** in Tether previews and imports missed Sony ARW and JPEG captures from a mounted card while the shoot stays open. Tether also tries listing all USB storages when the camera reports no logical card volume. Files from another camera are skipped and counted.
- Switch between **Capture** and **Selects** in the Tether dock. Move selected photos with their JPEGs and XMP sidecars and undo the move to restore their original paths.
- Save and reuse named Capture Naming presets. Templates now support lens, 35 mm equivalent focal length and parent folder. Batch Rename also supports rating and color label.
- Drag custom guides over photos in Tether and Review. **Follow crop** aligns guides, aspect mattes and reference overlays with the saved crop.

### Export finished images

- Turn on **Export multiple presets** to create several versions of the same photos in one run. Each preset writes to its own subfolder, and the summary shows what each preset exported, skipped or failed to write.
- Choose an installed RGB ICC profile or open one from a file. Export embeds that profile in JPEG, PNG, 8- or 16-bit TIFF, and lossless JPEG XL. A preset with a missing or changed profile stops the batch before it writes any files.
- Turn on **Proof** in Review, Develop or Tether to see a saved export preset’s color, dimensions, sharpening and compression on the selected photo.
- Finished-image export refuses camera card destinations, including folders marked with **Treat folder as card**.

### Develop

- Hold a **Speed Edit** shortcut and drag or scroll over a RAW photo in Develop, Review or the Tether loupe. See the value as you adjust it and undo the whole gesture in one step.
- Open **Crop** to reframe a RAW with presets or a custom aspect ratio. Straighten with the slider or draw a horizon line, then rotate or flip the photo as needed. RAW exports use the saved framing.
- Open **Perspective** to straighten converging lines with automatic Upright, guides drawn on the photo, or manual sliders. Trim empty corners with **Constrain crop**. RAW exports use the saved correction.

### Fixed

- **Copy picks** can now copy into a subfolder inside an open folder or SD card (including named subfolders), while still refusing to overwrite existing files or copy directly into a photo’s source folder.
- Desktop error messages from the Tauri shell now surface properly in dialogs and toasts instead of failing silently.

## [0.9.8] - 2026-11-27

### Copy selected originals

Select photos in the grid and open **Copy picks** to see their thumbnails and filenames before copying. A multi-selection opens on **Selected photos**. Switch to **All picks** to review every flagged pick in the folder, including those outside the current filter. You can also choose a single current photo. Copying preserves the originals and their pick flags.

### Tether and Live View

- Use **Watch Hot Folder…** to bring RAW and JPEG files from another capture application into the active shoot. PhotoCull waits for files to settle, applies the shoot's naming and metadata, pairs companions that arrive later and remembers accepted files when you reopen the shoot.
- Turn on **Focus meter** to track relative detail in the loupe area or at up to three pinned points. Shift-click the live image to add a point. On smaller windows the graph moves clear of the image.
- The Camera panel exposes **Live View Setting Effect** and **Live View Quality** when the Sony body advertises them. Nearer and farther lens steps now show their direction and size, with the camera's reason when a step is unavailable.

### Culling and editing

- Compare sends keyboard ratings and flags to the highlighted pane as soon as it opens.
- Long filenames keep their distinguishing endings in Grid, Compare and the next-capture display. Unreadable thumbnails show **Preview unavailable**, and dark images have a visible edge.
- On narrow windows, **Adjustments** opens a drawer in Develop and keyboard shortcut actions wrap below their labels.
- Toolbar hover and pressed states are distinct. Photo counts use digit grouping and singular labels, and small files display their size in bytes or KB.

## [0.9.7] - 2026-11-26

### Capture and culling

- The Tether dock keeps the capture source, destination and next filename visible while you scroll the camera tools. Naming previews can use the connected camera's information.
- Compare now pages through selections larger than four. Move between groups and rate or flag the active photo without rebuilding your selection.
- If a flag, rating or trash decision fails to save, retry it on the original photo, even after auto-advance or reopening the folder.
- Remove individual metadata filters from the results view. An empty folder now offers to scan subfolders.
- Smaller windows group workspace and output commands into menus. Press Cmd+K or Ctrl+K to open the command palette while typing in photo search.

## [0.9.2] - 2026-11-06

### Fixed

- The macOS app is ad-hoc signed, so a downloaded copy no longer opens as "damaged". The first launch asks for **Open Anyway** in Privacy & Security. Builds are still not notarized.

## [0.9.1] - 2026-11-06

### Fixed

- Hand-off files stay relative to the photo folder when it is opened through a symlink, junction, Windows short path or macOS `/var` alias, so edits survive moving the folder.
- Copy picks resolves each original to its real path, accepting equivalent source paths and refusing links that lead outside the source folder.

## [0.9.0] - 2026-11-06

### Added

- Searchable command palette with recent commands and filename navigation, customizable shortcuts, and current bindings in Help.
- Portable settings bundles with import preview, path mapping and a restorable backup; modal, skippable Welcome and local diagnostics with rotating logs.
- Resumable whole-card backups with SHA-256 verification, complete-backup status and explicit rechecking; optional hash verification for Copy picks.
- Configurable camera-card layouts, manual card folders and backup naming.
- Portable XMP autosave for decisions, colors, RAW adjustments, effective recipe settings, external-editor attribution and hand-off records; source-write policy and newer-sidecar merging when reopening folders.
- Autofocus-point overlays and focus-centered 100% zoom; capture-time burst stacks, cached preview-detail ranking and confirmed, undoable Keep sharpest.
- Two-to-four-photo Compare with linked zoom/pan, and draggable Develop before/after splits.
- Configurable external editors with TIFF/PNG/JPEG hand-offs, color space, multi-file launch, exit/watch save detection, destinations and confirmed cleanup.
- Recipe duplication/import/export, finished-image export presets and lossy WebP export.
- MIT license, contributor/security guidance, offline third-party inventory and in-app About credits.
- Newcomer installation and workflow guide, documentation index and public project metadata.

### Changed

- App bar, split menus, view toolbar, sidebars, thumbnail badges and dialogs use a consistent compact layout; the grid-size control stays in the status bar.
- Tab/Shift+Tab moves focus; menus own keyboard input, support typeahead and return focus when closed. View switching uses G/E/D or Ctrl+Tab.
- Finished-image exports run at half the logical core count, rounded down, with one to three simultaneous photos. AVIF defaults to Faster; lossless WebP remains available.

### Fixed

- Explicit sRGB conversion and ICC tagging for generated previews, including 16-bit TIFFs, while leaving display conversion to the webview/OS.
- Remembered external-editor folders, saved-result visibility across views and preview file handles during replacement/cleanup.
- XMP merges preserve unrelated application metadata and distinct RDF subjects; shared-sidecar conflicts and background write failures are reported without losing local decisions.
- Relative hand-off paths survive moving photo trees; missing hand-offs fall back to original previews.
- Compare selection stays valid across filters and sessions, linked zoom resets for each new comparison, and burst decisions refresh through undo/redo.
- Autofocus overlays use orientation/crop-aware geometry, including Sony preview-coordinate dimensions.
- Welcome holds automatic card opening until a choice is made; explicit folder/editor/card choices also prevent late discovery from overriding that launch.
- Filename navigation works across empty filters, and system fullscreen shortcuts remain available while editing text.

## [0.8.0] - 2026-11-05

### Added

- Lightcraft RAW development with recipes, per-photo adjustments, interactive histograms and clipping warnings.
- Loupe zoom and pan, Dehancer TIFF hand-off and saved-result detection.
- JPEG, JPEG XL, TIFF, PNG, AVIF and WebP export with color, metadata and naming controls.
- Opt-in Lensfun database download and lens corrections.
- Windows and Apple Silicon installer builds and tag release uploads.

### Fixed

- Source protection through symlinked export paths.
- macOS UI smoke setup and bundled Node license distribution.

## [0.7.0] - 2026-11-05

### Added

- Tauri desktop shell using the system webview and a bundled Node sidecar.
- Photo deletion with in-app Trash, multiple selection and adjustable preview-cache limits.

### Fixed

- Windows sidecar startup and cross-platform build setup.

## [0.6.0] - 2026-10-30

### Added

- Preview-first RAW and JPEG culling, ratings, picks, rejects and XMP sidecars.
- Gated WASM RAW fallback, cached rendering and unsupported-file suppression.
- Settings and presets, copy export with naming and embedded metadata.
- Cross-platform packaging, UI smoke checks and performance measurements.

0.7.0 is reconstructed from the versioned Tauri migration commits; it has no release tag. 0.6.0 and 0.8.0 correspond to the repository tags and 0.8.0 release notes.

[Unreleased]: https://github.com/ficaa1/photocull/compare/v0.11.0...HEAD
[0.11.0]: https://github.com/ficaa1/photocull/compare/v0.10.0...v0.11.0
[0.10.0]: https://github.com/ficaa1/photocull/compare/v0.9.9...v0.10.0
[0.9.9]: https://github.com/ficaa1/photocull/compare/v0.9.8...v0.9.9
[0.9.8]: https://github.com/ficaa1/photocull/compare/v0.9.7...v0.9.8
[0.9.7]: https://github.com/ficaa1/photocull/compare/v0.9.6...v0.9.7
[0.9.2]: https://github.com/ficaa1/photocull/compare/v0.9.1...v0.9.2
[0.9.1]: https://github.com/ficaa1/photocull/compare/v0.9.0...v0.9.1
[0.9.0]: https://github.com/ficaa1/photocull/releases/tag/v0.9.0
[0.8.0]: https://github.com/ficaa1/photocull/releases/tag/v0.8.0
[0.7.0]: https://github.com/ficaa1/photocull/commit/134f146
[0.6.0]: https://github.com/ficaa1/photocull/releases/tag/v0.6.0
