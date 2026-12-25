# Performance audit

The first audit measured preview extraction, repeated natural sorting and whole-session saves. Later sections cover navigation, focus tools and full-size RAW rendering.

![Before and after backend timings](performance-results.svg)

| Workload | Before | After | Method |
| --- | ---: | ---: | --- |
| Cold RAW preview | 513.81 ms | 296.03 ms | Median of 9 requests: three Sony ARWs × three fresh app caches |
| 100 decisions in a 3,000-image session | 271.66 ms | 8.28 ms | One synthetic burst, awaited until durable |
| Session writes for that burst | 100 | 1 | Every caller still awaits a snapshot containing its decision |
| Group/sort 5,000 filenames | 27.11 ms | 13.03 ms | Median of three runs |
| Scan 3,000 generated entries | 158.66 ms | 145.41 ms | One run; mostly filesystem work |

These are observations on a WSL/Linux test host, not Mac timings or a Photo Mechanic comparison. The OS cache was warm, so “cold” means a new PhotoCull cache, not a cold SD card. Three files and a few runs do not establish a general speed guarantee. A repeated after run measured 316.91 ms median RAW preview, 6.51 ms for the save burst, and 12.44 ms filename grouping. Browser decode, GPU presentation and end-to-end keyboard latency are excluded.

## Implemented

- Read supported embedded JPEG/TIFF ranges directly after ExifTool locates their offsets. Bounds, size and image headers are validated; unusable ranges fall back to ExifTool extraction. Existing cached inventories remain usable.
- Coalesce decisions queued before a session write starts, avoiding repeated JSON serialization and file writes during bursts. Responses still wait for durable atomic writes; late edits queue another snapshot.
- Reuse one natural-order collator and index session items by ID.

The GUI design pass additionally reuses filmstrip/rating nodes and supplies pane/grid controls; those improvements are validated behaviorally, not included in the backend timings above.

## Reproduce

```sh
npm run perf:audit -- local /path/to/photo-fixtures
```

This creates generated entries and state in a temporary directory and only reads the supplied RAW/JPEG folder. Reports are written under `artifacts/performance/`. The historical before/after JSON files are local, ignored artifacts.

## Navigating and searching a shoot

The renderer reuses the visible photo order for navigation and adjacent previews. It runs command availability checks only for matching keys. Metadata and focus analysis process one photo at a time, and one request can cover many photos. They refresh the view on the first result, at most every 200 ms during a run, and at completion.

| Action in a 5,000-photo folder | Before | After |
| --- | ---: | ---: |
| Next in Review | 10.7 ms | 8.6 ms |
| Next in Grid | 6.2 ms | 2.7 ms |
| Next in a filename search | 23.6 ms | 6.0 ms |
| Pick or reject and advance | 13.7 ms | 10.7 ms |

These are medians of three alternating runs in headless Chromium on Linux. Each mode used 10 warmups followed by 70 samples for navigation or 40 for flags. Times include synchronous key handling and layout. They exclude paint, image decoding and waiting for decision saves. Indexing was held during this measurement.

A separate search for `NOT tag:absent` measured folder opening through the point where all 128 generated JPEGs appeared in the results. Median time across three runs fell from 7.50 s to 2.83 s with a new app cache, and from 5.03 s to 0.52 s on reopening. Disk speed, camera metadata and other work on the machine affect these times.

Focus analysis reuses the cached JPEG on desktop and scores the preview buffer directly on the server. In a separate check on nine cached previews, the desktop analysis request replaced nine JPEGs before the change and zero afterwards. If a memory hit outlives the disk copy, the desktop path restores it.

Run the same script against each checkout with Node.js 24 and Chromium. It creates temporary photos and state, then removes them on exit.

```sh
node scripts/navigation-benchmark.cjs
node scripts/navigation-benchmark.cjs --index
```

## Focus Mask and Live View

Review sends a photo to a worker once and reuses its detail map while the threshold, color or opacity changes. Switching photos replaces the map. Moving a guide leaves the pixel analysis alone. If the webview cannot run a worker, the renderer still calculates the mask locally.

| Work on one synthetic JPEG | Before | After |
| --- | ---: | ---: |
| Change the Focus Mask threshold | 109.6 ms | 51.1 ms |
| Longest frame interval during a change | 104.2 ms | 17.6 ms |
| Compute a 1,600 × 1,067 mask from pixels | 86.7 ms | 57.2 ms |
| Compute peaking for a 960 × 640 frame | 14.6 ms | 8.1 ms |

Run `node scripts/focus-benchmark.cjs` on both checkouts. It generates an image in a temporary directory, then measures the pixel functions in Node.js and the threshold control in headless Chromium. The table shows the median of three paired runs on Linux. Each run used six warmups for the pixel functions and seven for the slider, then 21 samples each.

The slider timing starts at the input event and ends on the first animation frame after the updated mask is drawn. All 63 changes previously had an interval over 50 ms, compared with zero after the change. The pixel timings exclude decoding and display. Both versions marked 17,006 mask pixels and 3,022 peaking pixels on this image. These timings depend on scene detail, CPU load and worker availability.

## Full-size RAW zoom

The worker uses LibRaw's PPG interpolation for full-size Bayer images. It rotates the pixels and tags them as sRGB before the first JPEG encode. The viewer can then reuse that JPEG directly. Half-size development retains the fast interpolation setting. An upright camera JPEG also shares its extracted copy with the zoom cache and keeps its original colors.

| Per 6000 × 4000 RAW | Before | After |
| --- | ---: | ---: |
| First full-size request | 2.85 s | 2.08 s |
| Preview cache on disk | 18.1 MB | 10.0 MB |
| Read after restarting the service | 3.9 ms | 5.4 ms |

These are medians of nine paired Linux runs. Three synthetic 16-bit Bayer DNGs with different noise levels each ran three times in alternating order. Each run used a fresh cache, read dimensions first, then requested full size with **Missing or small previews** so both versions developed the sensor data. The times exclude display decoding and painting. Each new service reopened the cached result without another sensor decode. The single JPEG was larger than the previous re-encoded display copy, which increased the median read time by about 1.4 ms.

Fine lettering and wires showed less false color in the test crops. Some woven patterns showed more color error. Camera white balance and sRGB output do not reproduce the camera's picture style. These measurements cover synthetic images on one machine.

## Remaining costs

The first RAW preview still needs metadata discovery, disk reads and JPEG decoding. Render fallback remains much slower and more memory-intensive than embedded previews, so it retains its single-worker gate and persistent render cache. Warm preview reads were already fast; increasing cache complexity for marginal gains was not justified by these measurements. Real large shoots on slower cards, Mac hardware and end-to-end presentation latency need separate profiling.
