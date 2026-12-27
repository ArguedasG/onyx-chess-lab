// The db-pipeline build is a console tool: it keeps the console subsystem to print progress.
#![cfg_attr(
    all(
        not(debug_assertions),
        not(feature = "db-pipeline"),
        target_os = "windows"
    ),
    windows_subsystem = "windows"
)]

#[cfg(test)]
mod analysis_benchmark;
mod analysis_cache;
mod analysis_library;
mod appimage;
mod books;
mod bot_candidates;
mod bot_league;
mod bot_strength;
mod bot_style;
mod chess;
mod data_folder;
mod db;
#[cfg(feature = "db-pipeline")]
mod db_pipeline;
mod diagram;
mod engine;
mod engine_budget;
mod error;
mod game;
#[cfg(test)]
mod model_duel;
#[cfg(test)]
mod style_lab;

mod fs;
mod identifier_migration;
mod lexer;
mod lichess_cloud;
mod managed_addons;
mod managed_engine;
mod model_game_batch;
mod model_game_experiment;
mod move_sampler;
mod oauth;
mod opening;
mod pgn;
mod progress;
mod puzzle;
mod secure_tokens;
mod sound;

use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use bot_league::BotLeagueManager;
use chess::{BestMovesPayload, EngineErrorPayload, EngineProcess};
use dashmap::DashMap;
use db::{
    generate_opening_report, get_position_game, get_position_games, position_plans, query_position,
    query_position_moves,
};
use db::{ActivePositionSearches, DatabaseProgress, GameQuery, PositionSearchCache};
use derivative::Derivative;
use game::GameManager;
use managed_engine::{
    cancel_managed_maia_install, get_managed_maia_free_space, get_managed_maia_status,
    install_managed_maia, uninstall_managed_maia,
};
use model_game_batch::ModelGameBatchManager;
use model_game_experiment::{
    analyze_model_game_experiment, analyze_model_game_experiment_empirical_wdl,
    delete_model_game_experiment, export_model_game_experiment,
    finalize_single_model_game_experiment, finalize_single_model_game_experiments_for_owner,
    get_model_game_experiment, get_model_game_experiment_analysis,
    get_model_game_experiment_empirical_wdl, list_model_game_experiments,
    read_model_game_experiment_game, start_single_model_game_experiment,
};
use progress::{clear_progress, get_progress, ProgressEvent, ProgressStore};

use log::LevelFilter;
use oauth::AuthState;
#[cfg(debug_assertions)]
use specta_typescript::{BigIntExportBehavior, Typescript};
use sysinfo::SystemExt;
use tauri::{Manager, Window};
use tauri_plugin_log::{Target, TargetKind};

use crate::analysis_library::{
    delete_analysis_artifact, export_analysis_artifact, list_analysis_artifacts,
    read_analysis_artifact, save_analysis_artifact,
};
use crate::bot_league::{
    cancel_bot_league, cancel_bot_leagues_for_owner, delete_bot_league, dismiss_bot_league,
    export_bot_league, get_bot_league, get_bot_league_detail, list_bot_leagues, pause_bot_league,
    read_bot_league_game, resume_bot_league, start_bot_league, BotLeagueEvent,
};
use crate::chess::{
    analyze_game, cancel_analysis, evaluate_positions, get_best_moves_once, get_engine_config,
    get_engine_logs, kill_engine, kill_engines, stop_engine,
};
use crate::db::{
    cancel_database_quality, cancel_position_search, cancel_structure_model_games, clear_games,
    convert_pgn, create_indexes, delete_database, delete_db_game, delete_db_games,
    delete_empty_games, delete_indexes, detect_pawn_structures, export_to_pgn,
    get_database_quality, get_database_quality_details, get_player, get_player_games,
    get_player_tree, get_position_tree, get_structure_model_games, get_tournaments,
    measure_player_style, preload_reference_db, search_position, MmapSearchIndex,
};
use crate::fs::set_file_as_executable;
use crate::game::{
    abort_game, get_game_engine_logs, get_game_manifest, get_game_state, make_game_move,
    resign_game, rewind_game, start_game, take_back_game_move, ClockUpdateEvent, GameMoveEvent,
    GameOverEvent,
};
use crate::lexer::lex_pgn;
use crate::model_game_batch::{
    cancel_model_game_batch, cancel_model_game_batches_for_owner, dismiss_model_game_batch,
    get_model_game_batch, pause_model_game_batch, resume_model_game_batch, start_model_game_batch,
    ModelGameBatchEvent,
};
use crate::oauth::authenticate;
use crate::pgn::{count_pgn_games, delete_game, read_games, write_game};
use crate::puzzle::{
    delete_puzzle_database, get_puzzle, get_puzzle_db_info, get_puzzle_themes,
    get_themes_for_puzzle, sample_puzzles,
};
use crate::secure_tokens::{
    delete_lichess_token, get_lichess_token, secure_token_storage_available, store_lichess_token,
};
use crate::sound::get_sound_server_port;
use crate::{
    chess::get_best_moves,
    db::{
        delete_duplicated_games, edit_db_info, get_db_info, get_game_metadata, get_games,
        get_players, merge_players, write_db_game,
    },
    fs::{download_database, download_file, file_exists, get_file_metadata},
    opening::{
        get_opening_from_fen, get_opening_from_fens, get_opening_from_name, search_opening_name,
    },
};
use std::sync::atomic::{AtomicBool, AtomicU64};
use tokio::sync::Semaphore;

#[derive(Derivative)]
#[derivative(Default)]
pub struct AppState {
    connection_pool: DashMap<
        String,
        diesel::r2d2::Pool<diesel::r2d2::ConnectionManager<diesel::SqliteConnection>>,
    >,
    line_cache: Mutex<PositionSearchCache>,
    db_cache: Mutex<Option<(PathBuf, MmapSearchIndex)>>,
    #[derivative(Default(value = "Arc::new(Semaphore::new(2))"))]
    new_request: Arc<Semaphore>,
    #[derivative(Default(value = "DashMap::new()"))]
    search_collisions: DashMap<(GameQuery, PathBuf), Arc<tokio::sync::Mutex<()>>>,
    active_position_searches: ActivePositionSearches,
    position_search_sequence: AtomicU64,
    position_queries: Mutex<db::PositionQueryCache>,
    position_moves: Mutex<db::PositionMovesCache>,
    position_index_build: tokio::sync::Mutex<()>,
    opening_report_request: tokio::sync::Mutex<()>,
    position_order_request: tokio::sync::Mutex<()>,
    #[derivative(Default(value = "Arc::new(Semaphore::new(1))"))]
    background_position_request: Arc<Semaphore>,
    pgn_offsets: DashMap<String, Vec<u64>>,

    engine_processes: DashMap<(String, String), Arc<tokio::sync::Mutex<EngineProcess>>>,
    analysis_cancel_flags: DashMap<String, Arc<AtomicBool>>,
    auth: AuthState,
    game_manager: Arc<GameManager>,
    model_game_batch_manager: ModelGameBatchManager,
    bot_league_manager: BotLeagueManager,
    progress_state: ProgressStore,
    managed_install_cancel_flags: DashMap<String, Arc<AtomicBool>>,
    structure_search_cancel_flags: DashMap<String, Arc<AtomicBool>>,
}

#[tauri::command]
#[specta::specta]
async fn close_splashscreen(window: Window) -> Result<(), String> {
    window
        .get_webview_window("main")
        .expect("no window labeled 'main' found")
        .show()
        .unwrap();
    let startup = engine_budget::record_startup();
    log::info!("startup: main window shown after {startup} ms");
    Ok(())
}

fn bindings_builder() -> tauri_specta::Builder<tauri::Wry> {
    tauri_specta::Builder::new()
        .commands(tauri_specta::collect_commands!(
            close_splashscreen,
            get_best_moves,
            get_best_moves_once,
            analyze_game,
            evaluate_positions,
            move_sampler::sample_engine_moves,
            move_sampler::engine_move_policy,
            move_sampler::close_engine_sampler,
            cancel_analysis,
            stop_engine,
            kill_engine,
            kill_engines,
            get_engine_logs,
            memory_size,
            get_puzzle,
            sample_puzzles,
            search_opening_name,
            get_opening_from_fen,
            get_opening_from_fens,
            get_opening_from_name,
            get_player_games,
            get_player_tree,
            detect_pawn_structures,
            get_structure_model_games,
            measure_player_style,
            cancel_structure_model_games,
            get_position_tree,
            get_engine_config,
            file_exists,
            get_file_metadata,
            merge_players,
            convert_pgn,
            get_player,
            count_pgn_games,
            read_games,
            lex_pgn,
            is_bmi2_compatible,
            delete_game,
            delete_duplicated_games,
            delete_empty_games,
            get_database_quality,
            engine_budget::get_engine_budget,
            engine_budget::get_startup_ms,
            analysis_cache::get_analysis_cache_info,
            analysis_cache::clear_analysis_cache,
            get_database_quality_details,
            cancel_database_quality,
            clear_games,
            set_file_as_executable,
            delete_indexes,
            create_indexes,
            edit_db_info,
            delete_db_game,
            delete_db_games,
            write_db_game,
            delete_database,
            export_to_pgn,
            authenticate,
            write_game,
            download_file,
            download_database,
            get_tournaments,
            get_db_info,
            get_game_metadata,
            get_games,
            search_position,
            query_position,
            query_position_moves,
            generate_opening_report,
            position_plans,
            get_position_games,
            get_position_game,
            cancel_position_search,
            get_players,
            get_puzzle_db_info,
            get_puzzle_themes,
            get_themes_for_puzzle,
            delete_puzzle_database,
            start_game,
            get_game_state,
            make_game_move,
            take_back_game_move,
            rewind_game,
            resign_game,
            abort_game,
            get_game_engine_logs,
            get_game_manifest,
            start_model_game_batch,
            get_model_game_batch,
            pause_model_game_batch,
            resume_model_game_batch,
            cancel_model_game_batch,
            cancel_model_game_batches_for_owner,
            dismiss_model_game_batch,
            start_bot_league,
            get_bot_league,
            pause_bot_league,
            resume_bot_league,
            cancel_bot_league,
            cancel_bot_leagues_for_owner,
            dismiss_bot_league,
            list_bot_leagues,
            get_bot_league_detail,
            read_bot_league_game,
            delete_bot_league,
            export_bot_league,
            list_model_game_experiments,
            get_model_game_experiment,
            analyze_model_game_experiment,
            get_model_game_experiment_analysis,
            analyze_model_game_experiment_empirical_wdl,
            get_model_game_experiment_empirical_wdl,
            read_model_game_experiment_game,
            delete_model_game_experiment,
            export_model_game_experiment,
            start_single_model_game_experiment,
            finalize_single_model_game_experiment,
            finalize_single_model_game_experiments_for_owner,
            preload_reference_db,
            get_progress,
            clear_progress,
            get_managed_maia_status,
            get_managed_maia_free_space,
            install_managed_maia,
            cancel_managed_maia_install,
            uninstall_managed_maia,
            managed_addons::get_managed_addons_status,
            managed_addons::install_managed_addon,
            managed_addons::remove_managed_addon,
            get_sound_server_port,
            list_analysis_artifacts,
            read_analysis_artifact,
            save_analysis_artifact,
            delete_analysis_artifact,
            export_analysis_artifact,
            secure_token_storage_available,
            store_lichess_token,
            get_lichess_token,
            delete_lichess_token,
            diagram::recognize_board_image,
            diagram::recognize_board_image_file,
            diagram::detect_board_images,
            diagram::adapt_board_reading,
            diagram::learn_board_reading,
            diagram::book_memory_size,
            diagram::forget_book_memory,
            books::book_fingerprint,
            identifier_migration::get_identifier_migration,
            identifier_migration::complete_identifier_migration,
            identifier_migration::acknowledge_en_croissant_notice,
            data_folder::preview_data_folder_move,
            data_folder::move_data_folder
        ))
        .events(tauri_specta::collect_events!(
            BestMovesPayload,
            EngineErrorPayload,
            DatabaseProgress,
            ProgressEvent,
            GameMoveEvent,
            ClockUpdateEvent,
            GameOverEvent,
            ModelGameBatchEvent,
            BotLeagueEvent
        ))
}

#[test]
#[cfg(debug_assertions)]
#[ignore = "explicit binding generation; writes the generated frontend API"]
fn export_frontend_bindings() {
    bindings_builder()
        .export(
            Typescript::default().bigint(BigIntExportBehavior::BigInt),
            "../src/bindings/generated.ts",
        )
        .unwrap();
}

fn main() {
    #[cfg(feature = "db-pipeline")]
    if std::env::args().nth(1).as_deref() == Some("db-pipeline") {
        std::process::exit(db_pipeline::run(std::env::args().skip(2).collect()));
    }

    // Before anything else: it changes the environment, which is only safe with a single thread.
    appimage::prepare_process();

    // Migrate legacy Onyx data directories before Tauri creates logs, window state,
    // or opens the WebView user data directory.
    identifier_migration::migrate_legacy_identifier_if_needed();

    // Starts the clock of the startup measurement.
    let _ = *engine_budget::PROCESS_STARTED;
    let specta_builder = bindings_builder();

    #[cfg(debug_assertions)]
    specta_builder
        .export(
            Typescript::default().bigint(BigIntExportBehavior::BigInt),
            "../src/bindings/generated.ts",
        )
        .expect("Failed to export types");

    #[cfg(debug_assertions)]
    let log_targets = [TargetKind::Stdout, TargetKind::Webview];

    #[cfg(not(debug_assertions))]
    let log_targets = [
        TargetKind::Stdout,
        TargetKind::LogDir {
            file_name: Some(String::from("onyx-chess-lab.log")),
        },
    ];

    tauri::Builder::default()
        .plugin(tauri_plugin_window_state::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(
            tauri_plugin_log::Builder::default()
                .targets(log_targets.map(Target::new))
                .level(LevelFilter::Info)
                .build(),
        )
        .invoke_handler(specta_builder.invoke_handler())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_os::init())
        .setup(move |app| {
            log::info!("Setting up application");

            if let Err(error) = model_game_experiment::recover_interrupted_experiments(app.handle())
            {
                log::warn!("Could not recover interrupted model game experiments: {error}");
            }
            if let Err(error) = bot_league::recover_interrupted_bot_leagues(app.handle()) {
                log::warn!("Could not recover interrupted bot leagues: {error}");
            }

            // #[cfg(any(windows, target_os = "macos"))]
            // set_shadow(&app.get_webview_window("main").unwrap(), true).unwrap();

            specta_builder.mount_events(app);

            #[cfg(target_os = "linux")]
            {
                let sound_dir = app
                    .path()
                    .resolve("sound", tauri::path::BaseDirectory::Resource)
                    .expect("failed to resolve sound resource directory");
                let port = sound::start_sound_server(sound_dir);
                app.manage(sound::SoundServerPort(port));
            }
            #[cfg(not(target_os = "linux"))]
            app.manage(sound::SoundServerPort(0));

            #[cfg(desktop)]
            app.handle().plugin(tauri_plugin_cli::init())?;

            log::info!("Finished rust initialization");

            Ok(())
        })
        .manage(AppState::default())
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            if let tauri::RunEvent::ExitRequested { .. } = event {
                let state = app.state::<AppState>();
                for entry in state.engine_processes.iter() {
                    if let Ok(mut process) = entry.value().try_lock() {
                        process.kill_sync();
                    }
                }
                state.model_game_batch_manager.cancel_all_sync();
                state.bot_league_manager.cancel_all_sync();
                state.game_manager.kill_all_sync();
            }
        });
}

#[tauri::command]
#[specta::specta]
fn is_bmi2_compatible() -> bool {
    #[cfg(any(target_arch = "x86", target_arch = "x86_64"))]
    if is_x86_feature_detected!("bmi2") {
        return true;
    }
    false
}

#[tauri::command]
#[specta::specta]
fn memory_size() -> u32 {
    let total_bytes = sysinfo::System::new_all().total_memory();
    (total_bytes / 1024 / 1024) as u32
}
