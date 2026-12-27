mod encoding;
mod models;
mod opening_report;
mod ops;
mod pattern_index;
mod pawn_structures;
mod player_games;
mod player_search;
mod player_style;
mod player_tree;
mod position_moves;
mod position_plans;
mod position_query;
mod position_tree;
mod quality;
mod quality_scan;
pub mod relink;
mod schema;
mod search;
mod search_index;
mod structure_games;
pub use opening_report::generate_opening_report;
pub use pawn_structures::detect_pawn_structures;
pub use player_games::get_player_games;
pub use player_style::measure_player_style;
pub use player_tree::get_player_tree;
pub use position_moves::{query_position_moves, PositionMovesCache};
pub use position_plans::position_plans;
pub use position_query::{
    get_position_game, get_position_games, query_position, PositionQueryCache,
};
pub use position_tree::get_position_tree;
pub use quality::get_database_quality;
pub use quality_scan::{cancel_database_quality, get_database_quality_details};
pub use structure_games::{cancel_structure_model_games, get_structure_model_games};

use crate::{
    db::{
        encoding::{decode_game_to_movetext, decode_move, iter_mainline_move_bytes},
        models::*,
        ops::*,
        schema::*,
    },
    error::Error,
    opening::get_opening_from_setup,
    AppState,
};
use chrono::{NaiveDate, NaiveTime};
use diesel::{
    connection::{DefaultLoadingMode, SimpleConnection},
    insert_into,
    prelude::*,
    r2d2::{ConnectionManager, Pool},
    sql_query,
    sql_types::Text,
};
use pgn_reader::{BufferedReader, Nag, RawHeader, SanPlus, Skip, Visitor};
use serde::{Deserialize, Serialize};
use shakmaty::{
    fen::Fen, Board, ByColor, CastlingMode, Chess, EnPassantMode, FromSetup, Piece, Position,
    PositionError,
};
use specta::Type;
use std::{
    fs::{remove_file, File, OpenOptions},
    path::{Path, PathBuf},
    time::{Duration, Instant},
};
use std::{
    io::{BufWriter, Write},
    str::FromStr,
};
use tauri::Emitter;

use log::info;

use self::encoding::{
    encode_comment, encode_move, encode_nag, VARIATION_END_MARKER, VARIATION_START_MARKER,
};
pub use self::search_index::{get_index_path, MmapSearchIndex, SearchGameEntry, SearchIndex};

pub use self::models::GameMetadata;
pub use self::models::NormalizedGame;
pub use self::models::Puzzle;
pub use self::schema::puzzle_themes;
pub use self::schema::puzzles;
pub use self::schema::themes;
pub use self::search::{
    cancel_position_search, positions_in_db, search_position, ActivePositionSearches,
    NoveltyReference, PositionQueryJs, PositionSearchCache,
};

pub(crate) const DATABASE_VERSION: &str = "1.0.0";

pub(crate) const INDEXES_SQL: &str = include_str!("indexes.sql");

const DELETE_INDEXES_SQL: &str = include_str!("delete_indexes.sql");

const CREATE_TABLES_SQL: &str = include_str!("create.sql");

const WHITE_PAWN: Piece = Piece {
    color: shakmaty::Color::White,
    role: shakmaty::Role::Pawn,
};

const BLACK_PAWN: Piece = Piece {
    color: shakmaty::Color::Black,
    role: shakmaty::Role::Pawn,
};

type MaterialCount = ByColor<u8>;

fn get_material_count(board: &Board) -> MaterialCount {
    board.material().map(|material| {
        material.pawn
            + material.knight * 3
            + material.bishop * 3
            + material.rook * 5
            + material.queen * 9
    })
}

/// Returns the bit representation of the pawns on the second and seventh rank
/// of the given board.
fn get_pawn_home(board: &Board) -> u16 {
    let white_pawns = board.by_piece(WHITE_PAWN);
    let black_pawns = board.by_piece(BLACK_PAWN);
    let second_rank_pawns = (white_pawns.0 >> 8) as u8;
    let seventh_rank_pawns = (black_pawns.0 >> 48) as u8;
    (second_rank_pawns as u16) | ((seventh_rank_pawns as u16) << 8)
}

#[derive(Debug)]
pub enum JournalMode {
    Delete,
    Off,
}

#[derive(Debug)]
pub struct ConnectionOptions {
    pub journal_mode: JournalMode,
    pub enable_foreign_keys: bool,
    pub busy_timeout: Option<Duration>,
}

impl Default for ConnectionOptions {
    fn default() -> Self {
        Self {
            journal_mode: JournalMode::Delete,
            enable_foreign_keys: true,
            busy_timeout: Some(Duration::from_secs(30)),
        }
    }
}

impl diesel::r2d2::CustomizeConnection<SqliteConnection, diesel::r2d2::Error>
    for ConnectionOptions
{
    fn on_acquire(&self, conn: &mut SqliteConnection) -> Result<(), diesel::r2d2::Error> {
        (|| {
            // First, so the journal-mode pragma below waits for other connections' locks
            // instead of failing at once with "database is locked".
            if let Some(d) = self.busy_timeout {
                conn.batch_execute(&format!("PRAGMA busy_timeout = {};", d.as_millis()))?;
            }
            match self.journal_mode {
                JournalMode::Delete => conn.batch_execute("PRAGMA journal_mode = DELETE;")?,
                JournalMode::Off => conn.batch_execute("PRAGMA journal_mode = OFF;")?,
            }
            if self.enable_foreign_keys {
                conn.batch_execute("PRAGMA foreign_keys = ON;")?;
            }
            player_search::register_name_key(conn)?;
            Ok(())
        })()
        .map_err(diesel::r2d2::Error::QueryError)
    }
}

fn get_db_or_create(
    state: &AppState,
    db_path: &str,
    options: ConnectionOptions,
) -> Result<
    diesel::r2d2::PooledConnection<diesel::r2d2::ConnectionManager<diesel::SqliteConnection>>,
    Error,
> {
    let pool = match state.connection_pool.get(db_path) {
        Some(pool) => pool.clone(),
        None => {
            // Without this, r2d2 retries for 30 seconds and reports only "timed out waiting for
            // connection: file is not a database".
            if let Some(problem) = crate::fs::sqlite_file_problem(Path::new(db_path))? {
                return Err(Error::InvalidRequest(format!(
                    "Not a database: {problem}. If it came from a download, delete it and download it again."
                )));
            }
            let pool = Pool::builder()
                .max_size(16)
                .connection_customizer(Box::new(options))
                .build(ConnectionManager::<SqliteConnection>::new(db_path))?;
            state
                .connection_pool
                .insert(db_path.to_string(), pool.clone());
            pool
        }
    };

    Ok(pool.get()?)
}

fn clear_search_cache_for_db(state: &AppState, db_path: &Path) {
    let canonical = db_path
        .canonicalize()
        .unwrap_or_else(|_| db_path.to_path_buf());
    let mut cache = state.db_cache.lock().unwrap();
    if cache.as_ref().is_some_and(|(cached_path, _)| {
        cached_path.as_path() == db_path || *cached_path == canonical
    }) {
        *cache = None;
    }
    drop(cache);

    state
        .position_moves
        .lock()
        .unwrap()
        .remove_database(&canonical);
    state.line_cache.lock().unwrap().remove_database(db_path);
    state.line_cache.lock().unwrap().remove_database(&canonical);
    state
        .position_queries
        .lock()
        .unwrap()
        .remove_database(db_path);
    state
        .position_queries
        .lock()
        .unwrap()
        .remove_database(&canonical);
}

/// Closes the pooled connections and drops the caches of every database inside `dir`, so its
/// files can be moved. Operations already running keep their own connection until they finish.
pub(crate) fn release_databases_in(state: &AppState, dir: &Path) {
    let inside: Vec<String> = state
        .connection_pool
        .iter()
        .map(|entry| entry.key().clone())
        .filter(|key| Path::new(key).starts_with(dir))
        .collect();
    for key in inside {
        state.connection_pool.remove(&key);
        clear_search_cache_for_db(state, Path::new(&key));
    }

    let mut cache = state.db_cache.lock().unwrap();
    if cache
        .as_ref()
        .is_some_and(|(cached_path, _)| cached_path.starts_with(dir))
    {
        *cache = None;
    }
}

fn invalidate_search_index(state: &AppState, db_path: &Path) -> Result<(), Error> {
    clear_search_cache_for_db(state, db_path);

    // The pattern index is derived from the position index: it goes with it.
    pattern_index::remove(db_path)?;
    let index_path = get_index_path(db_path);
    match remove_file(index_path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.into()),
    }
}

/// Closes a database and drops what was derived from it, so its file can be replaced or deleted.
pub(crate) fn forget_database(state: &AppState, db_path: &Path) -> Result<(), Error> {
    invalidate_search_index(state, db_path)?;
    state
        .connection_pool
        .remove(db_path.to_string_lossy().as_ref());
    Ok(())
}

fn mark_search_index_current(db_path: &Path) -> Result<(), Error> {
    let index_path = get_index_path(db_path);
    if !MmapSearchIndex::is_valid(&index_path) {
        return Ok(());
    }
    // Current indexes remember the database they were built from; record its new state.
    if search_index::restamp(&index_path, &position_query::source_stamp(db_path)?)? {
        return Ok(());
    }

    // Older indexes without a stamp compare modification times.
    let times = std::fs::FileTimes::new().set_modified(std::time::SystemTime::now());
    OpenOptions::new()
        .write(true)
        .open(index_path)?
        .set_times(times)?;
    Ok(())
}

fn partial_database_path(db_path: &Path) -> PathBuf {
    let mut partial = db_path.as_os_str().to_os_string();
    partial.push(".partial");
    PathBuf::from(partial)
}

/// Seconds since 1970 of a game whose date and time are both known.
fn game_timestamp(date: Option<&str>, time: Option<&str>) -> Option<i64> {
    let date = NaiveDate::parse_from_str(date?, "%Y.%m.%d").ok()?;
    let time = NaiveTime::parse_from_str(time?, "%H:%M:%S").ok()?;
    Some(date.and_time(time).and_utc().timestamp())
}

/// `Info` row with the timestamp of the newest game the user deleted. An account sync asks for
/// the games after the last one in the database, so without it a deleted last game would return.
const LAST_DELETED_GAME: &str = "LastDeletedGame";

fn last_deleted_game(db: &mut SqliteConnection) -> Result<Option<i64>, diesel::result::Error> {
    let value = info::table
        .filter(info::name.eq(LAST_DELETED_GAME))
        .select(info::value)
        .first::<Option<String>>(db)
        .optional()?;
    Ok(value.flatten().and_then(|value| value.parse().ok()))
}

/// Deletes games and whatever only they used. Returns how many there were.
fn delete_games(db: &mut SqliteConnection, game_ids: &[i32]) -> Result<usize, Error> {
    // SQLite limits the variables of a query.
    let mut newest = last_deleted_game(db)?;
    let mut deleted = 0;
    for ids in game_ids.chunks(500) {
        let dates: Vec<(Option<String>, Option<String>)> = games::table
            .filter(games::id.eq_any(ids))
            .select((games::date, games::time))
            .load(db)?;
        newest = dates
            .iter()
            .filter_map(|(date, time)| game_timestamp(date.as_deref(), time.as_deref()))
            .chain(newest)
            .max();
        deleted += diesel::delete(games::table.filter(games::id.eq_any(ids))).execute(db)?;
    }
    if let Some(newest) = newest {
        update_info_count(db, LAST_DELETED_GAME, newest)?;
    }
    let game_count: i64 = games::table.count().get_result(db)?;
    update_info_count(db, "GameCount", game_count)?;
    delete_orphaned_data(db)?;
    Ok(deleted)
}

fn update_info_count(
    db: &mut SqliteConnection,
    name: &str,
    value: i64,
) -> Result<(), diesel::result::Error> {
    diesel::insert_into(info::table)
        .values((info::name.eq(name), info::value.eq(value.to_string())))
        .on_conflict(info::name)
        .do_update()
        .set(info::value.eq(value.to_string()))
        .execute(db)?;
    Ok(())
}

#[derive(Debug)]
pub struct MaterialColor {
    white: u8,
    black: u8,
}

impl Default for MaterialColor {
    fn default() -> Self {
        Self {
            white: 39,
            black: 39,
        }
    }
}

#[derive(Default, Debug)]
pub struct TempGame {
    pub event_name: Option<String>,
    pub site_name: Option<String>,
    pub date: Option<String>,
    pub time: Option<String>,
    pub round: Option<String>,
    pub white_name: Option<String>,
    pub white_elo: Option<i32>,
    pub black_name: Option<String>,
    pub black_elo: Option<i32>,
    pub result: Option<String>,
    pub time_control: Option<String>,
    pub eco: Option<String>,
    pub fen: Option<String>,
    pub moves: Vec<u8>,
    pub position: Chess,
    pub material_count: MaterialColor,
}

impl TempGame {
    pub fn insert_to_db(&self, db: &mut SqliteConnection) -> Result<(), diesel::result::Error> {
        let pawn_home = get_pawn_home(self.position.board());

        let white_id = if let Some(name) = &self.white_name {
            create_player(db, name)?.id
        } else {
            0
        };
        let black_id = if let Some(name) = &self.black_name {
            create_player(db, name)?.id
        } else {
            0
        };

        let event_id = if let Some(name) = &self.event_name {
            create_event(db, name)?.id
        } else {
            0
        };

        let site_id = if let Some(name) = &self.site_name {
            create_site(db, name)?.id
        } else {
            0
        };

        let ply_count = iter_mainline_move_bytes(&self.moves).count() as i32;
        let final_material = get_material_count(self.position.board());
        let minimal_white_material = self.material_count.white.min(final_material.white) as i32;
        let minimal_black_material = self.material_count.black.min(final_material.black) as i32;

        let new_game = NewGame {
            white_id,
            black_id,
            ply_count,
            eco: self.eco.as_deref(),
            round: self.round.as_deref(),
            white_elo: self.white_elo,
            black_elo: self.black_elo,
            white_material: minimal_white_material,
            black_material: minimal_black_material,
            // max_rating: self.game.white.rating.max(self.game.black.rating),
            date: self.date.as_deref(),
            time: self.time.as_deref(),
            time_control: self.time_control.as_deref(),
            site_id,
            event_id,
            fen: self.fen.as_deref(),
            result: self.result.as_deref(),
            moves: self.moves.as_slice(),
            pawn_home: pawn_home as i32,
        };

        create_game(db, new_game)?;
        Ok(())
    }
}

struct Importer {
    game: TempGame,
    timestamp: Option<i64>,
    skip: bool,
    frames: Vec<ImportFrame>,
}

struct ImportFrame {
    position: Chess,
    pre_move_positions: Vec<Chess>,
}

impl ImportFrame {
    fn new(position: Chess) -> Self {
        Self {
            position,
            pre_move_positions: Vec::new(),
        }
    }
}

impl Importer {
    fn new(timestamp: Option<i64>) -> Importer {
        Importer {
            game: TempGame::default(),
            timestamp,
            skip: false,
            frames: Vec::new(),
        }
    }
}

impl Visitor for Importer {
    type Result = Option<TempGame>;

    fn begin_game(&mut self) {
        self.game = TempGame::default();
        self.skip = false;
        self.frames.clear();
    }

    fn header(&mut self, key: &[u8], value: RawHeader<'_>) {
        if key == b"White" {
            self.game.white_name = Some(value.decode_utf8_lossy().into_owned());
        } else if key == b"Black" {
            self.game.black_name = Some(value.decode_utf8_lossy().into_owned());
        } else if key == b"WhiteElo" {
            if value.as_bytes() == b"-" {
                self.game.white_elo = Some(0);
            } else {
                self.game.white_elo = btoi::btoi(value.as_bytes()).ok();
            }
        } else if key == b"BlackElo" {
            if value.as_bytes() == b"-" {
                self.game.black_elo = Some(0);
            } else {
                self.game.black_elo = btoi::btoi(value.as_bytes()).ok();
            }
        } else if key == b"TimeControl" {
            self.game.time_control = Some(value.decode_utf8_lossy().into_owned());
        } else if key == b"ECO" {
            self.game.eco = Some(value.decode_utf8_lossy().into_owned());
        } else if key == b"Round" {
            self.game.round = Some(value.decode_utf8_lossy().into_owned());
        } else if key == b"Date" || key == b"UTCDate" {
            self.game.date = Some(String::from_utf8_lossy(value.as_bytes()).to_string());
        } else if key == b"UTCTime" {
            self.game.time = Some(String::from_utf8_lossy(value.as_bytes()).to_string());
        } else if key == b"Site" {
            self.game.site_name = Some(String::from_utf8_lossy(value.as_bytes()).to_string());
        } else if key == b"Event" {
            self.game.event_name = Some(String::from_utf8_lossy(value.as_bytes()).to_string());
        } else if key == b"Result" {
            self.game.result = Some(String::from_utf8_lossy(value.as_bytes()).to_string());
        } else if key == b"FEN" {
            if value.as_bytes() == b"rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1" {
                self.game.fen = None;
            } else {
                let fen = Fen::from_ascii(value.as_bytes());
                if let Ok(fen) = fen {
                    self.game.fen = Some(value.decode_utf8_lossy().into_owned());
                    let setup = fen.into_setup();
                    let castling_mode = CastlingMode::detect(&setup);
                    if let Ok(setup) = Chess::from_setup(setup, castling_mode)
                        .or_else(PositionError::ignore_too_much_material)
                    {
                        self.game.position = setup;
                    } else {
                        self.skip = true;
                    }
                } else {
                    self.skip = true;
                }
            }
        }
    }

    fn end_headers(&mut self) -> Skip {
        // Skip games with timestamp before
        let cur_timestamp = game_timestamp(self.game.date.as_deref(), self.game.time.as_deref());

        if let (Some(cur_timestamp), Some(timestamp)) = (cur_timestamp, self.timestamp) {
            if cur_timestamp <= timestamp {
                self.skip = true;
            }
        }

        // Skip games without ELO
        // self.skip |= self.current.white_elo.is_none() || self.current.black_elo.is_none();

        self.frames.clear();
        self.frames
            .push(ImportFrame::new(self.game.position.clone()));

        Skip(self.skip)
    }

    fn san(&mut self, san: SanPlus) {
        if self.frames.is_empty() {
            self.frames
                .push(ImportFrame::new(self.game.position.clone()));
        }

        let is_mainline = self.frames.len() == 1;
        let frame = self.frames.last_mut().unwrap();
        let pre_move_position = frame.position.clone();

        let m = san.san.to_move(&frame.position).ok();
        if let Some(m) = m {
            if is_mainline && m.is_promotion() {
                let cur_material = get_material_count(frame.position.board());
                if cur_material.white < self.game.material_count.white {
                    self.game.material_count.white = cur_material.white;
                }
                if cur_material.black < self.game.material_count.black {
                    self.game.material_count.black = cur_material.black;
                }
            }
            self.game
                .moves
                .push(encode_move(&m, &frame.position).unwrap());
            frame.pre_move_positions.push(pre_move_position);
            frame.position.play_unchecked(&m);

            if is_mainline {
                self.game.position = frame.position.clone();
            }
        } else {
            self.skip = true;
        }
    }

    fn begin_variation(&mut self) -> Skip {
        if self.frames.is_empty() {
            self.frames
                .push(ImportFrame::new(self.game.position.clone()));
        }

        let parent = self.frames.last().unwrap();
        let variation_start = parent
            .pre_move_positions
            .last()
            .cloned()
            .unwrap_or_else(|| parent.position.clone());

        self.game.moves.push(VARIATION_START_MARKER);
        self.frames.push(ImportFrame::new(variation_start));
        Skip(false)
    }

    fn end_variation(&mut self) {
        self.game.moves.push(VARIATION_END_MARKER);
        if self.frames.len() > 1 {
            self.frames.pop();
        } else {
            self.skip = true;
        }

        if let Some(root) = self.frames.first() {
            self.game.position = root.position.clone();
        }
    }

    fn comment(&mut self, comment: pgn_reader::RawComment<'_>) {
        let comment = String::from_utf8_lossy(comment.as_bytes());
        encode_comment(comment.as_ref(), &mut self.game.moves);
    }

    fn nag(&mut self, nag: Nag) {
        encode_nag(&nag.to_string(), &mut self.game.moves);
    }

    fn end_game(&mut self) -> Self::Result {
        self.frames.clear();
        if self.skip {
            self.game = TempGame::default();
            None
        } else {
            Some(std::mem::take(&mut self.game))
        }
    }
}

/// One PGN stream for [`convert_pgn_sources`]: the name shown in progress and its reader.
pub(crate) type PgnSource = (Option<String>, Box<dyn std::io::Read + Send>);

/// What a PGN conversion reports while it runs.
pub(crate) enum ConvertEvent<'a> {
    /// `importing`, `indexing` or `finalizing`.
    Phase(&'static str),
    /// Every 1000 games: games imported so far, milliseconds since import began, current file.
    Progress(usize, u32, Option<&'a str>),
}

/// What a finished PGN conversion produced.
#[derive(Debug, Clone, Copy, Default)]
#[cfg_attr(not(feature = "db-pipeline"), allow(dead_code))]
pub(crate) struct ConvertSummary {
    pub imported_games: usize,
    pub game_count: i64,
    pub player_count: i64,
    pub event_count: i64,
    pub site_count: i64,
    pub import_time: Duration,
    pub index_time: Duration,
    pub finalize_time: Duration,
}

/// Opens a PGN file, decompressing `.bz2` and `.zst` on the fly.
pub(crate) fn open_pgn_file(file_path: &Path) -> Result<PgnSource, Error> {
    let name = file_path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned());
    let extension = file_path.extension();
    let file = File::open(file_path)?;
    let reader: Box<dyn std::io::Read + Send> = if extension == Some("bz2".as_ref()) {
        Box::new(bzip2::read::MultiBzDecoder::new(file))
    } else if extension == Some("zst".as_ref()) {
        Box::new(zstd::Decoder::new(file)?)
    } else {
        Box::new(file)
    };
    Ok((name, reader))
}

/// Replays the main line of a stored game and returns its number of plies, or an error if a move
/// is not legal where it was played. The database pipeline uses it to check stored games.
#[cfg(feature = "db-pipeline")]
pub(crate) fn replay_stored_moves(moves: &[u8], fen: Option<&str>) -> Result<usize, Error> {
    let mut position = match fen {
        Some(fen) => {
            let setup = Fen::from_ascii(fen.as_bytes())?.into_setup();
            let castling_mode = CastlingMode::detect(&setup);
            Chess::from_setup(setup, castling_mode)
                .or_else(PositionError::ignore_too_much_material)?
        }
        None => Chess::default(),
    };
    let mut plies = 0;
    for byte in iter_mainline_move_bytes(moves) {
        let played = decode_move(byte, &position)
            .ok_or_else(|| Error::InvalidRequest(format!("illegal move at ply {}", plies + 1)))?;
        position.play_unchecked(&played);
        plies += 1;
    }
    Ok(plies)
}

#[tauri::command]
#[specta::specta]
pub async fn convert_pgn(
    files: Vec<PathBuf>,
    db_path: PathBuf,
    timestamp: Option<i32>,
    app: tauri::AppHandle,
    title: String,
    description: Option<String>,
    state: tauri::State<'_, AppState>,
) -> Result<(), Error> {
    if files.is_empty() {
        return Ok(());
    }
    let source_bytes: u64 = files
        .iter()
        .filter_map(|file| file.metadata().ok().map(|metadata| metadata.len()))
        .sum();
    info!(
        "Starting PGN conversion: {} file(s), {} source bytes, target {:?}",
        files.len(),
        source_bytes,
        db_path
    );
    let sources = files.iter().map(|file| open_pgn_file(file));
    convert_pgn_sources(
        sources,
        &db_path,
        timestamp.map(|t| t as i64),
        &title,
        &description.unwrap_or_default(),
        &state,
        &mut |event| match event {
            ConvertEvent::Phase(phase) => {
                let _ = app.emit("convert_phase", phase);
            }
            ConvertEvent::Progress(games, elapsed, file) => {
                let _ = app.emit(
                    "convert_progress",
                    (games, elapsed, file.map(str::to_owned)),
                );
            }
        },
    )?;
    Ok(())
}

/// Imports PGN streams into `db_path`, creating it if it does not exist. A new database is
/// written to `<db_path>.partial` first and renamed only when complete. Works without Tauri, so
/// the database pipeline can run it from the console.
pub(crate) fn convert_pgn_sources(
    sources: impl IntoIterator<Item = Result<PgnSource, Error>>,
    db_path: &Path,
    timestamp: Option<i64>,
    title: &str,
    description: &str,
    state: &AppState,
    progress: &mut dyn FnMut(ConvertEvent),
) -> Result<ConvertSummary, Error> {
    let db_exists = db_path.exists();
    let working_path = if db_exists {
        invalidate_search_index(state, db_path)?;
        db_path.to_path_buf()
    } else {
        let partial_path = partial_database_path(db_path);
        let partial_key = partial_path.to_string_lossy().into_owned();
        state.connection_pool.remove(&partial_key);
        match remove_file(&partial_path) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
        partial_path
    };

    progress(ConvertEvent::Phase("importing"));
    let working_key = working_path.to_string_lossy().into_owned();
    let conversion_start = Instant::now();
    let mut summary = ConvertSummary::default();

    let conversion_result = (|| -> Result<(), Error> {
        let db = &mut get_db_or_create(
            state,
            &working_key,
            ConnectionOptions {
                enable_foreign_keys: false,
                busy_timeout: None,
                journal_mode: JournalMode::Off,
            },
        )?;

        if !db_exists {
            db.batch_execute(CREATE_TABLES_SQL)?;
            for (name, value) in [
                ("Version", DATABASE_VERSION),
                ("Title", title),
                ("Description", description),
            ] {
                insert_into(info::table)
                    .values((info::name.eq(name), info::value.eq(value)))
                    .execute(db)?;
            }
        }

        // An update of an account never brings back the games deleted from it.
        let timestamp = match timestamp {
            Some(since) if db_exists => last_deleted_game(db)?.max(Some(since)),
            other => other,
        };

        let start = Instant::now();
        let mut imported_games = 0usize;

        for source in sources {
            let (current_file_name, uncompressed) = source?;
            let mut importer = Importer::new(timestamp);
            let mut file_imported_games = 0usize;

            db.transaction::<_, diesel::result::Error, _>(|db| {
                for game in BufferedReader::new(uncompressed)
                    .into_iter(&mut importer)
                    .flatten()
                    .flatten()
                {
                    if (imported_games + file_imported_games).is_multiple_of(1000) {
                        let elapsed = start.elapsed().as_millis() as u32;
                        progress(ConvertEvent::Progress(
                            imported_games + file_imported_games,
                            elapsed,
                            current_file_name.as_deref(),
                        ));
                    }
                    game.insert_to_db(db)?;
                    file_imported_games += 1;
                }
                Ok(())
            })?;

            imported_games += file_imported_games;
        }

        summary.imported_games = imported_games;
        summary.import_time = conversion_start.elapsed();
        info!(
            "Imported {} games in {:?}",
            imported_games, summary.import_time
        );

        if !db_exists {
            progress(ConvertEvent::Phase("indexing"));
            let indexing_start = Instant::now();
            db.batch_execute(INDEXES_SQL)?;
            summary.index_time = indexing_start.elapsed();
            info!("Created database indexes in {:?}", summary.index_time);
        }

        progress(ConvertEvent::Phase("finalizing"));
        let finalizing_start = Instant::now();
        summary.game_count = games::table.count().get_result(db)?;
        summary.player_count = players::table.count().get_result(db)?;
        summary.event_count = events::table.count().get_result(db)?;
        summary.site_count = sites::table.count().get_result(db)?;

        for (name, value) in [
            ("GameCount", summary.game_count),
            ("PlayerCount", summary.player_count),
            ("EventCount", summary.event_count),
            ("SiteCount", summary.site_count),
        ] {
            insert_into(info::table)
                .values((info::name.eq(name), info::value.eq(value.to_string())))
                .on_conflict(info::name)
                .do_update()
                .set(info::value.eq(value.to_string()))
                .execute(db)?;
        }
        summary.finalize_time = finalizing_start.elapsed();
        info!("Finalized database metadata in {:?}", summary.finalize_time);

        Ok(())
    })();

    // Drop every pooled SQLite connection before renaming the completed file on Windows.
    state.connection_pool.remove(&working_key);
    if let Err(error) = conversion_result {
        if !db_exists {
            match remove_file(&working_path) {
                Ok(()) => {}
                Err(cleanup_error) if cleanup_error.kind() == std::io::ErrorKind::NotFound => {}
                Err(cleanup_error) => info!(
                    "Failed to remove incomplete database {:?}: {}",
                    working_path, cleanup_error
                ),
            }
        }
        return Err(error);
    }

    if !db_exists {
        std::fs::rename(&working_path, db_path)?;
    }

    info!(
        "Completed PGN conversion to {:?} in {:?}",
        db_path,
        conversion_start.elapsed()
    );

    Ok(summary)
}

pub fn generate_search_index(db_path: &Path, state: &AppState) -> Result<(), Error> {
    generate_search_index_cancellable(db_path, state, &|| false, &|_| {})
}

pub(super) fn generate_search_index_cancellable(
    db_path: &Path,
    state: &AppState,
    cancelled: &dyn Fn() -> bool,
    progress: &dyn Fn(u64),
) -> Result<(), Error> {
    clear_search_cache_for_db(state, db_path);
    let before = position_query::source_stamp(db_path)?;
    let connection =
        rusqlite::Connection::open_with_flags(db_path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    connection.busy_timeout(Duration::from_secs(2))?;
    let mut statement = connection.prepare(
        "SELECT ID, WhiteID, BlackID, Date, Result, Moves, FEN, PawnHome, WhiteMaterial,
         BlackMaterial, WhiteElo, BlackElo FROM Games ORDER BY ID",
    )?;
    let mut rows = statement.query([])?;
    let mut writer =
        search_index::SearchIndexWriter::with_source(&get_index_path(db_path), &before)?;
    let mut batch = SearchIndex::with_capacity(search_index::INDEX_BATCH_SIZE);
    let mut batch_bytes = 0usize;
    let mut loaded = 0u64;
    while let Some(row) = rows.next()? {
        if cancelled() {
            return Err(Error::SearchCancelled);
        }
        let entry = SearchGameEntry::from_game_data(
            row.get(0)?,
            row.get(1)?,
            row.get(2)?,
            row.get(3)?,
            row.get(4)?,
            row.get(5)?,
            row.get(6)?,
            row.get(7)?,
            row.get(8)?,
            row.get(9)?,
            row.get(10)?,
            row.get(11)?,
        );
        // Bound individual records as well as the number of records in a block.
        if entry.moves.len() > 16 * 1024 * 1024 {
            return Err(
                std::io::Error::other("Game exceeds search index record limit (16 MiB)").into(),
            );
        }
        batch_bytes += entry.moves.len()
            + entry.fen.as_ref().map_or(0, String::len)
            + entry.date.as_ref().map_or(0, String::len)
            + 64;
        batch.push(entry);
        loaded += 1;
        if batch.entries.len() == search_index::INDEX_BATCH_SIZE || batch_bytes >= 8 * 1024 * 1024 {
            writer.write_batch(&batch)?;
            batch.entries.clear();
            batch_bytes = 0;
            progress(loaded);
        }
    }
    if !batch.entries.is_empty() {
        writer.write_batch(&batch)?;
    }
    if cancelled() {
        return Err(Error::SearchCancelled);
    }
    if before != position_query::source_stamp(db_path)? {
        return Err(std::io::Error::other("Database changed during indexing; retry").into());
    }
    writer.finish()?;
    progress(loaded);
    info!("Search index built in bounded blocks; games={loaded}");
    Ok(())
}

#[derive(Serialize, Type)]
pub struct DatabaseInfo {
    title: String,
    description: String,
    player_count: i32,
    event_count: i32,
    game_count: i32,
    storage_size: u64,
    filename: String,
    indexed: bool,
}

#[derive(QueryableByName, Debug, Serialize)]
struct IndexInfo {
    #[diesel(sql_type = Text, column_name = "name")]
    _name: String,
}

fn check_index_exists(conn: &mut SqliteConnection) -> Result<bool, Error> {
    let query = sql_query("SELECT name FROM pragma_index_list('Games');");
    let indexes: Vec<IndexInfo> = query.load(conn)?;
    const REQUIRED_INDEXES: [&str; 8] = [
        "games_date_idx",
        "games_white_idx",
        "games_black_idx",
        "games_event_idx",
        "games_result_idx",
        "games_white_elo_idx",
        "games_black_elo_idx",
        "games_plycount_idx",
    ];

    Ok(REQUIRED_INDEXES.iter().all(|required| {
        indexes
            .iter()
            .any(|index| index._name.as_str() == *required)
    }))
}

#[tauri::command]
#[specta::specta]
pub async fn get_db_info(
    file: PathBuf,
    state: tauri::State<'_, AppState>,
) -> Result<DatabaseInfo, Error> {
    info!("get_db_info {:?}", file);

    let path = file;

    let db = &mut get_db_or_create(&state, path.to_str().unwrap(), ConnectionOptions::default())?;

    let info_records: Vec<Info> = info::table.load(db)?;

    let get_info_value = |key: &str| -> Option<String> {
        info_records
            .iter()
            .find(|i| i.name == key)
            .and_then(|i| i.value.clone())
    };

    let title = get_info_value("Title").unwrap_or_else(|| "Untitled".to_string());
    let description = get_info_value("Description").unwrap_or_default();
    let player_count = get_info_value("PlayerCount")
        .and_then(|v| v.parse::<i32>().ok())
        .unwrap_or(0);
    let game_count = get_info_value("GameCount")
        .and_then(|v| v.parse::<i32>().ok())
        .unwrap_or(0);
    let event_count = get_info_value("EventCount")
        .and_then(|v| v.parse::<i32>().ok())
        .unwrap_or(0);

    let storage_size = path.metadata()?.len();
    let filename = path.file_name().expect("get filename").to_string_lossy();

    let is_indexed = check_index_exists(db)?;
    Ok(DatabaseInfo {
        title,
        description,
        player_count,
        game_count,
        event_count,
        storage_size,
        filename: filename.to_string(),
        indexed: is_indexed,
    })
}

#[tauri::command]
#[specta::specta]
pub async fn create_indexes(file: PathBuf, state: tauri::State<'_, AppState>) -> Result<(), Error> {
    let db = &mut get_db_or_create(&state, file.to_str().unwrap(), ConnectionOptions::default())?;

    db.batch_execute(INDEXES_SQL)?;
    mark_search_index_current(&file)?;

    Ok(())
}

#[tauri::command]
#[specta::specta]
pub async fn delete_indexes(file: PathBuf, state: tauri::State<'_, AppState>) -> Result<(), Error> {
    let db = &mut get_db_or_create(&state, file.to_str().unwrap(), ConnectionOptions::default())?;

    db.batch_execute(DELETE_INDEXES_SQL)?;
    mark_search_index_current(&file)?;

    Ok(())
}

#[tauri::command]
#[specta::specta]
pub async fn edit_db_info(
    file: PathBuf,
    title: Option<String>,
    description: Option<String>,
    state: tauri::State<'_, AppState>,
) -> Result<(), Error> {
    let db = &mut get_db_or_create(&state, file.to_str().unwrap(), ConnectionOptions::default())?;

    if let Some(title) = title {
        diesel::insert_into(info::table)
            .values((info::name.eq("Title"), info::value.eq(title.clone())))
            .on_conflict(info::name)
            .do_update()
            .set(info::value.eq(title))
            .execute(db)?;
    }

    if let Some(description) = description {
        diesel::insert_into(info::table)
            .values((
                info::name.eq("Description"),
                info::value.eq(description.clone()),
            ))
            .on_conflict(info::name)
            .do_update()
            .set(info::value.eq(description))
            .execute(db)?;
    }

    mark_search_index_current(&file)?;

    Ok(())
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Hash, Type)]
pub enum Sides {
    BlackWhite,
    WhiteBlack,
    Any,
}

#[derive(Debug, Default, Clone, Serialize, Deserialize, PartialEq, Eq, Hash, Type)]
pub enum GameSort {
    #[default]
    #[serde(rename = "id")]
    Id,
    #[serde(rename = "date")]
    Date,
    #[serde(rename = "whiteElo")]
    WhiteElo,
    #[serde(rename = "blackElo")]
    BlackElo,
    #[serde(rename = "ply_count")]
    PlyCount,
}

#[derive(Default, Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Hash, Type)]
pub enum SortDirection {
    #[serde(rename = "asc")]
    Asc,
    #[default]
    #[serde(rename = "desc")]
    Desc,
}

#[derive(Default, Debug, Clone, Deserialize, PartialEq, Eq, Hash, Type)]
#[serde(rename_all = "camelCase")]
pub struct QueryOptions<SortT> {
    pub skip_count: bool,
    #[specta(optional)]
    pub page: Option<i32>,
    #[specta(optional)]
    pub page_size: Option<i32>,
    pub sort: SortT,
    pub direction: SortDirection,
}

/// Leaves out the games where both players are weak, judging each player by the best rating they
/// have in any game of the database (a player rated 100 in one game and 2300 in another counts as
/// 2300). Games between a strong and a weak player stay: they show how mistakes are punished.
#[derive(Debug, Clone, Default, Deserialize, PartialEq, Eq, Hash, Type)]
pub struct WeakGamesFilter {
    /// A player whose best known rating is below this is weak.
    #[specta(optional)]
    pub below: Option<i32>,
    /// Players with no rating in any game also count as weak.
    #[serde(default)]
    pub unrated: bool,
}

#[derive(Debug, Clone, Default, Deserialize, PartialEq, Eq, Hash, Type)]
pub struct GameQuery {
    #[specta(optional)]
    pub weak_games: Option<WeakGamesFilter>,
    #[specta(optional)]
    pub options: Option<QueryOptions<GameSort>>,
    #[specta(optional)]
    pub player1: Option<i32>,
    #[specta(optional)]
    pub player2: Option<i32>,
    // Position-query filter for a player with either color. Regular database queries keep using `sides`.
    #[specta(optional)]
    pub any_player: Option<i32>,
    #[specta(optional)]
    pub game_id: Option<i32>,
    #[specta(optional)]
    pub after_game_id: Option<i32>,
    #[specta(optional)]
    pub tournament_id: Option<i32>,
    #[specta(optional)]
    pub start_date: Option<String>,
    #[specta(optional)]
    pub end_date: Option<String>,
    #[specta(optional)]
    pub range1: Option<(i32, i32)>,
    #[specta(optional)]
    pub range2: Option<(i32, i32)>,
    #[specta(optional)]
    pub sides: Option<Sides>,
    #[specta(optional)]
    pub outcome: Option<String>,
    #[specta(optional)]
    pub position: Option<PositionQueryJs>,
    #[specta(optional)]
    pub wanted_result: Option<String>,
}

#[cfg(test)]
impl GameQuery {
    pub fn new() -> Self {
        Self::default()
    }
    pub fn position(mut self, position: PositionQueryJs) -> Self {
        self.position = Some(position);
        self
    }
}

#[derive(Debug, Clone, Serialize, Type)]
pub struct QueryResponse<T> {
    pub data: T,
    pub count: Option<i32>,
}

#[tauri::command]
#[specta::specta]
pub async fn get_games(
    file: PathBuf,
    query: GameQuery,
    state: tauri::State<'_, AppState>,
) -> Result<QueryResponse<Vec<NormalizedGame>>, Error> {
    let db = &mut get_db_or_create(&state, file.to_str().unwrap(), ConnectionOptions::default())?;

    let mut count: Option<i64> = None;
    let query_options = query.options.unwrap_or_default();

    let (white_players, black_players) = diesel::alias!(players as white, players as black);
    let mut sql_query = games::table
        .inner_join(white_players.on(games::white_id.eq(white_players.field(players::id))))
        .inner_join(black_players.on(games::black_id.eq(black_players.field(players::id))))
        .inner_join(events::table.on(games::event_id.eq(events::id)))
        .inner_join(sites::table.on(games::site_id.eq(sites::id)))
        .into_boxed();
    let mut count_query = games::table.into_boxed();

    if let Some(game_id) = query.game_id {
        sql_query = sql_query.filter(games::id.eq(game_id));
        count_query = count_query.filter(games::id.eq(game_id));
    }
    if let Some(after_game_id) = query.after_game_id {
        sql_query = sql_query.filter(games::id.gt(after_game_id));
        count_query = count_query.filter(games::id.gt(after_game_id));
    }

    // if let Some(speed) = query.speed {
    //     sql_query = sql_query.filter(games::speed.eq(speed as i32));
    //     count_query = count_query.filter(games::speed.eq(speed as i32));
    // }

    if let Some(outcome) = query.outcome {
        sql_query = sql_query.filter(games::result.eq(outcome.clone()));
        count_query = count_query.filter(games::result.eq(outcome));
    }

    if let Some(start_date) = query.start_date {
        sql_query = sql_query.filter(games::date.ge(start_date.clone()));
        count_query = count_query.filter(games::date.ge(start_date));
    }

    if let Some(end_date) = query.end_date {
        sql_query = sql_query.filter(games::date.le(end_date.clone()));
        count_query = count_query.filter(games::date.le(end_date));
    }

    if let Some(tournament_id) = query.tournament_id {
        sql_query = sql_query.filter(games::event_id.eq(tournament_id));
        count_query = count_query.filter(games::event_id.eq(tournament_id));
    }

    if let Some(limit) = query_options.page_size {
        sql_query = sql_query.limit(limit as i64);
    }

    if let Some(page) = query_options.page {
        sql_query = sql_query.offset(((page - 1) * query_options.page_size.unwrap_or(10)) as i64);
    }

    match query.sides {
        Some(Sides::BlackWhite) => {
            if let Some(player1) = query.player1 {
                sql_query = sql_query.filter(games::black_id.eq(player1));
                count_query = count_query.filter(games::black_id.eq(player1));
            }
            if let Some(player2) = query.player2 {
                sql_query = sql_query.filter(games::white_id.eq(player2));
                count_query = count_query.filter(games::white_id.eq(player2));
            }

            if let Some(range1) = query.range1 {
                sql_query = sql_query.filter(games::black_elo.between(range1.0, range1.1));
                count_query = count_query.filter(games::black_elo.between(range1.0, range1.1));
            }

            if let Some(range2) = query.range2 {
                sql_query = sql_query.filter(games::white_elo.between(range2.0, range2.1));
                count_query = count_query.filter(games::white_elo.between(range2.0, range2.1));
            }
        }
        Some(Sides::WhiteBlack) => {
            if let Some(player1) = query.player1 {
                sql_query = sql_query.filter(games::white_id.eq(player1));
                count_query = count_query.filter(games::white_id.eq(player1));
            }
            if let Some(player2) = query.player2 {
                sql_query = sql_query.filter(games::black_id.eq(player2));
                count_query = count_query.filter(games::black_id.eq(player2));
            }

            if let Some(range1) = query.range1 {
                sql_query = sql_query.filter(games::white_elo.between(range1.0, range1.1));
                count_query = count_query.filter(games::white_elo.between(range1.0, range1.1));
            }

            if let Some(range2) = query.range2 {
                sql_query = sql_query.filter(games::black_elo.between(range2.0, range2.1));
                count_query = count_query.filter(games::black_elo.between(range2.0, range2.1));
            }
        }
        Some(Sides::Any) => {
            if let Some(player1) = query.player1 {
                sql_query =
                    sql_query.filter(games::white_id.eq(player1).or(games::black_id.eq(player1)));
                count_query =
                    count_query.filter(games::white_id.eq(player1).or(games::black_id.eq(player1)));
            }
            if let Some(player2) = query.player2 {
                sql_query =
                    sql_query.filter(games::white_id.eq(player2).or(games::black_id.eq(player2)));
                count_query =
                    count_query.filter(games::white_id.eq(player2).or(games::black_id.eq(player2)));
            }

            if let (Some(range1), Some(range2)) = (query.range1, query.range2) {
                sql_query = sql_query.filter(
                    games::white_elo
                        .between(range1.0, range1.1)
                        .or(games::black_elo.between(range1.0, range1.1))
                        .or(games::white_elo
                            .between(range2.0, range2.1)
                            .or(games::black_elo.between(range2.0, range2.1))),
                );
                count_query = count_query.filter(
                    games::white_elo
                        .between(range1.0, range1.1)
                        .or(games::black_elo.between(range1.0, range1.1))
                        .or(games::white_elo
                            .between(range2.0, range2.1)
                            .or(games::black_elo.between(range2.0, range2.1))),
                );
            } else {
                if let Some(range1) = query.range1 {
                    sql_query = sql_query.filter(
                        games::white_elo
                            .between(range1.0, range1.1)
                            .or(games::black_elo.between(range1.0, range1.1)),
                    );
                    count_query = count_query.filter(
                        games::white_elo
                            .between(range1.0, range1.1)
                            .or(games::black_elo.between(range1.0, range1.1)),
                    );
                }

                if let Some(range2) = query.range2 {
                    sql_query = sql_query.filter(
                        games::white_elo
                            .between(range2.0, range2.1)
                            .or(games::black_elo.between(range2.0, range2.1)),
                    );
                    count_query = count_query.filter(
                        games::white_elo
                            .between(range2.0, range2.1)
                            .or(games::black_elo.between(range2.0, range2.1)),
                    );
                }
            }
        }
        None => {}
    }

    sql_query = match query_options.sort {
        GameSort::Id => match query_options.direction {
            SortDirection::Asc => sql_query.order(games::id.asc()),
            SortDirection::Desc => sql_query.order(games::id.desc()),
        },
        GameSort::Date => match query_options.direction {
            SortDirection::Asc => sql_query.order((games::date.asc(), games::time.asc())),
            SortDirection::Desc => sql_query.order((games::date.desc(), games::time.desc())),
        },
        GameSort::WhiteElo => match query_options.direction {
            SortDirection::Asc => sql_query.order(games::white_elo.asc()),
            SortDirection::Desc => sql_query.order(games::white_elo.desc()),
        },
        GameSort::BlackElo => match query_options.direction {
            SortDirection::Asc => sql_query.order(games::black_elo.asc()),
            SortDirection::Desc => sql_query.order(games::black_elo.desc()),
        },
        GameSort::PlyCount => match query_options.direction {
            SortDirection::Asc => sql_query.order(games::ply_count.asc()),
            SortDirection::Desc => sql_query.order(games::ply_count.desc()),
        },
    };

    if !query_options.skip_count {
        count = Some(
            count_query
                .select(diesel::dsl::count(games::id))
                .first(db)?,
        );
    }

    // println!(
    //     "{:?}\n",
    //     diesel::debug_query::<diesel::sqlite::Sqlite, _>(&sql_query)
    // );

    let games: Vec<(Game, Player, Player, Event, Site)> = sql_query.load(db)?;
    let normalized_games = normalize_games(games);

    Ok(QueryResponse {
        data: normalized_games,
        count: count.map(|c| c as i32),
    })
}

#[tauri::command]
#[specta::specta]
pub async fn get_game_metadata(
    file: PathBuf,
    query: GameQuery,
    state: tauri::State<'_, AppState>,
) -> Result<QueryResponse<Vec<GameMetadata>>, Error> {
    let db = &mut get_db_or_create(&state, file.to_str().unwrap(), ConnectionOptions::default())?;
    let mut count: Option<i64> = None;
    let query_options = query.options.unwrap_or_default();

    let (white_players, black_players) = diesel::alias!(players as white, players as black);
    let mut sql_query = games::table
        .inner_join(white_players.on(games::white_id.eq(white_players.field(players::id))))
        .inner_join(black_players.on(games::black_id.eq(black_players.field(players::id))))
        .inner_join(events::table.on(games::event_id.eq(events::id)))
        .inner_join(sites::table.on(games::site_id.eq(sites::id)))
        .into_boxed();
    let mut count_query = games::table.into_boxed();

    if let Some(game_id) = query.game_id {
        sql_query = sql_query.filter(games::id.eq(game_id));
        count_query = count_query.filter(games::id.eq(game_id));
    }
    if let Some(after_game_id) = query.after_game_id {
        sql_query = sql_query.filter(games::id.gt(after_game_id));
        count_query = count_query.filter(games::id.gt(after_game_id));
    }
    if let Some(outcome) = query.outcome {
        sql_query = sql_query.filter(games::result.eq(outcome.clone()));
        count_query = count_query.filter(games::result.eq(outcome));
    }
    if let Some(start_date) = query.start_date {
        sql_query = sql_query.filter(games::date.ge(start_date.clone()));
        count_query = count_query.filter(games::date.ge(start_date));
    }
    if let Some(end_date) = query.end_date {
        sql_query = sql_query.filter(games::date.le(end_date.clone()));
        count_query = count_query.filter(games::date.le(end_date));
    }
    if let Some(tournament_id) = query.tournament_id {
        sql_query = sql_query.filter(games::event_id.eq(tournament_id));
        count_query = count_query.filter(games::event_id.eq(tournament_id));
    }
    if let Some(limit) = query_options.page_size {
        sql_query = sql_query.limit(limit as i64);
    }
    if let Some(page) = query_options.page {
        sql_query = sql_query.offset(((page - 1) * query_options.page_size.unwrap_or(10)) as i64);
    }

    match query.sides {
        Some(Sides::BlackWhite) => {
            if let Some(player1) = query.player1 {
                sql_query = sql_query.filter(games::black_id.eq(player1));
                count_query = count_query.filter(games::black_id.eq(player1));
            }
            if let Some(player2) = query.player2 {
                sql_query = sql_query.filter(games::white_id.eq(player2));
                count_query = count_query.filter(games::white_id.eq(player2));
            }
            if let Some(range1) = query.range1 {
                sql_query = sql_query.filter(games::black_elo.between(range1.0, range1.1));
                count_query = count_query.filter(games::black_elo.between(range1.0, range1.1));
            }
            if let Some(range2) = query.range2 {
                sql_query = sql_query.filter(games::white_elo.between(range2.0, range2.1));
                count_query = count_query.filter(games::white_elo.between(range2.0, range2.1));
            }
        }
        Some(Sides::WhiteBlack) => {
            if let Some(player1) = query.player1 {
                sql_query = sql_query.filter(games::white_id.eq(player1));
                count_query = count_query.filter(games::white_id.eq(player1));
            }
            if let Some(player2) = query.player2 {
                sql_query = sql_query.filter(games::black_id.eq(player2));
                count_query = count_query.filter(games::black_id.eq(player2));
            }
            if let Some(range1) = query.range1 {
                sql_query = sql_query.filter(games::white_elo.between(range1.0, range1.1));
                count_query = count_query.filter(games::white_elo.between(range1.0, range1.1));
            }
            if let Some(range2) = query.range2 {
                sql_query = sql_query.filter(games::black_elo.between(range2.0, range2.1));
                count_query = count_query.filter(games::black_elo.between(range2.0, range2.1));
            }
        }
        Some(Sides::Any) => {
            if let Some(player1) = query.player1 {
                sql_query =
                    sql_query.filter(games::white_id.eq(player1).or(games::black_id.eq(player1)));
                count_query =
                    count_query.filter(games::white_id.eq(player1).or(games::black_id.eq(player1)));
            }
            if let Some(player2) = query.player2 {
                sql_query =
                    sql_query.filter(games::white_id.eq(player2).or(games::black_id.eq(player2)));
                count_query =
                    count_query.filter(games::white_id.eq(player2).or(games::black_id.eq(player2)));
            }
            if let (Some(range1), Some(range2)) = (query.range1, query.range2) {
                let ranges = games::white_elo
                    .between(range1.0, range1.1)
                    .or(games::black_elo.between(range1.0, range1.1))
                    .or(games::white_elo.between(range2.0, range2.1))
                    .or(games::black_elo.between(range2.0, range2.1));
                sql_query = sql_query.filter(ranges);
                count_query = count_query.filter(
                    games::white_elo
                        .between(range1.0, range1.1)
                        .or(games::black_elo.between(range1.0, range1.1))
                        .or(games::white_elo.between(range2.0, range2.1))
                        .or(games::black_elo.between(range2.0, range2.1)),
                );
            } else {
                if let Some(range1) = query.range1 {
                    sql_query = sql_query.filter(
                        games::white_elo
                            .between(range1.0, range1.1)
                            .or(games::black_elo.between(range1.0, range1.1)),
                    );
                    count_query = count_query.filter(
                        games::white_elo
                            .between(range1.0, range1.1)
                            .or(games::black_elo.between(range1.0, range1.1)),
                    );
                }
                if let Some(range2) = query.range2 {
                    sql_query = sql_query.filter(
                        games::white_elo
                            .between(range2.0, range2.1)
                            .or(games::black_elo.between(range2.0, range2.1)),
                    );
                    count_query = count_query.filter(
                        games::white_elo
                            .between(range2.0, range2.1)
                            .or(games::black_elo.between(range2.0, range2.1)),
                    );
                }
            }
        }
        None => {}
    }

    sql_query = match query_options.sort {
        GameSort::Id => match query_options.direction {
            SortDirection::Asc => sql_query.order(games::id.asc()),
            SortDirection::Desc => sql_query.order(games::id.desc()),
        },
        GameSort::Date => match query_options.direction {
            SortDirection::Asc => sql_query.order((games::date.asc(), games::time.asc())),
            SortDirection::Desc => sql_query.order((games::date.desc(), games::time.desc())),
        },
        GameSort::WhiteElo => match query_options.direction {
            SortDirection::Asc => sql_query.order(games::white_elo.asc()),
            SortDirection::Desc => sql_query.order(games::white_elo.desc()),
        },
        GameSort::BlackElo => match query_options.direction {
            SortDirection::Asc => sql_query.order(games::black_elo.asc()),
            SortDirection::Desc => sql_query.order(games::black_elo.desc()),
        },
        GameSort::PlyCount => match query_options.direction {
            SortDirection::Asc => sql_query.order(games::ply_count.asc()),
            SortDirection::Desc => sql_query.order(games::ply_count.desc()),
        },
    };

    if !query_options.skip_count {
        count = Some(
            count_query
                .select(diesel::dsl::count(games::id))
                .first(db)?,
        );
    }

    type MetadataCore = (
        i32,
        i32,
        i32,
        Option<String>,
        Option<String>,
        Option<String>,
        i32,
        Option<i32>,
        i32,
        Option<i32>,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<i32>,
        Option<String>,
    );
    type MetadataRow = (
        MetadataCore,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
        Vec<u8>,
    );
    let rows: Vec<MetadataRow> = sql_query
        .select((
            (
                games::id,
                games::event_id,
                games::site_id,
                games::date,
                games::time,
                games::round,
                games::white_id,
                games::white_elo,
                games::black_id,
                games::black_elo,
                games::result,
                games::time_control,
                games::eco,
                games::ply_count,
                games::fen,
            ),
            white_players.field(players::name),
            black_players.field(players::name),
            events::name,
            sites::name,
            // Only to name the opening: the encoded moves are read, not decoded into a PGN.
            games::moves,
        ))
        .load(db)?;

    let data = rows
        .into_iter()
        .map(|(core, white, black, event, site, moves)| {
            let (
                id,
                event_id,
                site_id,
                date,
                time,
                round,
                white_id,
                white_elo,
                black_id,
                black_elo,
                result,
                time_control,
                eco,
                ply_count,
                fen,
            ) = core;
            let start = fen
                .as_deref()
                .and_then(|fen| Fen::from_ascii(fen.as_bytes()).ok())
                .unwrap_or_default();
            let opening = opening_from_encoded_moves(&moves, &start);
            GameMetadata {
                id,
                fen: fen.unwrap_or_else(|| Fen::default().to_string()),
                event: event.unwrap_or_default(),
                event_id,
                site: site.unwrap_or_default(),
                site_id,
                date,
                time,
                round,
                white: white.unwrap_or_default(),
                white_id,
                white_elo,
                black: black.unwrap_or_default(),
                black_id,
                black_elo,
                result: Outcome::from_str(result.as_deref().unwrap_or_default())
                    .unwrap_or_default(),
                opening,
                time_control,
                eco,
                ply_count,
            }
        })
        .collect();

    Ok(QueryResponse {
        data,
        count: count.map(|value| value as i32),
    })
}

fn normalize_games(games: Vec<(Game, Player, Player, Event, Site)>) -> Vec<NormalizedGame> {
    games
        .into_iter()
        .map(|(game, white, black, event, site)| {
            let fen: Fen = game
                .fen
                .map(|f| Fen::from_ascii(f.as_bytes()).unwrap())
                .unwrap_or_default();
            let opening = opening_from_encoded_moves(&game.moves, &fen);
            let game_result = game.result.clone().unwrap_or_default();
            let result_token = if game_result.is_empty() {
                "*".to_string()
            } else {
                game_result.clone()
            };

            NormalizedGame {
                id: game.id,
                event: event.name.unwrap_or_default(),
                event_id: event.id,
                site: site.name.unwrap_or_default(),
                site_id: site.id,
                date: game.date,
                time: game.time,
                round: game.round,
                white: white.name.unwrap_or_default(),
                white_id: game.white_id,
                white_elo: game.white_elo,
                black: black.name.unwrap_or_default(),
                black_id: game.black_id,
                black_elo: game.black_elo,
                result: Outcome::from_str(&game_result).unwrap_or_default(),
                time_control: game.time_control,
                eco: game.eco,
                opening,
                ply_count: game.ply_count,
                fen: fen.to_string(),
                moves: {
                    let movetext = decode_game_to_movetext(&game.moves, fen).unwrap_or_default();
                    if movetext.is_empty() {
                        result_token
                    } else {
                        format!("{} {}", movetext, result_token)
                    }
                },
            }
        })
        .collect()
}

fn opening_from_encoded_moves(moves: &[u8], initial_fen: &Fen) -> Option<String> {
    let mut chess =
        Chess::from_setup(initial_fen.clone().into_setup(), CastlingMode::Chess960).ok()?;
    let mut opening = None;
    for byte in iter_mainline_move_bytes(moves).take(55) {
        let Some(next) = decode_move(byte, &chess) else {
            break;
        };
        chess.play_unchecked(&next);
        if let Ok(name) = get_opening_from_setup(chess.clone().into_setup(EnPassantMode::Legal)) {
            opening = Some(name);
        }
    }
    opening
}

#[derive(Debug, Clone, Deserialize, Type)]
pub struct PlayerQuery {
    pub options: QueryOptions<PlayerSort>,
    #[specta(optional)]
    pub name: Option<String>,
    #[specta(optional)]
    pub range: Option<(i32, i32)>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub enum PlayerSort {
    #[serde(rename = "id")]
    Id,
    #[serde(rename = "name")]
    Name,
    #[serde(rename = "elo")]
    Elo,
    #[serde(rename = "games")]
    Games,
}

#[tauri::command]
#[specta::specta]
pub async fn get_player(
    file: PathBuf,
    id: i32,
    state: tauri::State<'_, AppState>,
) -> Result<Option<Player>, Error> {
    let db = &mut get_db_or_create(&state, file.to_str().unwrap(), ConnectionOptions::default())?;
    let player = players::table
        .filter(players::id.eq(id))
        .first::<Player>(db)
        .optional()?;
    Ok(player)
}

#[tauri::command]
#[specta::specta]
pub async fn get_players(
    file: PathBuf,
    query: PlayerQuery,
    state: tauri::State<'_, AppState>,
) -> Result<QueryResponse<Vec<Player>>, Error> {
    let db = &mut get_db_or_create(&state, file.to_str().unwrap(), ConnectionOptions::default())?;
    let mut count: Option<i64> = None;

    let mut sql_query = players::table.into_boxed();
    let mut count_query = players::table.into_boxed();
    sql_query = sql_query.filter(players::name.is_not("Unknown"));
    count_query = count_query.filter(players::name.is_not("Unknown"));

    // Every token of the search must appear in the name, in any order and ignoring accents.
    // Players without games are left out of searches.
    let tokens = query
        .name
        .as_deref()
        .map(player_search::search_tokens)
        .unwrap_or_default();
    if !tokens.is_empty() {
        for token in &tokens {
            sql_query = sql_query.filter(player_search::name_contains(token));
            count_query = count_query.filter(player_search::name_contains(token));
        }
        sql_query = sql_query.filter(player_search::has_games());
        count_query = count_query.filter(player_search::has_games());
    }

    if let Some(range) = query.range {
        sql_query = sql_query.filter(players::elo.between(range.0, range.1));
        count_query = count_query.filter(players::elo.between(range.0, range.1));
    }

    if !query.options.skip_count {
        count = Some(count_query.count().get_result(db)?);
    }

    if let Some(limit) = query.options.page_size {
        sql_query = sql_query.limit(limit as i64);
    }

    if let Some(page) = query.options.page {
        sql_query = sql_query.offset(((page - 1) * query.options.page_size.unwrap_or(10)) as i64);
    }

    sql_query = match query.options.sort {
        PlayerSort::Id => match query.options.direction {
            SortDirection::Asc => sql_query.order(players::id.asc()),
            SortDirection::Desc => sql_query.order(players::id.desc()),
        },
        PlayerSort::Name => match query.options.direction {
            SortDirection::Asc => sql_query.order(players::name.asc()),
            SortDirection::Desc => sql_query.order(players::name.desc()),
        },
        PlayerSort::Elo => match query.options.direction {
            SortDirection::Asc => sql_query.order(players::elo.asc()),
            SortDirection::Desc => sql_query.order(players::elo.desc()),
        },
        PlayerSort::Games => match query.options.direction {
            SortDirection::Asc => sql_query.order((player_search::game_count().asc(), players::id)),
            SortDirection::Desc => {
                sql_query.order((player_search::game_count().desc(), players::id))
            }
        },
    };

    let players = sql_query.load::<Player>(db)?;

    Ok(QueryResponse {
        data: players,
        count: count.map(|c| c as i32),
    })
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub enum TournamentSort {
    #[serde(rename = "id")]
    Id,
    #[serde(rename = "name")]
    Name,
}

#[derive(Debug, Clone, Deserialize, Type)]
pub struct TournamentQuery {
    pub options: QueryOptions<TournamentSort>,
    pub name: Option<String>,
}

#[tauri::command]
#[specta::specta]
pub async fn get_tournaments(
    file: PathBuf,
    query: TournamentQuery,
    state: tauri::State<'_, AppState>,
) -> Result<QueryResponse<Vec<Event>>, Error> {
    let db = &mut get_db_or_create(&state, file.to_str().unwrap(), ConnectionOptions::default())?;
    let mut count: Option<i64> = None;

    let mut sql_query = events::table.into_boxed();
    let mut count_query = events::table.into_boxed();
    sql_query = sql_query.filter(events::name.is_not("Unknown").and(events::name.is_not("")));
    count_query = count_query.filter(events::name.is_not("Unknown").and(events::name.is_not("")));

    if let Some(name) = query.name {
        sql_query = sql_query.filter(events::name.like(format!("%{}%", name)));
        count_query = count_query.filter(events::name.like(format!("%{}%", name)));
    }

    if !query.options.skip_count {
        count = Some(count_query.count().get_result(db)?);
    }

    if let Some(limit) = query.options.page_size {
        sql_query = sql_query.limit(limit as i64);
    }

    if let Some(page) = query.options.page {
        sql_query = sql_query.offset(((page - 1) * query.options.page_size.unwrap_or(10)) as i64);
    }

    sql_query = match query.options.sort {
        TournamentSort::Id => match query.options.direction {
            SortDirection::Asc => sql_query.order(events::id.asc()),
            SortDirection::Desc => sql_query.order(events::id.desc()),
        },
        TournamentSort::Name => match query.options.direction {
            SortDirection::Asc => sql_query.order(events::name.asc()),
            SortDirection::Desc => sql_query.order(events::name.desc()),
        },
    };

    let events = sql_query.load::<Event>(db)?;

    Ok(QueryResponse {
        data: events,
        count: count.map(|c| c as i32),
    })
}

#[derive(Serialize, Debug, Clone, Type, tauri_specta::Event)]
pub struct DatabaseProgress {
    pub id: String,
    pub progress: f64,
}

#[tauri::command]
#[specta::specta]
pub async fn delete_database(
    file: PathBuf,
    state: tauri::State<'_, AppState>,
) -> Result<(), Error> {
    forget_database(&state, &file)?;
    remove_file(&file)?;
    Ok(())
}

fn delete_orphaned_data(db: &mut SqliteConnection) -> Result<(), Error> {
    db.batch_execute(
        "
        DELETE FROM Players WHERE ID != 0 AND ID NOT IN (
            SELECT WhiteID FROM Games UNION SELECT BlackID FROM Games
        );
        DELETE FROM Events WHERE ID != 0 AND ID NOT IN (
            SELECT EventID FROM Games
        );
        DELETE FROM Sites WHERE ID != 0 AND ID NOT IN (
            SELECT SiteID FROM Games
        );
        ",
    )?;

    let player_count: i64 = players::table.count().get_result(db)?;
    update_info_count(db, "PlayerCount", player_count)?;

    let event_count: i64 = events::table.count().get_result(db)?;
    update_info_count(db, "EventCount", event_count)?;

    let site_count: i64 = sites::table.count().get_result(db)?;
    update_info_count(db, "SiteCount", site_count)?;

    Ok(())
}

#[tauri::command]
#[specta::specta]
/// Returns how many games were removed.
pub async fn delete_duplicated_games(
    file: PathBuf,
    state: tauri::State<'_, AppState>,
) -> Result<u32, Error> {
    invalidate_search_index(&state, &file)?;
    let db = &mut get_db_or_create(&state, file.to_str().unwrap(), ConnectionOptions::default())?;
    let before: i64 = games::table.count().get_result(db)?;

    db.batch_execute(
        "
        DELETE FROM Games
        WHERE ID IN (
            SELECT ID
            FROM (
                SELECT ID,
                    ROW_NUMBER() OVER (PARTITION BY EventID, SiteID, Round, WhiteID, BlackID, Moves, Date, UTCTime ORDER BY ID) AS RowNum
                FROM Games
            ) AS Subquery
            WHERE RowNum > 1
        );
        ",
    )?;

    let game_count: i64 = games::table.count().get_result(db)?;
    update_info_count(db, "GameCount", game_count)?;
    delete_orphaned_data(db)?;

    Ok(u32::try_from(before.saturating_sub(game_count)).unwrap_or(u32::MAX))
}

#[tauri::command]
#[specta::specta]
/// Returns how many games were removed.
pub async fn delete_empty_games(
    file: PathBuf,
    state: tauri::State<'_, AppState>,
) -> Result<u32, Error> {
    invalidate_search_index(&state, &file)?;
    let db = &mut get_db_or_create(&state, file.to_str().unwrap(), ConnectionOptions::default())?;

    let deleted = diesel::delete(games::table.filter(games::ply_count.eq(0))).execute(db)?;

    let game_count: i64 = games::table.count().get_result(db)?;
    update_info_count(db, "GameCount", game_count)?;
    delete_orphaned_data(db)?;

    Ok(u32::try_from(deleted).unwrap_or(u32::MAX))
}

struct PgnGame {
    event: Option<String>,
    site: Option<String>,
    date: Option<String>,
    round: Option<String>,
    white: Option<String>,
    black: Option<String>,
    result: Option<String>,
    time_control: Option<String>,
    eco: Option<String>,
    white_elo: Option<String>,
    black_elo: Option<String>,
    ply_count: Option<String>,
    fen: Option<String>,
    moves: Option<String>,
}

impl PgnGame {
    fn write(&self, writer: &mut impl Write) -> Result<(), Error> {
        writeln!(
            writer,
            "[Event \"{}\"]",
            self.event.as_deref().unwrap_or("")
        )?;
        writeln!(writer, "[Site \"{}\"]", self.site.as_deref().unwrap_or(""))?;
        writeln!(writer, "[Date \"{}\"]", self.date.as_deref().unwrap_or(""))?;
        writeln!(
            writer,
            "[Round \"{}\"]",
            self.round.as_deref().unwrap_or("")
        )?;
        writeln!(
            writer,
            "[White \"{}\"]",
            self.white.as_deref().unwrap_or("")
        )?;
        writeln!(
            writer,
            "[Black \"{}\"]",
            self.black.as_deref().unwrap_or("")
        )?;
        writeln!(
            writer,
            "[Result \"{}\"]",
            self.result.as_deref().unwrap_or("*")
        )?;
        if let Some(time_control) = self.time_control.as_deref() {
            writeln!(writer, "[TimeControl \"{}\"]", time_control)?;
        }
        if let Some(eco) = self.eco.as_deref() {
            writeln!(writer, "[ECO \"{}\"]", eco)?;
        }
        if let Some(white_elo) = self.white_elo.as_deref() {
            if white_elo == "0" {
                writeln!(writer, "[WhiteElo \"-\"]")?;
            } else {
                writeln!(writer, "[WhiteElo \"{}\"]", white_elo)?;
            }
        }
        if let Some(black_elo) = self.black_elo.as_deref() {
            if black_elo == "0" {
                writeln!(writer, "[BlackElo \"-\"]")?;
            } else {
                writeln!(writer, "[BlackElo \"{}\"]", black_elo)?;
            }
        }
        if let Some(ply_count) = self.ply_count.as_deref() {
            writeln!(writer, "[PlyCount \"{}\"]", ply_count)?;
        }
        if let Some(fen) = self.fen.as_deref() {
            writeln!(writer, "[SetUp \"1\"]")?;
            writeln!(writer, "[FEN \"{}\"]", fen)?;
        }
        writeln!(writer)?;
        if let Some(moves) = self.moves.as_deref() {
            if !moves.is_empty() {
                write!(writer, "{} ", moves)?;
            }
        }
        match self.result.as_deref() {
            Some("1-0") => writeln!(writer, "1-0"),
            Some("0-1") => writeln!(writer, "0-1"),
            Some("1/2-1/2") => writeln!(writer, "1/2-1/2"),
            _ => writeln!(writer, "*"),
        }?;
        writeln!(writer)?;
        Ok(())
    }
}

#[tauri::command]
#[specta::specta]
pub async fn export_to_pgn(
    file: PathBuf,
    dest_file: PathBuf,
    state: tauri::State<'_, AppState>,
) -> Result<(), Error> {
    let db = &mut get_db_or_create(&state, file.to_str().unwrap(), ConnectionOptions::default())?;

    let file = OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(true)
        .open(dest_file)?;

    let mut writer = BufWriter::new(file);

    let (white_players, black_players) = diesel::alias!(players as white, players as black);
    games::table
        .inner_join(white_players.on(games::white_id.eq(white_players.field(players::id))))
        .inner_join(black_players.on(games::black_id.eq(black_players.field(players::id))))
        .inner_join(events::table.on(games::event_id.eq(events::id)))
        .inner_join(sites::table.on(games::site_id.eq(sites::id)))
        .load_iter::<(Game, Player, Player, Event, Site), DefaultLoadingMode>(db)?
        .flatten()
        .map(|(game, white, black, event, site)| {
            let pgn = PgnGame {
                event: event.name,
                site: site.name,
                date: game.date,
                round: game.round,
                white: white.name,
                black: black.name,
                result: game.result,
                time_control: game.time_control,
                eco: game.eco,
                white_elo: game.white_elo.map(|e| e.to_string()),
                black_elo: game.black_elo.map(|e| e.to_string()),
                ply_count: game.ply_count.map(|e| e.to_string()),
                fen: game.fen.clone(),
                moves: decode_game_to_movetext(
                    &game.moves,
                    if let Some(fen) = game.fen {
                        Fen::from_ascii(fen.as_bytes()).unwrap_or_default()
                    } else {
                        Fen::default()
                    },
                )
                .ok(),
            };

            pgn.write(&mut writer)?;

            Ok(())
        })
        .collect::<Result<Vec<_>, Error>>()?;
    Ok(())
}

#[tauri::command]
#[specta::specta]
pub async fn delete_db_game(
    file: PathBuf,
    game_id: i32,
    state: tauri::State<'_, AppState>,
) -> Result<(), Error> {
    invalidate_search_index(&state, &file)?;
    let db = &mut get_db_or_create(&state, file.to_str().unwrap(), ConnectionOptions::default())?;

    db.transaction(|db| delete_games(db, &[game_id]))?;
    Ok(())
}

#[tauri::command]
#[specta::specta]
/// Deletes several games at once. Returns how many were removed.
pub async fn delete_db_games(
    file: PathBuf,
    game_ids: Vec<i32>,
    state: tauri::State<'_, AppState>,
) -> Result<u32, Error> {
    invalidate_search_index(&state, &file)?;
    let db = &mut get_db_or_create(&state, file.to_str().unwrap(), ConnectionOptions::default())?;
    let deleted = db.transaction(|db| delete_games(db, &game_ids))?;
    Ok(u32::try_from(deleted).unwrap_or(u32::MAX))
}

#[tauri::command]
#[specta::specta]
pub async fn write_db_game(
    file: PathBuf,
    game_id: i32,
    pgn: String,
    state: tauri::State<'_, AppState>,
) -> Result<(), Error> {
    let mut importer = Importer::new(None);
    let mut parsed = BufferedReader::new(pgn.as_bytes())
        .into_iter(&mut importer)
        .flatten()
        .flatten();
    let temp_game = parsed.next().ok_or(Error::NoMovesFound)?;

    let db = &mut get_db_or_create(&state, file.to_str().unwrap(), ConnectionOptions::default())?;
    // What the position index stores of this game, to know afterwards whether it must be rebuilt.
    type IndexedFields = (
        i32,
        i32,
        Option<String>,
        Option<String>,
        Option<i32>,
        Option<i32>,
        Option<String>,
        Vec<u8>,
    );
    let before: Option<IndexedFields> = games::table
        .filter(games::id.eq(game_id))
        .select((
            games::white_id,
            games::black_id,
            games::date,
            games::result,
            games::white_elo,
            games::black_elo,
            games::fen,
            games::moves,
        ))
        .first(db)
        .optional()?;

    let white_id = if let Some(name) = temp_game.white_name.as_deref() {
        create_player(db, name)?.id
    } else {
        0
    };
    let black_id = if let Some(name) = temp_game.black_name.as_deref() {
        create_player(db, name)?.id
    } else {
        0
    };
    let event_id = if let Some(name) = temp_game.event_name.as_deref() {
        create_event(db, name)?.id
    } else {
        0
    };
    let site_id = if let Some(name) = temp_game.site_name.as_deref() {
        create_site(db, name)?.id
    } else {
        0
    };

    let final_material = get_material_count(temp_game.position.board());
    let minimal_white_material = temp_game.material_count.white.min(final_material.white) as i32;
    let minimal_black_material = temp_game.material_count.black.min(final_material.black) as i32;
    let pawn_home = get_pawn_home(temp_game.position.board()) as i32;
    let ply_count = iter_mainline_move_bytes(&temp_game.moves).count() as i32;

    let updated_rows = diesel::update(games::table.filter(games::id.eq(game_id)))
        .set((
            games::event_id.eq(event_id),
            games::site_id.eq(site_id),
            games::date.eq(temp_game.date),
            games::time.eq(temp_game.time),
            games::round.eq(temp_game.round),
            games::white_id.eq(white_id),
            games::white_elo.eq(temp_game.white_elo),
            games::black_id.eq(black_id),
            games::black_elo.eq(temp_game.black_elo),
            games::white_material.eq(minimal_white_material),
            games::black_material.eq(minimal_black_material),
            games::result.eq(temp_game.result),
            games::time_control.eq(temp_game.time_control),
            games::eco.eq(temp_game.eco),
            games::ply_count.eq(ply_count),
            games::fen.eq(temp_game.fen),
            games::moves.eq(temp_game.moves),
            games::pawn_home.eq(pawn_home),
        ))
        .execute(db)?;

    if updated_rows == 0 {
        return Err(Error::GameNotFound(game_id.to_string()));
    }

    // Saving a game from a large base used to delete its whole position index (minutes to
    // rebuild on 10 M games) even when only comments changed. The index is kept when the players,
    // date, result, ratings, start position and main line are the same.
    let after: Option<IndexedFields> = games::table
        .filter(games::id.eq(game_id))
        .select((
            games::white_id,
            games::black_id,
            games::date,
            games::result,
            games::white_elo,
            games::black_elo,
            games::fen,
            games::moves,
        ))
        .first(db)
        .optional()?;
    let index_unchanged = match (&before, &after) {
        (Some(before), Some(after)) => {
            before.0 == after.0
                && before.1 == after.1
                && before.2 == after.2
                && before.3 == after.3
                && before.4 == after.4
                && before.5 == after.5
                && before.6 == after.6
                && iter_mainline_move_bytes(&before.7).eq(iter_mainline_move_bytes(&after.7))
        }
        _ => false,
    };
    if index_unchanged {
        clear_search_cache_for_db(&state, &file);
        mark_search_index_current(&file)?;
    } else {
        invalidate_search_index(&state, &file)?;
    }

    Ok(())
}

#[tauri::command]
#[specta::specta]
pub async fn merge_players(
    file: PathBuf,
    player1: i32,
    player2: i32,
    state: tauri::State<'_, AppState>,
) -> Result<(), Error> {
    let db = &mut get_db_or_create(&state, file.to_str().unwrap(), ConnectionOptions::default())?;

    // Check if the players never played against each other
    let count: i64 = games::table
        .filter(games::white_id.eq(player1).and(games::black_id.eq(player2)))
        .or_filter(games::white_id.eq(player2).and(games::black_id.eq(player1)))
        .limit(1)
        .count()
        .get_result(db)?;

    if count > 0 {
        return Err(Error::NotDistinctPlayers);
    }

    invalidate_search_index(&state, &file)?;

    diesel::update(games::table.filter(games::white_id.eq(player1)))
        .set(games::white_id.eq(player2))
        .execute(db)?;
    diesel::update(games::table.filter(games::black_id.eq(player1)))
        .set(games::black_id.eq(player2))
        .execute(db)?;

    diesel::delete(players::table.filter(players::id.eq(player1))).execute(db)?;

    let player_count: i64 = players::table.count().get_result(db)?;
    update_info_count(db, "PlayerCount", player_count)?;

    Ok(())
}

#[tauri::command]
#[specta::specta]
pub fn clear_games(state: tauri::State<'_, AppState>) {
    let mut state = state.db_cache.lock().unwrap();
    *state = None;
}

#[tauri::command]
#[specta::specta]
pub async fn preload_reference_db(
    file: PathBuf,
    state: tauri::State<'_, AppState>,
) -> Result<(), Error> {
    let index_path = get_index_path(&file);

    if !MmapSearchIndex::is_up_to_date(&file) {
        info!("Search index not found for reference database, generating...");
        generate_search_index(&file, &state)?;
    }

    let mut cache = state.db_cache.lock().unwrap();
    let cache_is_current = cache.as_ref().is_some_and(|(cached_path, _)| {
        cached_path == &file && MmapSearchIndex::is_up_to_date(&file)
    });
    if !cache_is_current {
        *cache = None;
        info!("Preloading reference database from {:?}", index_path);
        match MmapSearchIndex::open(&index_path) {
            Ok(index) => {
                info!("Preloaded reference database with {} games", index.len());
                *cache = Some((file, index));
            }
            Err(e) => {
                return Err(Error::from(e));
            }
        }
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use pgn_reader::BufferedReader;

    #[test]
    fn a_file_that_is_not_sqlite_fails_at_once_with_the_reason() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("Lumbra's Gigabase.db3");
        std::fs::write(&path, b"<html><body>Access denied</body></html>").unwrap();
        let state = AppState::default();

        let started = Instant::now();
        let error = get_db_or_create(&state, path.to_str().unwrap(), ConnectionOptions::default())
            .err()
            .expect("an HTML file must not open as a database")
            .to_string();

        assert!(
            started.elapsed() < Duration::from_secs(5),
            "no pool timeout"
        );
        assert!(error.contains("Not a database"), "{error}");
        assert!(error.contains("web page (HTML)"), "{error}");
        assert!(state.connection_pool.get(path.to_str().unwrap()).is_none());
    }

    #[test]
    fn home_row() {
        use shakmaty::Board;

        let pawn_home = get_pawn_home(&Board::default());
        assert_eq!(pawn_home, 0b1111111111111111);

        let pawn_home = get_pawn_home(
            &Board::from_ascii_board_fen(b"8/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/8").unwrap(),
        );
        assert_eq!(pawn_home, 0b1110111111101111);

        let pawn_home = get_pawn_home(&Board::from_ascii_board_fen(b"8/8/8/8/8/8/8/8").unwrap());
        assert_eq!(pawn_home, 0b0000000000000000);
    }

    #[test]
    fn importer_handles_nested_variations() {
        let pgn = r#"[Event "T"]
[Site "S"]
[Date "2026.02.27"]
[UTCTime "12:00:00"]
[White "W"]
[Black "B"]
[Result "*"]

1. e4 (1. d4 d5 (1... Nf6) {inner}) e5 *
"#;

        let mut importer = Importer::new(None);
        let games: Vec<TempGame> = BufferedReader::new(pgn.as_bytes())
            .into_iter(&mut importer)
            .flatten()
            .flatten()
            .collect();

        assert_eq!(games.len(), 1);
        let movetext = decode_game_to_movetext(&games[0].moves, Fen::default()).unwrap();

        assert_eq!(movetext, "1. e4 (1. d4 d5 (1... Nf6) {inner}) 1... e5");
    }

    #[test]
    fn importer_handles_symbolic_and_numeric_nags() {
        let pgn = r#"[Event "T"]
[Site "S"]
[Date "2026.02.27"]
[UTCTime "12:00:00"]
[White "W"]
[Black "B"]
[Result "*"]

1. e4! (1. d4 $2) e5 $1 *
"#;

        let mut importer = Importer::new(None);
        let games: Vec<TempGame> = BufferedReader::new(pgn.as_bytes())
            .into_iter(&mut importer)
            .flatten()
            .flatten()
            .collect();

        assert_eq!(games.len(), 1);
        let movetext = decode_game_to_movetext(&games[0].moves, Fen::default()).unwrap();
        assert_eq!(movetext, "1. e4! (1. d4?) 1... e5!");
    }

    #[test]
    fn normalized_games_derive_the_opening_name_from_moves_without_an_eco_header() {
        let pgn = r#"[Event "T"]
[Site "S"]
[White "W"]
[Black "B"]
[Result "*"]

1. e4 c6 2. d4 d5 *
"#;
        let mut importer = Importer::new(None);
        let games: Vec<TempGame> = BufferedReader::new(pgn.as_bytes())
            .into_iter(&mut importer)
            .flatten()
            .flatten()
            .collect();

        assert_eq!(games[0].eco, None);
        assert!(opening_from_encoded_moves(&games[0].moves, &Fen::default())
            .is_some_and(|opening| opening.contains("Caro-Kann")));
    }

    fn setup_test_db() -> SqliteConnection {
        let mut conn = SqliteConnection::establish(":memory:").unwrap();
        conn.batch_execute("PRAGMA foreign_keys = ON;").unwrap();
        conn.batch_execute(CREATE_TABLES_SQL).unwrap();
        conn
    }

    #[test]
    fn database_is_indexed_only_when_all_expected_indexes_exist() {
        let db = &mut setup_test_db();
        db.batch_execute(INDEXES_SQL).unwrap();
        assert!(check_index_exists(db).unwrap());

        db.batch_execute("DROP INDEX games_event_idx;").unwrap();
        assert!(!check_index_exists(db).unwrap());
    }

    fn pgn_source(name: &str, pgn: &'static str) -> Result<PgnSource, Error> {
        Ok((Some(name.to_string()), Box::new(pgn.as_bytes())))
    }

    #[test]
    fn deleted_games_do_not_return_with_the_next_account_update() {
        const PGN: &str = r#"[Event "a"]
[Site "https://lichess.org/1"]
[Date "2026.12.14"]
[UTCTime "10:00:00"]
[White "Me"]
[Black "First"]
[Result "1-0"]

1. e4 e5 1-0

[Event "b"]
[Site "https://lichess.org/2"]
[Date "2026.12.15"]
[UTCTime "10:00:00"]
[White "Me"]
[Black "Second"]
[Result "0-1"]

1. d4 d5 0-1
"#;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("account.db3");
        let state = AppState::default();
        let import = |timestamp| {
            convert_pgn_sources(
                [pgn_source("account.pgn", PGN)],
                &path,
                timestamp,
                "Account",
                "",
                &state,
                &mut |_| {},
            )
            .unwrap();
        };
        let opponents = || -> Vec<String> {
            let db =
                &mut get_db_or_create(&state, path.to_str().unwrap(), ConnectionOptions::default())
                    .unwrap();
            players::table
                .filter(players::id.ne(0))
                .filter(players::name.ne("Me"))
                .order(players::id)
                .select(players::name)
                .load::<Option<String>>(db)
                .unwrap()
                .into_iter()
                .flatten()
                .collect()
        };
        import(None);
        assert_eq!(opponents(), ["First", "Second"]);

        let last: i32 = {
            let db =
                &mut get_db_or_create(&state, path.to_str().unwrap(), ConnectionOptions::default())
                    .unwrap();
            let last = games::table
                .select(games::id)
                .order(games::id.desc())
                .first(db)
                .unwrap();
            assert_eq!(delete_games(db, &[last]).unwrap(), 1);
            last
        };
        assert!(last > 0);
        // The app asks for what came after the last game left, which includes the deleted one.
        let first = game_timestamp(Some("2026.12.14"), Some("10:00:00"));
        import(first);
        assert_eq!(opponents(), ["First"]);
        // Importing a PGN file by hand adds everything in it.
        import(None);
        assert!(opponents().contains(&"Second".to_string()));
    }

    #[test]
    fn pgn_sources_convert_without_tauri_and_record_counts() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("sample.db3");
        let state = AppState::default();
        let mut phases = Vec::new();
        let summary = convert_pgn_sources(
            [
                pgn_source(
                    "a.pgn",
                    "[Event \"A\"]\n[Site \"X\"]\n[White \"Ann\"]\n[Black \"Bob\"]\n[Result \"1-0\"]\n\n1. e4 e5 2. Qh5 Nc6 3. Bc4 Nf6 4. Qxf7# 1-0\n\n",
                ),
                pgn_source(
                    "b.pgn",
                    "[Event \"B\"]\n[Site \"Y\"]\n[White \"Bob\"]\n[Black \"Cid\"]\n[Result \"1/2-1/2\"]\n\n1. d4 d5 1/2-1/2\n\n",
                ),
            ],
            &db_path,
            None,
            "Sample",
            "Two games",
            &state,
            &mut |event| {
                if let ConvertEvent::Phase(phase) = event {
                    phases.push(phase);
                }
            },
        )
        .unwrap();

        assert_eq!(phases, ["importing", "indexing", "finalizing"]);
        assert_eq!(summary.imported_games, 2);
        assert_eq!(summary.game_count, 2);
        // The counts include the "Unknown" row (ID 0) every new database starts with.
        assert_eq!(summary.player_count, 4);
        assert_eq!(summary.event_count, 3);
        assert!(db_path.exists());
        assert!(!partial_database_path(&db_path).exists());

        let db = &mut SqliteConnection::establish(db_path.to_str().unwrap()).unwrap();
        let title: Option<String> = info::table
            .filter(info::name.eq("Title"))
            .select(info::value)
            .first(db)
            .unwrap();
        assert_eq!(title.as_deref(), Some("Sample"));
        assert!(check_index_exists(db).unwrap());
    }

    #[test]
    fn failed_pgn_source_leaves_no_partial_database() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("broken.db3");
        let state = AppState::default();
        let result = convert_pgn_sources(
            [Err(Error::InvalidRequest("unreadable".to_string()))],
            &db_path,
            None,
            "Broken",
            "",
            &state,
            &mut |_| {},
        );
        assert!(result.is_err());
        assert!(!db_path.exists());
        assert!(!partial_database_path(&db_path).exists());
    }

    #[test]
    fn partial_database_keeps_the_final_extension_hidden() {
        let path = PathBuf::from("training.db3");
        assert_eq!(
            partial_database_path(&path),
            PathBuf::from("training.db3.partial")
        );
    }

    #[test]
    fn stamped_indexes_survive_changes_that_do_not_touch_the_games() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("games.db3");
        std::fs::write(&db_path, b"database-v1").unwrap();
        let index_path = get_index_path(&db_path);
        let stamp = position_query::source_stamp(&db_path).unwrap();
        search_index::SearchIndexWriter::with_source(&index_path, &stamp)
            .unwrap()
            .finish()
            .unwrap();
        assert!(MmapSearchIndex::is_up_to_date(&db_path));

        // A same-size change (a title, a comment) makes the index look stale…
        std::thread::sleep(std::time::Duration::from_millis(20));
        std::fs::write(&db_path, b"database-v2").unwrap();
        assert!(!MmapSearchIndex::is_up_to_date(&db_path));
        // …until it is marked current, which rewrites the stamp in place.
        mark_search_index_current(&db_path).unwrap();
        assert!(MmapSearchIndex::is_up_to_date(&db_path));
        assert!(MmapSearchIndex::is_valid(&index_path));
        assert!(MmapSearchIndex::open(&index_path).is_ok());
    }

    #[test]
    fn metadata_changes_can_keep_an_existing_search_index_current() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("games.db3");
        std::fs::write(&db_path, b"database-v1").unwrap();

        let index_path = get_index_path(&db_path);
        SearchIndex::default().write_to(&index_path).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(20));
        std::fs::write(&db_path, b"metadata-only-change").unwrap();
        assert!(!MmapSearchIndex::is_up_to_date(&db_path));

        mark_search_index_current(&db_path).unwrap();
        assert!(MmapSearchIndex::is_up_to_date(&db_path));
    }

    #[test]
    fn invalidating_search_index_clears_file_and_memory_caches() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("games.db3");
        std::fs::write(&db_path, b"database").unwrap();

        let index_path = get_index_path(&db_path);
        SearchIndex::default().write_to(&index_path).unwrap();

        let state = AppState::default();
        *state.db_cache.lock().unwrap() =
            Some((db_path.clone(), MmapSearchIndex::open(&index_path).unwrap()));
        state
            .line_cache
            .lock()
            .unwrap()
            .insert((GameQuery::default(), db_path.clone()), (vec![], vec![]));

        invalidate_search_index(&state, &db_path).unwrap();

        assert!(!index_path.exists());
        assert!(state.db_cache.lock().unwrap().is_none());
        assert!(state.line_cache.lock().unwrap().is_empty());
    }

    #[test]
    fn delete_orphaned_data_removes_unreferenced_players_events_sites() {
        let db = &mut setup_test_db();

        // Create players, events, sites
        let player1 = create_player(db, "Magnus").unwrap();
        let player2 = create_player(db, "Hikaru").unwrap();
        let event = create_event(db, "World Championship").unwrap();
        let site = create_site(db, "Reykjavik").unwrap();

        // Insert a game referencing them
        let game = create_game(
            db,
            NewGame {
                event_id: event.id,
                site_id: site.id,
                white_id: player1.id,
                black_id: player2.id,
                white_elo: None,
                black_elo: None,
                white_material: 0,
                black_material: 0,
                date: None,
                time: None,
                round: None,
                result: None,
                time_control: None,
                eco: None,
                ply_count: 10,
                fen: None,
                moves: &[],
                pawn_home: 0,
            },
        )
        .unwrap();

        // Verify everything exists: 3 players (Unknown + 2), 2 events, 2 sites
        let player_count: i64 = players::table.count().get_result(db).unwrap();
        assert_eq!(player_count, 3);
        let event_count: i64 = events::table.count().get_result(db).unwrap();
        assert_eq!(event_count, 2);
        let site_count: i64 = sites::table.count().get_result(db).unwrap();
        assert_eq!(site_count, 2);

        // Delete the game
        diesel::delete(games::table.filter(games::id.eq(game.id)))
            .execute(db)
            .unwrap();

        // Before fix: orphans would remain. Call our cleanup function.
        delete_orphaned_data(db).unwrap();

        // Players: only the sentinel "Unknown" (ID=0) should remain
        let player_count: i64 = players::table.count().get_result(db).unwrap();
        assert_eq!(player_count, 1, "Orphaned players should be deleted");

        let remaining_player: Player = players::table.first(db).unwrap();
        assert_eq!(
            remaining_player.id, 0,
            "Only the Unknown player should remain"
        );

        // Events: only the sentinel should remain
        let event_count: i64 = events::table.count().get_result(db).unwrap();
        assert_eq!(event_count, 1, "Orphaned events should be deleted");

        // Sites: only the sentinel should remain
        let site_count: i64 = sites::table.count().get_result(db).unwrap();
        assert_eq!(site_count, 1, "Orphaned sites should be deleted");

        // Info table counts should be updated
        let pc: String = info::table
            .filter(info::name.eq("PlayerCount"))
            .select(info::value)
            .first::<Option<String>>(db)
            .unwrap()
            .unwrap();
        assert_eq!(pc, "1");

        let ec: String = info::table
            .filter(info::name.eq("EventCount"))
            .select(info::value)
            .first::<Option<String>>(db)
            .unwrap()
            .unwrap();
        assert_eq!(ec, "1");

        let sc: String = info::table
            .filter(info::name.eq("SiteCount"))
            .select(info::value)
            .first::<Option<String>>(db)
            .unwrap()
            .unwrap();
        assert_eq!(sc, "1");
    }

    #[test]
    fn delete_orphaned_data_preserves_referenced_records() {
        let db = &mut setup_test_db();

        // Create players, events, sites for two games
        let magnus = create_player(db, "Magnus").unwrap();
        let hikaru = create_player(db, "Hikaru").unwrap();
        let fabiano = create_player(db, "Fabiano").unwrap();
        let event1 = create_event(db, "World Championship").unwrap();
        let event2 = create_event(db, "Candidates").unwrap();
        let site1 = create_site(db, "Reykjavik").unwrap();
        let site2 = create_site(db, "Toronto").unwrap();

        let make_game = |db: &mut SqliteConnection, w: i32, b: i32, e: i32, s: i32| {
            create_game(
                db,
                NewGame {
                    event_id: e,
                    site_id: s,
                    white_id: w,
                    black_id: b,
                    white_elo: None,
                    black_elo: None,
                    white_material: 0,
                    black_material: 0,
                    date: None,
                    time: None,
                    round: None,
                    result: None,
                    time_control: None,
                    eco: None,
                    ply_count: 10,
                    fen: None,
                    moves: &[],
                    pawn_home: 0,
                },
            )
            .unwrap()
        };

        // Game 1: Magnus vs Hikaru at World Championship in Reykjavik
        let game1 = make_game(db, magnus.id, hikaru.id, event1.id, site1.id);
        // Game 2: Fabiano vs Hikaru at Candidates in Toronto
        let game2 = make_game(db, fabiano.id, hikaru.id, event2.id, site2.id);

        // Delete only game 1
        diesel::delete(games::table.filter(games::id.eq(game1.id)))
            .execute(db)
            .unwrap();
        delete_orphaned_data(db).unwrap();

        // Magnus should be gone (only in game 1), but Hikaru and Fabiano should remain
        let player_count: i64 = players::table.count().get_result(db).unwrap();
        assert_eq!(player_count, 3, "Unknown + Hikaru + Fabiano should remain");

        let magnus_exists: i64 = players::table
            .filter(players::name.eq("Magnus"))
            .count()
            .get_result(db)
            .unwrap();
        assert_eq!(magnus_exists, 0, "Magnus should be deleted (orphaned)");

        // Event1 and Site1 should be gone, Event2 and Site2 should remain
        let event_count: i64 = events::table.count().get_result(db).unwrap();
        assert_eq!(event_count, 2, "Unknown + Candidates should remain");

        let site_count: i64 = sites::table.count().get_result(db).unwrap();
        assert_eq!(site_count, 2, "Unknown + Toronto should remain");

        // Delete game 2 — now everything should be orphaned
        diesel::delete(games::table.filter(games::id.eq(game2.id)))
            .execute(db)
            .unwrap();
        delete_orphaned_data(db).unwrap();

        let player_count: i64 = players::table.count().get_result(db).unwrap();
        assert_eq!(player_count, 1, "Only Unknown should remain");
        let event_count: i64 = events::table.count().get_result(db).unwrap();
        assert_eq!(event_count, 1, "Only Unknown should remain");
        let site_count: i64 = sites::table.count().get_result(db).unwrap();
        assert_eq!(site_count, 1, "Only Unknown should remain");
    }
}
