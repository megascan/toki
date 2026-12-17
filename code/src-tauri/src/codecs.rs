//! Can the in-app player decode provider streams (H.264 + AAC in MPEG-TS)?
//!
//! Linux WebKitGTK plays media through GStreamer, and most distros ship it
//! without H.264/AAC. WebKit only scans the GStreamer registry at launch, so
//! the WebView can't tell when the user installs the codecs; this asks
//! `gst-inspect-1.0` directly and Toki restarts once everything is there.
//!
//! Install commands are only offered where the package that ships each
//! plugin was checked against the distro's own file lists (Arch, Debian and
//! derivatives). Fedora and openSUSE gate H.264/AAC behind extra repos whose
//! setup varies by release, so those get the distro's codec guide instead of
//! a guessed command. Either way, success is judged by the elements actually
//! appearing, never by package names.
// Only codec_probe's Linux branch uses the probe machinery.
#![cfg_attr(not(target_os = "linux"), allow(dead_code))]

use serde::Serialize;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodecComponent {
    pub id: &'static str,
    pub label: &'static str,
    /// GStreamer elements, any of which satisfies this component.
    pub elements: &'static [&'static str],
    pub found: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodecProbe {
    /// False off Linux: the platform WebView decodes H.264/AAC itself.
    pub applies: bool,
    pub ready: bool,
    pub components: Vec<CodecComponent>,
    /// os-release PRETTY_NAME, so the UI can say which distro a command is for.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub distro_name: Option<String>,
    /// Installs only the packages for missing components. None = no verified mapping.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub install_command: Option<String>,
    /// Distro codec docs, for distros where a one-line command isn't reliable.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub guide_url: Option<String>,
}

struct Required {
    id: &'static str,
    label: &'static str,
    elements: &'static [&'static str],
    /// Package shipping the element on Arch (`extra`) and on Debian/Ubuntu.
    arch: &'static str,
    debian: &'static str,
}

/// Plugin → package verified against archlinux.org and packages.debian.org
/// file lists: libgstlibav.so (avdec_*), libgstisomp4.so (qtdemux),
/// libgstaudioparsers.so (aacparse), libgstvideoparsersbad.so (h264parse —
/// on Arch it's in gst-plugins-bad-libs, not gst-plugins-bad).
const REQUIRED: &[Required] = &[
    Required {
        id: "h264dec",
        label: "H.264 video decoder",
        elements: &[
            "avdec_h264",
            "openh264dec",
            "vah264dec",
            "vaapih264dec",
            "nvh264dec",
            "v4l2h264dec",
        ],
        arch: "gst-libav",
        debian: "gstreamer1.0-libav",
    },
    Required {
        id: "aacdec",
        label: "AAC audio decoder",
        elements: &["avdec_aac", "fdkaacdec", "faad"],
        arch: "gst-libav",
        debian: "gstreamer1.0-libav",
    },
    Required {
        id: "h264parse",
        label: "H.264 parser",
        elements: &["h264parse"],
        arch: "gst-plugins-bad-libs",
        debian: "gstreamer1.0-plugins-bad",
    },
    Required {
        id: "aacparse",
        label: "AAC parser",
        elements: &["aacparse"],
        arch: "gst-plugins-good",
        debian: "gstreamer1.0-plugins-good",
    },
    Required {
        id: "qtdemux",
        label: "MP4 demuxer",
        elements: &["qtdemux"],
        arch: "gst-plugins-good",
        debian: "gstreamer1.0-plugins-good",
    },
];

/// Element names from `gst-inspect-1.0` with no args (`plugin:  element: description`).
#[cfg(target_os = "linux")]
fn installed_elements() -> Option<std::collections::HashSet<String>> {
    let out = std::process::Command::new("gst-inspect-1.0")
        // Toki may point these at its fallback plugin + a private registry
        // (see lib.rs); probe what the system itself provides.
        .env_remove("GST_PLUGIN_PATH")
        .env_remove("GST_PLUGIN_SYSTEM_PATH")
        .env_remove("GST_REGISTRY")
        .env_remove("GST_REGISTRY_1_0")
        .env("GST_REGISTRY_FORK", "yes")
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    Some(
        text.lines()
            .filter_map(|l| {
                let mut parts = l.splitn(3, ':');
                let _plugin = parts.next()?;
                let element = parts.next()?.trim();
                parts.next()?;
                (!element.is_empty() && !element.contains(' ')).then(|| element.to_string())
            })
            .collect(),
    )
}

#[derive(Debug, Default, PartialEq)]
struct OsRelease {
    /// `ID` followed by `ID_LIKE`, lowercased.
    ids: Vec<String>,
    pretty_name: Option<String>,
}

fn parse_os_release(text: &str) -> OsRelease {
    let mut os = OsRelease::default();
    for line in text.lines() {
        let Some((k, v)) = line.split_once('=') else {
            continue;
        };
        let v = v.trim().trim_matches('"');
        match k {
            "ID" | "ID_LIKE" => os
                .ids
                .extend(v.split_whitespace().map(|s| s.to_ascii_lowercase())),
            "PRETTY_NAME" if !v.is_empty() => os.pretty_name = Some(v.to_string()),
            _ => {}
        }
    }
    os
}

#[derive(Debug, PartialEq)]
enum Family {
    Arch,
    Debian,
    Fedora,
    Suse,
    Unknown,
}

fn family(os: &OsRelease) -> Family {
    let has = |id: &str| os.ids.iter().any(|i| i == id);
    if has("arch") {
        Family::Arch
    } else if has("debian") || has("ubuntu") {
        Family::Debian
    } else if has("fedora") {
        Family::Fedora
    } else if has("suse") || has("opensuse") {
        Family::Suse
    } else {
        Family::Unknown
    }
}

/// Command installing just the packages behind the missing components.
fn install_command(family: &Family, missing: &[&Required]) -> Option<String> {
    let (prefix, pick): (&str, fn(&Required) -> &'static str) = match family {
        Family::Arch => ("sudo pacman -S --needed", |r| r.arch),
        Family::Debian => ("sudo apt install", |r| r.debian),
        _ => return None,
    };
    let mut pkgs: Vec<&str> = Vec::new();
    for r in missing {
        let p = pick(r);
        if !pkgs.contains(&p) {
            pkgs.push(p);
        }
    }
    (!pkgs.is_empty()).then(|| format!("{prefix} {}", pkgs.join(" ")))
}

fn guide_url(family: &Family) -> Option<String> {
    match family {
        Family::Fedora => Some("https://rpmfusion.org/Howto/Multimedia".into()),
        Family::Suse => Some("https://doc.opensuse.org/documentation/tumbleweed/codecs/".into()),
        _ => None,
    }
}

fn build_probe(elements: &std::collections::HashSet<String>, os: &OsRelease) -> CodecProbe {
    let found: Vec<bool> = REQUIRED
        .iter()
        .map(|r| r.elements.iter().any(|e| elements.contains(*e)))
        .collect();
    let missing: Vec<&Required> = REQUIRED
        .iter()
        .zip(&found)
        .filter(|(_, f)| !**f)
        .map(|(r, _)| r)
        .collect();
    let fam = family(os);
    CodecProbe {
        applies: true,
        ready: missing.is_empty(),
        components: REQUIRED
            .iter()
            .zip(&found)
            .map(|(r, f)| CodecComponent {
                id: r.id,
                label: r.label,
                elements: r.elements,
                found: *f,
            })
            .collect(),
        distro_name: os.pretty_name.clone(),
        install_command: install_command(&fam, &missing),
        guide_url: if missing.is_empty() {
            None
        } else {
            guide_url(&fam)
        },
    }
}

#[tauri::command(async)]
pub fn codec_probe() -> CodecProbe {
    #[cfg(target_os = "linux")]
    {
        let os = parse_os_release(
            &std::fs::read_to_string("/etc/os-release")
                .or_else(|_| std::fs::read_to_string("/usr/lib/os-release"))
                .unwrap_or_default(),
        );
        // No gst-inspect (e.g. Debian without gstreamer1.0-tools): report
        // everything missing rather than guessing.
        build_probe(&installed_elements().unwrap_or_default(), &os)
    }
    #[cfg(not(target_os = "linux"))]
    {
        CodecProbe {
            applies: false,
            ready: true,
            components: Vec::new(),
            distro_name: None,
            install_command: None,
            guide_url: None,
        }
    }
}

/// WebKit only picks up newly installed GStreamer plugins in a fresh process.
#[tauri::command]
pub fn app_restart(app: tauri::AppHandle) {
    app.restart();
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    fn els(names: &[&str]) -> HashSet<String> {
        names.iter().map(|s| s.to_string()).collect()
    }

    const OMARCHY: &str = "NAME=\"Omarchy\"\nPRETTY_NAME=\"Omarchy\"\nID=omarchy\nID_LIKE=arch\n";

    #[test]
    fn os_release_parsing() {
        let mint = parse_os_release(
            "PRETTY_NAME=\"Linux Mint 22\"\nID=linuxmint\nID_LIKE=\"ubuntu debian\"\n",
        );
        assert_eq!(mint.ids, ["linuxmint", "ubuntu", "debian"]);
        assert_eq!(mint.pretty_name.as_deref(), Some("Linux Mint 22"));
        assert_eq!(family(&mint), Family::Debian);
        assert_eq!(family(&parse_os_release(OMARCHY)), Family::Arch);
        assert_eq!(family(&parse_os_release("ID=gentoo\n")), Family::Unknown);
    }

    #[test]
    fn command_covers_only_missing_packages() {
        // This machine's state: NVDEC + h264parse from gst-plugins-bad-libs present.
        let p = build_probe(
            &els(&["nvh264dec", "h264parse"]),
            &parse_os_release(OMARCHY),
        );
        assert!(!p.ready);
        assert_eq!(
            p.install_command.as_deref(),
            Some("sudo pacman -S --needed gst-libav gst-plugins-good")
        );
        assert!(p.guide_url.is_none());

        let deb = build_probe(&els(&[]), &parse_os_release("ID=debian\n"));
        assert_eq!(
            deb.install_command.as_deref(),
            Some("sudo apt install gstreamer1.0-libav gstreamer1.0-plugins-bad gstreamer1.0-plugins-good")
        );
    }

    #[test]
    fn unverified_distros_get_a_guide_not_a_command() {
        let fedora = build_probe(&els(&[]), &parse_os_release("ID=fedora\n"));
        assert!(fedora.install_command.is_none());
        assert!(fedora.guide_url.unwrap().contains("rpmfusion"));
        let suse = build_probe(
            &els(&[]),
            &parse_os_release("ID=opensuse-tumbleweed\nID_LIKE=\"opensuse suse\"\n"),
        );
        assert!(suse.install_command.is_none());
        assert!(suse.guide_url.is_some());
        let gentoo = build_probe(&els(&[]), &parse_os_release("ID=gentoo\n"));
        assert!(gentoo.install_command.is_none() && gentoo.guide_url.is_none());
    }

    #[test]
    fn ready_when_every_component_found() {
        let all = els(&[
            "avdec_h264",
            "avdec_aac",
            "h264parse",
            "aacparse",
            "qtdemux",
        ]);
        let p = build_probe(&all, &parse_os_release(OMARCHY));
        assert!(p.ready);
        assert!(p.install_command.is_none());
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn probe_lists_every_component() {
        let p = codec_probe();
        assert!(p.applies);
        assert_eq!(p.components.len(), REQUIRED.len());
        assert_eq!(p.ready, p.components.iter().all(|c| c.found));
    }
}
