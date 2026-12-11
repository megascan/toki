# Tech debt

- In-app subtitles: ASS is flattened to WebVTT and typesetting (signs, OP/ED karaoke) is dropped (`stream_proxy.rs` `ass_to_vtt`). Real fix: render ASS in the WebView with JASSUB (libass wasm). External mpv renders it fully.
- Synthesized split-audio master uses a fixed `BANDWIDTH=5000000` and no `CODECS`; hls.js probes segments. Revisit if ABR or iOS native HLS misbehaves.
