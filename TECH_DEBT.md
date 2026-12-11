# Tech debt

- In-app subtitles: ASS is flattened to WebVTT and typesetting (signs, OP/ED karaoke) is dropped (`stream_proxy.rs` `ass_to_vtt`). Real fix: render ASS in the WebView with JASSUB (libass wasm). External mpv renders it fully.
