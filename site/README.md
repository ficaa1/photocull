# Project page

The page published at www.filipbiljic.com/photocull/ by `.github/workflows/pages.yml`. Every URL in it is relative, so it works under the `/photocull/` path.

- `index.html`: the page, with inline styles and a small script for the demo dialog. Without JavaScript, the Watch demo link opens the MP4 directly. No trackers or external resources.
- `img/`: screenshots of the app in AVIF and WebP at two widths, `social.jpg` for link previews, and the demo with its English captions.
- `fonts/`: Schibsted Grotesk, self-hosted, with its SIL Open Font License.
- `icon.svg`: the app icon from `assets/icon.svg`.
- `capture.cjs`, `encode.cjs`: how the screenshots are made. Only the files the page loads are published.

## Demo

`img/photocull.mp4` is the one-minute 720p60 web copy with the original stereo mix. Keep the MP4 header at the front for streaming, and update `img/photocull.en.vtt` if the timing changes. The photographs and music (“Smejem se”) are © Filip Biljić. The tethering sequence uses PhotoCull’s camera simulator.

## Screenshots

The sample photos are the author's own, copied to anonymous names (`sample-01.JPG`, `sample-05.ARW`, …) with location, owner and serial-number metadata removed. Only the rendered screenshots are committed, never the photos.

```sh
CHROMIUM_PATH=/path/to/chrome node site/capture.cjs SAMPLE_FOLDER /tmp/photocull-shots
node site/encode.cjs /tmp/photocull-shots
```

`capture.cjs` copies the samples to a temporary card named "Sample shoot", starts the Node backend in browser mode and drives the real renderer in headless Chromium at 1440 × 900 and 2× density, as the UI smokes do. The phone crop uses the center column of the Review window.

In browser mode the script computes sharpness scores as luminance Laplacian variance on the previews and makes the Develop preview with a tone curve and histogram. Develop's render timings are hidden in the screenshots because they come from that preview. The card backup is verified by the backend.

For the Tether shots, the script simulates a Sony α7C II connected over USB. The backend indexes sample photos under their capture names in a temporary shoot folder. The renderer receives them as captures and reuses one of the samples for the Live View feed.
