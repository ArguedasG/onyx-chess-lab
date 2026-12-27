//! What Onyx has to adjust when it runs from its Linux AppImage.
//!
//! The AppImage carries the libraries of the system it was built on, and its launcher points the
//! environment to them. Two things go wrong on newer systems:
//!
//! - The programs Onyx starts (engines, and the Python that runs Maia) inherit that environment.
//!   `PYTHONHOME` alone keeps any Python from starting, so Maia could not be installed (#11).
//! - The packaged WebKit aborts when it draws a glyph of a COLRv1 color font: it was built against
//!   a FreeType whose structures changed later, and FreeType comes from the host (#11).
//!
//! The `.deb` uses the libraries of the system and needs none of this.

#[cfg(any(target_os = "linux", test))]
use std::io::{Read, Seek, SeekFrom};
#[cfg(target_os = "linux")]
use std::path::{Path, PathBuf};

/// The folder where the AppImage is mounted, when this process runs from it.
#[cfg(target_os = "linux")]
fn mounted_dir() -> Option<PathBuf> {
    let appdir = PathBuf::from(std::env::var_os("APPDIR")?);
    let executable = std::env::current_exe().ok()?;
    // Another AppImage can leave its own `APPDIR` behind, for example when its terminal starts Onyx.
    let real = std::fs::canonicalize(&appdir).ok()?;
    (executable.starts_with(&appdir) || executable.starts_with(&real)).then_some(appdir)
}

/// Prepares the environment of the window. Call it first in `main`, before any thread starts.
#[cfg(target_os = "linux")]
pub fn prepare_process() {
    if mounted_dir().is_none() {
        return;
    }
    // AppImages have always used X11 (through XWayland on Wayland sessions). The bundler no longer
    // sets it, so it is set here unless the person chose another one.
    if std::env::var_os("GDK_BACKEND").is_none() && std::env::var_os("DISPLAY").is_some() {
        std::env::set_var("GDK_BACKEND", "x11");
    }
    if std::env::var_os("FONTCONFIG_FILE").is_none() {
        match write_font_config() {
            Ok(Some(path)) => std::env::set_var("FONTCONFIG_FILE", path),
            Ok(None) => {}
            Err(error) => eprintln!("Could not hide the COLRv1 fonts from the window: {error}"),
        }
    }
}

#[cfg(not(target_os = "linux"))]
pub fn prepare_process() {}

/// A command that runs with the environment of the system instead of the one of the AppImage. The
/// variables the program needs are set on it afterwards.
pub fn system_command(program: impl AsRef<std::ffi::OsStr>) -> std::process::Command {
    #[allow(unused_mut)]
    let mut command = std::process::Command::new(program);
    #[cfg(target_os = "linux")]
    if let Some(appdir) = mounted_dir() {
        let vars = std::env::vars_os()
            .filter_map(|(name, value)| Some((name.into_string().ok()?, value.into_string().ok()?)))
            .collect::<Vec<_>>();
        for (name, value) in system_env_changes(&vars, &appdir.to_string_lossy()) {
            match value {
                Some(value) => command.env(name, value),
                None => command.env_remove(name),
            };
        }
    }
    command
}

/// The variables that mention the AppImage, without its folders: `None` when nothing else is left.
#[cfg(any(target_os = "linux", test))]
fn system_env_changes(vars: &[(String, String)], appdir: &str) -> Vec<(String, Option<String>)> {
    let appdir = appdir.trim_end_matches('/');
    if appdir.is_empty() {
        return Vec::new();
    }
    let inside = |entry: &str| {
        entry
            .strip_prefix(appdir)
            .is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
    };
    vars.iter()
        .filter_map(|(name, value)| {
            // The launcher sets it for the read-only image; Maia would start slowly every time.
            if name == "PYTHONDONTWRITEBYTECODE" {
                return Some((name.clone(), None));
            }
            if !value.split(':').any(inside) {
                return None;
            }
            // The launcher joins its folders to an empty value too: that empty entry would mean
            // the current folder.
            let kept = value
                .split(':')
                .filter(|entry| !entry.is_empty() && !inside(entry))
                .collect::<Vec<_>>();
            Some((name.clone(), (!kept.is_empty()).then(|| kept.join(":"))))
        })
        .collect()
}

/// Writes a Fontconfig file with every font of the system except the COLRv1 ones. `None` when the
/// system has no such font, so there is nothing to change.
#[cfg(target_os = "linux")]
fn write_font_config() -> std::io::Result<Option<PathBuf>> {
    const SYSTEM_CONFIG: &str = "/etc/fonts/fonts.conf";
    if !Path::new(SYSTEM_CONFIG).is_file() {
        return Ok(None);
    }
    let rejected = match color_fonts() {
        Some(fonts) => {
            let fonts = fonts
                .into_iter()
                .filter(|path| {
                    std::fs::File::open(path)
                        .and_then(|mut file| has_colrv1(&mut file))
                        .unwrap_or(false)
                })
                .collect::<Vec<_>>();
            if fonts.is_empty() {
                return Ok(None);
            }
            RejectedFonts::Files(fonts)
        }
        None => RejectedFonts::AllColor,
    };

    let cache = std::env::var_os("XDG_CACHE_HOME")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .or_else(|| std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".cache")))
        .ok_or_else(|| std::io::Error::other("there is no cache folder"))?
        .join("io.github.arguedasg.onyxchesslab");
    std::fs::create_dir_all(&cache)?;
    let path = cache.join("appimage-fonts.conf");
    let contents = font_config(SYSTEM_CONFIG, &rejected);
    if std::fs::read_to_string(&path).ok().as_deref() != Some(contents.as_str()) {
        let temporary = cache.join(format!("appimage-fonts.{}.tmp", std::process::id()));
        std::fs::write(&temporary, contents)?;
        std::fs::rename(&temporary, &path)?;
    }
    Ok(Some(path))
}

/// The color fonts Fontconfig knows; `None` when the system cannot list them.
#[cfg(target_os = "linux")]
fn color_fonts() -> Option<Vec<String>> {
    let output = system_command("fc-list")
        .args(["--format", "%{file}\n", ":color=true"])
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .output()
        .ok()
        .filter(|output| output.status.success())?;
    let mut fonts = String::from_utf8_lossy(&output.stdout)
        .lines()
        .filter(|line| !line.is_empty())
        .map(str::to_string)
        .collect::<Vec<_>>();
    fonts.sort();
    fonts.dedup();
    Some(fonts)
}

#[cfg(any(target_os = "linux", test))]
enum RejectedFonts {
    Files(Vec<String>),
    /// Used when the fonts cannot be listed: emoji lose their color, but nothing crashes.
    AllColor,
}

#[cfg(any(target_os = "linux", test))]
fn font_config(system_config: &str, rejected: &RejectedFonts) -> String {
    let rules = match rejected {
        RejectedFonts::Files(files) => files
            .iter()
            .map(|file| format!("      <glob>{}</glob>\n", escape_xml(file)))
            .collect::<String>(),
        RejectedFonts::AllColor => {
            "      <pattern><patelt name=\"color\"><bool>true</bool></patelt></pattern>\n".into()
        }
    };
    format!(
        "<?xml version=\"1.0\"?>\n\
         <!DOCTYPE fontconfig SYSTEM \"urn:fontconfig:fonts.dtd\">\n\
         <!-- Written by the Onyx Chess Lab AppImage: its WebKit cannot draw COLRv1 fonts. -->\n\
         <fontconfig>\n  \
         <include>{}</include>\n  \
         <selectfont>\n    \
         <rejectfont>\n\
         {rules}    \
         </rejectfont>\n  \
         </selectfont>\n\
         </fontconfig>\n",
        escape_xml(system_config)
    )
}

#[cfg(any(target_os = "linux", test))]
fn escape_xml(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

/// Whether a font file (or any font of a collection) has a `COLR` table of version 1 or later.
#[cfg(any(target_os = "linux", test))]
fn has_colrv1(font: &mut (impl Read + Seek)) -> std::io::Result<bool> {
    fn bytes<const N: usize>(font: &mut (impl Read + Seek), at: u64) -> std::io::Result<[u8; N]> {
        let mut buffer = [0; N];
        font.seek(SeekFrom::Start(at))?;
        font.read_exact(&mut buffer)?;
        Ok(buffer)
    }

    let mut offsets = vec![0_u64];
    if &bytes::<4>(font, 0)? == b"ttcf" {
        let count = u32::from_be_bytes(bytes(font, 8)?).min(256);
        offsets = (0..u64::from(count))
            .map(|index| Ok(u64::from(u32::from_be_bytes(bytes(font, 12 + index * 4)?))))
            .collect::<std::io::Result<_>>()?;
    }
    for offset in offsets {
        let tables = u64::from(u16::from_be_bytes(bytes(font, offset + 4)?));
        for index in 0..tables {
            let record: [u8; 16] = bytes(font, offset + 12 + index * 16)?;
            if &record[..4] == b"COLR" {
                let table = u32::from_be_bytes([record[8], record[9], record[10], record[11]]);
                if u16::from_be_bytes(bytes(font, u64::from(table))?) >= 1 {
                    return Ok(true);
                }
            }
        }
    }
    Ok(false)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    const APPDIR: &str = "/tmp/.mount_Onyx.CiLNaJE";

    fn changes(vars: &[(&str, &str)]) -> Vec<(String, Option<String>)> {
        let vars = vars
            .iter()
            .map(|(name, value)| (name.to_string(), value.to_string()))
            .collect::<Vec<_>>();
        system_env_changes(&vars, APPDIR)
    }

    #[test]
    fn programs_do_not_inherit_the_python_of_the_appimage() {
        assert_eq!(
            changes(&[
                ("PYTHONHOME", "/tmp/.mount_Onyx.CiLNaJE/usr/"),
                (
                    "PYTHONPATH",
                    "/tmp/.mount_Onyx.CiLNaJE/usr/share/pyshared/:"
                ),
                ("PYTHONDONTWRITEBYTECODE", "1"),
                ("APPDIR", APPDIR),
            ]),
            vec![
                ("PYTHONHOME".to_string(), None),
                ("PYTHONPATH".to_string(), None),
                ("PYTHONDONTWRITEBYTECODE".to_string(), None),
                ("APPDIR".to_string(), None),
            ]
        );
    }

    #[test]
    fn the_folders_of_the_person_are_kept_in_order() {
        assert_eq!(
            changes(&[
                (
                    "PATH",
                    "/tmp/.mount_Onyx.CiLNaJE/usr/bin/:/home/me/.local/bin:/usr/bin"
                ),
                (
                    "LD_LIBRARY_PATH",
                    "/tmp/.mount_Onyx.CiLNaJE/usr/lib/:/opt/cuda/lib64"
                ),
            ]),
            vec![
                (
                    "PATH".to_string(),
                    Some("/home/me/.local/bin:/usr/bin".to_string())
                ),
                (
                    "LD_LIBRARY_PATH".to_string(),
                    Some("/opt/cuda/lib64".to_string())
                ),
            ]
        );
    }

    #[test]
    fn unrelated_variables_do_not_change() {
        assert!(changes(&[
            ("HOME", "/home/me"),
            ("HTTPS_PROXY", "http://proxy:3128"),
            ("EMPTY", ""),
            // Another folder that only starts the same way.
            ("OTHER", "/tmp/.mount_Onyx.CiLNaJE2/usr"),
        ])
        .is_empty());
    }

    /// Run it on Linux with the variables of an AppImage whose folder holds this test:
    /// `APPDIR=$PWD/target PYTHONHOME=$PWD/target/usr cargo test real_program -- --ignored`
    #[cfg(target_os = "linux")]
    #[test]
    #[ignore = "needs the environment of an AppImage"]
    fn a_real_program_does_not_see_the_appimage() {
        let appdir = std::env::var("APPDIR").expect("APPDIR is not set");
        assert!(std::env::var("PYTHONHOME").is_ok_and(|home| home.starts_with(&appdir)));
        let output = system_command("env").output().unwrap();
        let output = String::from_utf8_lossy(&output.stdout);
        assert!(output.lines().any(|line| line.starts_with("PATH=")));
        assert!(!output.contains(&appdir), "{output}");
    }

    /// A font with only a table directory and a `COLR` table of the given version.
    fn font(colr_version: Option<u16>, start: u32) -> Vec<u8> {
        let mut data = vec![0, 1, 0, 0];
        data.extend(2_u16.to_be_bytes());
        data.extend([0; 6]);
        let table = start + 12 + 32;
        for tag in [colr_version.map_or(b"CBDT", |_| b"COLR"), b"cmap"] {
            data.extend(tag);
            data.extend([0; 4]);
            data.extend(table.to_be_bytes());
            data.extend(2_u32.to_be_bytes());
        }
        data.extend(colr_version.unwrap_or(3).to_be_bytes());
        data
    }

    #[test]
    fn only_colrv1_fonts_are_detected() {
        assert!(has_colrv1(&mut Cursor::new(font(Some(1), 0))).unwrap());
        assert!(!has_colrv1(&mut Cursor::new(font(Some(0), 0))).unwrap());
        assert!(!has_colrv1(&mut Cursor::new(font(None, 0))).unwrap());
        assert!(has_colrv1(&mut Cursor::new(b"not a font".to_vec())).is_err());
    }

    #[test]
    fn collections_are_searched_whole() {
        let mut data = b"ttcf\x00\x01\x00\x00".to_vec();
        data.extend(2_u32.to_be_bytes());
        let first = font(None, 20);
        data.extend(20_u32.to_be_bytes());
        data.extend((20 + first.len() as u32).to_be_bytes());
        let second = font(Some(1), 20 + first.len() as u32);
        data.extend(first);
        data.extend(second);
        assert!(has_colrv1(&mut Cursor::new(data)).unwrap());
    }

    #[test]
    fn the_font_file_keeps_the_fonts_of_the_system() {
        let config = font_config(
            "/etc/fonts/fonts.conf",
            &RejectedFonts::Files(vec!["/usr/share/fonts/A & B/Noto-COLRv1.ttf".to_string()]),
        );
        assert!(config.contains("<include>/etc/fonts/fonts.conf</include>"));
        assert!(config.contains("<glob>/usr/share/fonts/A &amp; B/Noto-COLRv1.ttf</glob>"));
        assert!(!config.contains("patelt"));
        assert!(
            font_config("/etc/fonts/fonts.conf", &RejectedFonts::AllColor)
                .contains("<patelt name=\"color\"><bool>true</bool></patelt>")
        );
    }
}
