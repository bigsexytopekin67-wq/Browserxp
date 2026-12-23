# Photon Browser ⚡

Tabbed browser built on **Electron 44.4.1** (the newest stable as of Sept 2026 — Chromium 152, Node 24).

- ✅ **Add-ons / extensions**: loads unpacked Chrome extensions per-session (`session.extensions.loadExtension`), with an `about:extensions` manager (load-unpacked / Popup / Options / Delete). Extensions in `./extensions/` are baked into the installer and seeded on first run.
- ✅ **All codecs + H.265/HEVC flags**: GPU + platform-decoder flags applied before `app.ready`. Ships a custom Electron 44.4.1 build with HEVC **software** decode (static ffmpeg) so playback still works with the GPU disabled.

## Run

```powershell
npm install
npm start
```

Open in the browser:
- `about:extensions` — list / load-unpacked / Popup / Options / Delete (deleting removes its files, so it stays gone after restart)
- `chrome://gpu` — verify **Decode hevc main / main 10** present (HW decode available)
- `chrome://media-internals` — confirm HW vs FFmpeg decoder while playing

## Codecs — what works where

| Codec | This build | Notes |
|---|---|---|
| H.264, AAC, MP3, VP8/VP9, AV1, Opus, Vorbis, FLAC | ✅ | ffmpeg "Chrome" branding (FLAC is open — serve as `audio/flac`) |
| HEVC/H.265 **hardware** decode | ✅ | Win/macOS with capable GPU; Linux via VA-API; flags already set in `main.js` |
| HEVC/H.265 **software** decode | ✅ | custom Electron build (`enable_hevc_parser_and_hw_decoder` + patched ffmpeg); works with GPU off |

`main.js` applies (before ready):

```
--enable-features=PlatformHEVCDecoderSupport,PlatformHEVCEncoderSupport,MediaRecorderHEVCSupport,HEVCWithHardwareVideoDecoders,VaapiVideoDecoder,VaapiIgnoreDriverChecks,VulkanFromANGLE,DefaultANGLEVulkan,Vulkan
--ignore-gpu-blocklist --enable-gpu-rasterization --enable-zero-copy
--enable-accelerated-video-decode --enable-accelerated-video-encode
```

On Chromium ≥130 HEVC encode paths are on by default; appending is harmless.

### HEVC software decode

Stock Electron 44 has **no** HEVC software decoder (only hardware). This repo ships `node_modules/electron/dist/electron.exe` rebuilt from source with:

```
proprietary_codecs=true
ffmpeg_branding="Chrome"
enable_hevc_parser_and_hw_decoder=true
enable_platform_hevc=true
enable_platform_dolby_vision=true
enable_platform_dts_audio=true
is_component_ffmpeg=false
```

plus Chromium/ffmpeg source patches (HEVC in `mime_util` / `supported_types`, `ffmpeg_video_decoder` allow HEVC, codec lists, `ffmpeg_generated.gni`). ffmpeg is **statically linked** into `electron.exe` — there is no separate `ffmpeg.dll` import (stock component ffmpeg is backed up as `electron.exe.stock-backup`).

```powershell
npm run check-codecs
```

Prints `canPlayType` for H.264 / HEVC / VP9 / AV1 / AAC / Opus / MP3 / FLAC and exits `0` if HEVC is capable (alias: `npm run verify-hevc`).

Verified: `canPlayType('video/mp4; codecs="hvc1…"')` → `probably`, and local HEVC MP4 plays with `SW=1` (GPU off).

The old BranchBit `npm run patch-hevc` `ffmpeg.dll` swapper was **removed** — not ABI-safe for 44.4.1 and unnecessary with this build.

## Extensions

- Only **unpacked** folders (`manifest.json`) work — `.crx` does not.
- Only persistent sessions work (we use `session.defaultSession`).
- Only a [subset of chrome.* APIs](https://www.electronjs.org/docs/latest/api/extensions) is supported; unsupported usage logs warnings to the terminal.
- Must call `loadExtension` every boot — this app does it automatically.

## Package

```powershell
npm run dist
```

## Troubleshooting

- **HEVC won't play** → try software path (works with this build even if HW decode is missing). Confirm `canPlayType` in DevTools; check `chrome://media-internals` for the decoder. For HW: update GPU drivers and ensure the GPU isn't blocklisted (`chrome://gpu` → Video Acceleration Information should list `Decode hevc main`).
- **Extension fails to load** → check terminal warnings (unsupported APIs), verify `manifest.json` exists, Manifest V3 preferred.
