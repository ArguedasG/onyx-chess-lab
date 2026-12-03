//! Optional human-move models added to the managed Maia installation (plan "modelos humanos v2",
//! step 3): Maia 3 79M and DSC-79M. Both reuse the managed Python environment (its PyTorch is most
//! of Maia's size), so each costs little more than its weights.
//!
//! - **Maia 3 79M**: only its weights, from the pinned Hugging Face revision, checked against the
//!   pinned SHA-256; the `maia3-79m` launcher is already in the environment.
//! - **DSC-79M** (ChessDS, code GPL-3.0-or-later, weights CC BY 4.0): its Python package, pinned by
//!   commit, is installed into the environment with a fresh verified `uv` (removed afterwards);
//!   `dsc-cache` downloads the weights and checks them against the hashes DSC records, and Onyx
//!   checks them again against its own pin.
//!
//! Each add-on writes its own manifest when it is verified; without it, it is not installed. A
//! reinstall or uninstall of Maia removes the folder, add-ons included.

use std::{
    path::{Path, PathBuf},
    sync::{atomic::AtomicBool, Arc},
};

use log::{info, warn};
use serde::{Deserialize, Serialize};
use specta::Type;
use tauri::AppHandle;

use crate::{
    error::Error,
    fs::{untar_gz_file, unzip_file},
    managed_engine::{
        assert_managed_maia_target, download_checked, ensure_free_space, ensure_not_cancelled,
        get_managed_maia_status, install_torch_compat, make_executable, managed_maia_root,
        quarantine_for_cleanup, remove_file_if_present, run_command, validate_engine_uci,
        venv_executable, verify_file_checksum, ManagedPlatform,
    },
    progress::update_progress,
    AppState,
};

const MAIA_79M_REVISION: &str = "a107d6ceb7b298cb04ae1da4edffe2939858b894";
const MAIA_79M_SHA256: &str = "3fc6181d5db789b45a15305732148757ae74efa3e0028e81ba335b462dac45c2";
const DSC_SOURCE_REVISION: &str = "229ef4291c38c088a9fd3a410e4c0e926a20cea1";
const DSC_79M_WEIGHTS: &str = "dsc-79m-v1.safetensors";
const DSC_79M_SHA256: &str = "883d7ec3b90c210ad9e2aa1b415db117955c8dded3e63ec45e464e8f89dfd233";
/// Added to the environment's own pins (`ManagedPlatform::requirements`), which it already
/// satisfies: only these two packages are new.
const DSC_REQUIREMENTS: &str = "safetensors==0.8.0\nchessds-dsc @ https://github.com/ChessDS/chessds-dsc/archive/229ef4291c38c088a9fd3a410e4c0e926a20cea1.zip\n";
/// Space asked for before an add-on starts: its weights, the package and a fresh `uv`.
const REQUIRED_FREE_SPACE_MB: u32 = 600;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize, Type)]
pub enum ManagedAddon {
    #[serde(rename = "maia3-79m")]
    Maia79m,
    #[serde(rename = "dsc-79m")]
    Dsc79m,
}

impl ManagedAddon {
    const ALL: [ManagedAddon; 2] = [ManagedAddon::Maia79m, ManagedAddon::Dsc79m];

    fn id(self) -> &'static str {
        match self {
            Self::Maia79m => "maia3-79m",
            Self::Dsc79m => "dsc-79m",
        }
    }

    fn manifest(self, root: &Path) -> PathBuf {
        root.join(format!("onyx-addon-{}.json", self.id()))
    }

    /// Where the add-on's weights live inside the managed folder.
    fn weights_dir(self, root: &Path) -> PathBuf {
        match self {
            Self::Maia79m => root
                .join("model-cache")
                .join("models--UofTCSSLab--Maia3-79M"),
            Self::Dsc79m => root.join("dsc-cache").join("dsc-79m"),
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ManagedAddonInstallation {
    pub addon: ManagedAddon,
    pub name: String,
    pub version: String,
    pub path: String,
    pub args: Vec<String>,
    pub elo: u32,
    pub installed_size_mb: u32,
    pub source_url: String,
    pub source_revision: String,
    pub model_url: String,
    pub model_revision: String,
    pub model_sha256: String,
    /// License of the code, and of the weights when it differs.
    pub license: String,
    pub weights_license: String,
    /// Credit the weights' license asks for (empty when none).
    pub attribution: String,
}

#[derive(Clone, Debug, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ManagedAddonStatus {
    pub addon: ManagedAddon,
    pub installed: bool,
    pub installation: ManagedAddonInstallation,
}

fn installation_for(addon: ManagedAddon, root: &Path, windows: bool) -> ManagedAddonInstallation {
    let venv = root.join(".venv");
    match addon {
        ManagedAddon::Maia79m => ManagedAddonInstallation {
            addon,
            name: "Maia 3 79M".to_string(),
            version: "0.1.0".to_string(),
            path: venv_executable(&venv, "maia3-79m", windows)
                .to_string_lossy()
                .into_owned(),
            args: vec![
                "--use-uci-history".to_string(),
                "--seed".to_string(),
                "{{randomSeed}}".to_string(),
                "--temperature".to_string(),
                "1.0".to_string(),
                "--multipv".to_string(),
                "1".to_string(),
                "--device".to_string(),
                "cpu".to_string(),
                "--no-use-amp".to_string(),
                "--cache-dir".to_string(),
                root.join("model-cache").to_string_lossy().into_owned(),
                "--revision".to_string(),
                MAIA_79M_REVISION.to_string(),
                "--local-files-only".to_string(),
            ],
            elo: 2600,
            installed_size_mb: 310,
            source_url: "https://github.com/CSSLab/maia3".to_string(),
            source_revision: "1e13597c42d4858b7cfd7cfdae01e297263364b2".to_string(),
            model_url: "https://huggingface.co/UofTCSSLab/Maia3-79M".to_string(),
            model_revision: MAIA_79M_REVISION.to_string(),
            model_sha256: MAIA_79M_SHA256.to_string(),
            license: "AGPL-3.0".to_string(),
            weights_license: "AGPL-3.0".to_string(),
            attribution: String::new(),
        },
        ManagedAddon::Dsc79m => ManagedAddonInstallation {
            addon,
            name: "DSC-79M".to_string(),
            version: "0.1.0".to_string(),
            path: venv_executable(&venv, "dsc-79m", windows)
                .to_string_lossy()
                .into_owned(),
            args: vec![
                "--seed".to_string(),
                "{{randomSeed}}".to_string(),
                "--device".to_string(),
                "cpu".to_string(),
                "--cache-dir".to_string(),
                root.join("dsc-cache").to_string_lossy().into_owned(),
                "--local-files-only".to_string(),
            ],
            elo: 3000,
            installed_size_mb: 300,
            source_url: "https://github.com/ChessDS/chessds-dsc".to_string(),
            source_revision: DSC_SOURCE_REVISION.to_string(),
            model_url: "https://huggingface.co/ChessDS/DSC-79M".to_string(),
            model_revision: "v1".to_string(),
            model_sha256: DSC_79M_SHA256.to_string(),
            license: "GPL-3.0-or-later".to_string(),
            weights_license: "CC-BY-4.0".to_string(),
            attribution: "DSC by Albert W. Hamood / ChessDS (chessds.com)".to_string(),
        },
    }
}

fn is_installed(addon: ManagedAddon, root: &Path, windows: bool) -> bool {
    let installation = installation_for(addon, root, windows);
    addon.manifest(root).is_file() && Path::new(&installation.path).is_file()
}

#[tauri::command]
#[specta::specta]
pub async fn get_managed_addons_status(
    engines_dir: PathBuf,
) -> Result<Vec<ManagedAddonStatus>, Error> {
    let root = managed_maia_root(&engines_dir)?;
    let windows = cfg!(windows);
    Ok(ManagedAddon::ALL
        .into_iter()
        .map(|addon| ManagedAddonStatus {
            addon,
            installed: is_installed(addon, &root, windows),
            installation: installation_for(addon, &root, windows),
        })
        .collect())
}

#[tauri::command]
#[specta::specta]
pub async fn install_managed_addon(
    id: String,
    engines_dir: PathBuf,
    addon: ManagedAddon,
    app: AppHandle,
    state: tauri::State<'_, AppState>,
) -> Result<ManagedAddonInstallation, Error> {
    let platform = ManagedPlatform::current().ok_or_else(|| {
        Error::ManagedEngine(
            "Managed models are available on Windows x64, macOS and Linux x64".to_string(),
        )
    })?;
    if !state.managed_install_cancel_flags.is_empty() {
        return Err(Error::ManagedEngine(
            "Another managed engine installation is already running".to_string(),
        ));
    }
    let maia = get_managed_maia_status(engines_dir.clone()).await?;
    if !maia.installed {
        return Err(Error::ManagedEngine(
            "Install Maia 3 first: the optional models use its environment".to_string(),
        ));
    }
    let root = managed_maia_root(&engines_dir)?;
    assert_managed_maia_target(&root)?;
    if is_installed(addon, &root, platform.is_windows()) {
        return Ok(installation_for(addon, &root, platform.is_windows()));
    }
    ensure_free_space(&engines_dir, REQUIRED_FREE_SPACE_MB)?;

    let cancel = Arc::new(AtomicBool::new(false));
    state
        .managed_install_cancel_flags
        .insert(id.clone(), cancel.clone());
    update_progress(&state.progress_state, &app, id.clone(), 1.0, false)?;
    let result = match addon {
        ManagedAddon::Maia79m => {
            install_maia_79m(&id, &root, platform, &app, &state, &cancel).await
        }
        ManagedAddon::Dsc79m => install_dsc(&id, &root, platform, &app, &state, &cancel).await,
    };
    state.managed_install_cancel_flags.remove(&id);
    let installation = result?;
    tokio::fs::write(
        addon.manifest(&root),
        serde_json::to_vec_pretty(&installation)?,
    )
    .await?;
    update_progress(&state.progress_state, &app, id, 100.0, true)?;
    info!("Managed add-on {} is ready", addon.id());
    Ok(installation)
}

async fn install_maia_79m(
    id: &str,
    root: &Path,
    platform: ManagedPlatform,
    app: &AppHandle,
    state: &AppState,
    cancel: &AtomicBool,
) -> Result<ManagedAddonInstallation, Error> {
    let windows = platform.is_windows();
    let venv = root.join(".venv");
    let model_cache = root.join("model-cache");
    run_command(
        &venv_executable(&venv, "maia3-cache", windows),
        &[
            "--model".into(),
            "maia3-79m".into(),
            "--revision".into(),
            MAIA_79M_REVISION.into(),
            "--cache-dir".into(),
            model_cache.as_os_str().to_owned(),
        ],
        &[("HF_HUB_DISABLE_SYMLINKS_WARNING", std::ffi::OsStr::new("1"))],
        root,
        cancel,
        "download the pinned Maia3-79M model",
    )
    .await?;
    update_progress(&state.progress_state, app, id.to_string(), 80.0, false)?;
    verify_file_checksum(&model_cache, "maia3-79m.pt", MAIA_79M_SHA256, "Maia3-79M").await?;
    finish(
        ManagedAddon::Maia79m,
        root,
        platform,
        app,
        state,
        id,
        cancel,
    )
    .await
}

async fn install_dsc(
    id: &str,
    root: &Path,
    platform: ManagedPlatform,
    app: &AppHandle,
    state: &AppState,
    cancel: &AtomicBool,
) -> Result<ManagedAddonInstallation, Error> {
    let windows = platform.is_windows();
    // A fresh verified uv: the Maia installation removed its own when it finished.
    let tools_dir = root.join("addon-tools");
    let uv_cache = root.join("addon-cache");
    let uv_archive = root.join(format!("addon-{}", platform.uv_archive_name()));
    let requirements = root.join("addon-requirements.lock");
    let result = async {
        let (_, uv_sha256) = platform.uv_asset();
        download_checked(
            &platform.uv_url(),
            uv_sha256,
            &uv_archive,
            id,
            app,
            state,
            cancel,
        )
        .await?;
        ensure_not_cancelled(cancel)?;
        tokio::fs::create_dir_all(&tools_dir).await?;
        if windows {
            unzip_file(&tools_dir, &uv_archive).await?;
        } else {
            untar_gz_file(&tools_dir, &uv_archive)?;
        }
        let uv = platform.uv_in(&tools_dir);
        if !uv.is_file() {
            return Err(Error::ManagedEngine(format!(
                "The verified uv archive did not contain {}",
                uv.display()
            )));
        }
        make_executable(&uv)?;
        update_progress(&state.progress_state, app, id.to_string(), 20.0, false)?;

        tokio::fs::write(
            &requirements,
            format!("{}{DSC_REQUIREMENTS}", platform.requirements()),
        )
        .await?;
        let python_dir = root.join("python");
        let venv = root.join(".venv");
        let python = venv_executable(&venv, "python", windows);
        let env = vec![
            ("UV_PYTHON_INSTALL_DIR", python_dir.as_os_str()),
            ("UV_CACHE_DIR", uv_cache.as_os_str()),
            ("UV_PYTHON_PREFERENCE", std::ffi::OsStr::new("only-managed")),
            ("UV_NO_MODIFY_PATH", std::ffi::OsStr::new("1")),
            ("UV_NO_PROGRESS", std::ffi::OsStr::new("1")),
        ];
        run_command(
            &uv,
            &[
                "pip".into(),
                "install".into(),
                "--python".into(),
                python.as_os_str().to_owned(),
                "--requirement".into(),
                requirements.as_os_str().to_owned(),
            ],
            &env,
            root,
            cancel,
            "install the pinned DSC package",
        )
        .await?;
        install_torch_compat(&venv, platform).await?;
        update_progress(&state.progress_state, app, id.to_string(), 45.0, false)?;

        let dsc_cache = root.join("dsc-cache");
        run_command(
            &venv_executable(&venv, "dsc-cache", windows),
            &[
                "--model".into(),
                "dsc-79m".into(),
                "--cache-dir".into(),
                dsc_cache.as_os_str().to_owned(),
            ],
            &[],
            root,
            cancel,
            "download the DSC-79M weights",
        )
        .await?;
        update_progress(&state.progress_state, app, id.to_string(), 80.0, false)?;
        verify_file_checksum(&dsc_cache, DSC_79M_WEIGHTS, DSC_79M_SHA256, "DSC-79M").await?;
        finish(ManagedAddon::Dsc79m, root, platform, app, state, id, cancel).await
    }
    .await;

    // Whatever happened, the bootstrap goes: uv, its cache and the lock file.
    remove_file_if_present(&uv_archive).await;
    remove_file_if_present(&requirements).await;
    for disposable in [tools_dir, uv_cache] {
        if disposable.exists() {
            if let Err(error) = quarantine_for_cleanup(&disposable).await {
                warn!(
                    "Could not schedule cleanup of {}: {error}",
                    disposable.display()
                );
            }
        }
    }
    result
}

async fn finish(
    addon: ManagedAddon,
    root: &Path,
    platform: ManagedPlatform,
    app: &AppHandle,
    state: &AppState,
    id: &str,
    cancel: &AtomicBool,
) -> Result<ManagedAddonInstallation, Error> {
    let installation = installation_for(addon, root, platform.is_windows());
    make_executable(Path::new(&installation.path))?;
    info!("Starting UCI verification of {}", addon.id());
    validate_engine_uci(&installation.path, &installation.args, root, cancel).await?;
    update_progress(&state.progress_state, app, id.to_string(), 95.0, false)?;
    Ok(installation)
}

/// Removes an add-on's weights and manifest. Its small Python package stays in the environment.
#[tauri::command]
#[specta::specta]
pub async fn remove_managed_addon(engines_dir: PathBuf, addon: ManagedAddon) -> Result<(), Error> {
    let root = managed_maia_root(&engines_dir)?;
    assert_managed_maia_target(&root)?;
    remove_file_if_present(&addon.manifest(&root)).await;
    let weights = addon.weights_dir(&root);
    if weights.exists() {
        quarantine_for_cleanup(&weights).await?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn add_ons_live_in_the_managed_environment() {
        let root = Path::new("C:/engines/managed/maia3");
        let maia = installation_for(ManagedAddon::Maia79m, root, true);
        assert!(maia.path.ends_with("maia3-79m.exe"));
        assert!(maia.args.contains(&MAIA_79M_REVISION.to_string()));
        assert!(maia.args.iter().any(|arg| arg == "--local-files-only"));
        let dsc = installation_for(ManagedAddon::Dsc79m, root, false);
        assert!(dsc.path.ends_with("dsc-79m"));
        assert!(crate::bot_candidates::is_dsc_engine(Path::new(&dsc.path)));
        assert_eq!(dsc.weights_license, "CC-BY-4.0");
        assert!(!dsc.attribution.is_empty());
    }

    #[test]
    fn add_ons_are_named_like_their_launchers() {
        assert_eq!(
            serde_json::to_string(&ManagedAddon::Maia79m).unwrap(),
            "\"maia3-79m\""
        );
        assert_eq!(
            serde_json::to_string(&ManagedAddon::Dsc79m).unwrap(),
            "\"dsc-79m\""
        );
    }

    #[test]
    fn dsc_requirements_extend_the_pinned_environment() {
        let lock = format!(
            "{}{DSC_REQUIREMENTS}",
            ManagedPlatform::WindowsX64.requirements()
        );
        assert!(lock.contains("torch==2.14.0"));
        assert!(lock.contains(DSC_SOURCE_REVISION));
        assert!(lock.contains("safetensors==0.8.0"));
    }
}
