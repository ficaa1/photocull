# Validation guide

Use disposable photo copies and an isolated `PHOTOCULL_DATA_DIR`. Never point smoke tests at a production library or settings directory. Generated fixtures, screenshots and reports belong in ignored `artifacts/` or temporary folders.

## Automated checks

Run `npm ci`, `npm test`, `npm run test:ui`, `node scripts/develop-ui-smoke.cjs` and `node scripts/image-export-ui-smoke.cjs`. These use synthetic fixtures and loopback services. The native shell additionally needs `cargo test --locked` and `cargo build --locked` in `src-tauri` on the target platform.

`node scripts/settings-ui-smoke.cjs - REPORT_FOLDER SONY_FIXTURE_FOLDER` and `node scripts/export-ui-smoke.cjs - REPORT_FOLDER SONY_FIXTURE_FOLDER` require copied `sample-01.ARW`, `sample-01.JPG` and `sample-02.JPG`. Running the settings smoke without arguments uses synthetic fixtures and temporary reports. The checks cover settings persistence, presets, filename planning, XMP escaping and embedded metadata. Windows Shell metadata checks run on Windows.

## RAW fallback

`node scripts/prepare-raw-cases.cjs PHOTO_FIXTURE_FOLDER` makes preview-stripped copies after checking that JPEG ranges do not overlap sensor data. It accepts a Sony preview and thumbnail with or without a separate `JpgFromRaw`. Set `PHOTOCULL_RAW_CASES` to the resulting `photocull-cases` folder for Node tests, or pass it to `raw-ui-smoke.cjs`. Set `PHOTOCULL_RAW_FIXTURE` to the intact disposable ARW to check embedded preview extraction.

Run `node scripts/viewer-ui-smoke.cjs - REPORT_FOLDER SONY_FIXTURE_FOLDER` with a disposable `sample-01.ARW`. For a full-frame a7 III capture, it checks that the camera preview gives way to 24 MP of matched RAW detail at 100%. The smoke copies only the ARW, so a companion JPEG cannot mask the result.

## Tether Hot Folder

Run `node --test --test-name-pattern='stable external-app arrivals' test/tether.test.cjs` for the private desktop sidecar path with synthetic arrivals and a stand-in for native exclusive publication. Run `PHOTOCULL_TETHER_SCREENSHOTS=artifacts/tether node scripts/tether-ui-smoke.cjs` to exercise the dock and Follow in Chromium and save `artifacts/tether/hot-folder-watching.png`.

In the native desktop app, use separate temporary incoming and capture directories. With no camera connected, start by choosing **Watch Hot Folder…**. Cancel one native pick, then select the incoming folder and confirm the dock shows it. Copy a disposable JPEG in chunks and rename a disposable RAW from a temporary extension. Try RAW first and JPEG first with matching stems, change a JPEG’s rating before its RAW arrives, and verify one counter advance and one Library item per completed pair. Confirm Follow, configured naming, initial ratings, capture metadata and Develop settings. Compare incoming names and hashes before and after. Try an overlapping capture or backup directory, a missing source, **Stop Watching**, and resuming the shoot after restarting the app. Check that USB and Wi-Fi still connect after the watch stops.

## Sony camera Live View settings

Run `cargo test --locked camera_live_view_settings` from `src-tauri` for scripted SDI 200 and 300 sessions. They check advertised rows, locked and missing settings, the SDI 300 Set list, exact one-byte writes and readback, and access changes after a refresh.

On a supported native desktop, record the body firmware and negotiated SDI version. Use an α7 III over USB and an α7C II over USB and Wi-Fi. Check the Camera settings on connect and while streaming. Change Setting Effect on the body where the menu allows it and confirm PhotoCull updates. Where PhotoCull enables the control, set Off and On in manual exposure with a dark preview and confirm the camera menu and feed follow. Switch to a mode with a constrained menu and verify the choices or locked state update. On the α7C II in SDI 300, select Low and High where offered, verify readback and continued frame delivery, and record JPEG dimensions and size. Confirm the captured-file quality stays at its prior setting and restore the camera’s starting settings. [Wire evidence and model limits](sony-ptp-macos-spec.md#live-view)

## Develop, Dehancer and export (2026-11-05)

Renderer smokes cover recipes, preview scheduling, histogram interaction, loupe geometry and export options. Native export checks exercise JPEG, JPEG XL, TIFF, PNG, AVIF and WebP; resizing, color spaces, metadata policies, skip-existing behavior and cancellation. Source hashes must remain unchanged. Develop and finished-image export require the desktop shell.

For native Windows checks, launch a separate test instance with `PHOTOCULL_DATA_DIR`, `WEBVIEW2_USER_DATA_FOLDER` and `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=PORT`. Use `develop-windows.cjs` or `image-export-windows.cjs` with explicit copied fixture paths. Follow export with `image-export-readback.cjs` for codec readback. Dehancer is separately installed and its round trip is a manual check.

Known limits: installers without a publisher signature (macOS builds are ad-hoc signed, not notarized), unverified local macOS launch, variable lens-profile coverage, slow AVIF encoding, and externally saved TIFFs that may be 8-bit without ICC metadata. See [display colour validation](display-color-validation.md) for pixel and ICC checks. Environment-specific timings are observations, not performance guarantees.

## Focus, bursts and Compare (2026-11-06)

`test/culling.test.cjs` uses synthetic metadata JSON for Sony, Nikon, Canon, Fujifilm, Olympus and Panasonic. It checks coordinate domains, orientations, known crops, missing geometry, sub-second burst grouping, camera identity, survey candidates, cache identity and whole-burst undo/redo. Rust sharpness tests rank synthetic sharp edges above blurred edges, check focus-region weighting and cancel interrupted analysis.

Run `node scripts/culling-bonus-ui-smoke.cjs REPORT_FOLDER` for generated photos with mocked camera/native APIs. It checks AF placement through zoom and pan, collapsed/expanded stacks, two/four-pane Compare, linked/unlinked zoom, keyboard-focused decisions, confirmation/cancel, split dragging and the existing before/after toggle. Keep-sharpest persistence and undo use the real backend in the Node tests. The existing viewer, Develop and redesign smokes cover regression behavior.

On Windows, run `node scripts/culling-bonus-windows.cjs EXECUTABLE REPORT_FOLDER [SOURCE_FOLDER]`. The check copies ARWs and available companion JPEGs into a temporary folder, reads Sony tags from the copies, launches a copied executable with dedicated app data/WebView2 profile, and verifies AF placement against the recorded JPEG dimensions at Fit and 100%. It also checks native Lightcraft scoring/cache reuse, real Compare/Develop split rendering and unchanged source/copy checksums. The installed app is left running. Screenshots and the test report stay in the supplied ignored artifact folder; camera files and metadata dumps are not committed.

Only Sony hardware metadata has been verified against local camera files. Other supported manufacturers use synthetic geometry fixtures. Focus boxes on external edits assume the original geometry; externally changed crops/warps cannot be recovered from the source AF tags. Sharpness is a preview-detail estimate affected by sharpening and noise, and burst grouping needs valid camera/capture-time metadata. macOS native launch remains unverified.

Prepare anonymous sample names without changing originals:

```sh
node scripts/prepare-samples.cjs SOURCE_FOLDER NEW_FIXTURE_FOLDER [TIFF_FILE]
```

The output contains `sample-01` through `sample-03` RAW/JPEG pairs and, when
supplied, `sample-edit.tif`. Pass that copied folder to the UI and native
inspection scripts. Existing output files are never overwritten.
