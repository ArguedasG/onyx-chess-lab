use dashmap::{mapref::entry::Entry, DashMap};
use diesel::prelude::*;
use log::info;
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use shakmaty::{
    fen::Fen, san::SanPlus, Bitboard, Board, ByColor, CastlingMode, Chess, Color, FromSetup,
    Position, Role, Setup, Square,
};
use specta::Type;
use std::{
    cmp::Reverse,
    collections::{BinaryHeap, HashMap, VecDeque},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc, Mutex,
    },
    time::Instant,
};
use tauri::Emitter;

use crate::{
    db::{
        encoding::{decode_move, iter_mainline_move_bytes},
        get_db_or_create, get_material_count, get_pawn_home,
        models::*,
        normalize_games,
        schema::*,
        search_index::{get_index_path, GameResult, MmapSearchIndex, SearchGameEntryRef},
        ConnectionOptions, MaterialCount,
    },
    error::Error,
    AppState,
};

use super::GameQuery;

const POSITION_SEARCH_CACHE_CAPACITY: usize = 64;
type PositionSearchKey = (GameQuery, PathBuf);
type PositionSearchResult = (Vec<PositionStats>, Vec<NormalizedGame>);
type SearchCollisionMap = DashMap<PositionSearchKey, Arc<tokio::sync::Mutex<()>>>;

pub(super) struct SearchCollisionCleanup<'a> {
    pub(super) collisions: &'a SearchCollisionMap,
    pub(super) key: PositionSearchKey,
    pub(super) lock: &'a Arc<tokio::sync::Mutex<()>>,
}

impl Drop for SearchCollisionCleanup<'_> {
    fn drop(&mut self) {
        // The map and this request are the final owners only when no duplicate request is waiting.
        if Arc::strong_count(self.lock) != 2 {
            return;
        }
        if let Entry::Occupied(entry) = self.collisions.entry(self.key.clone()) {
            if Arc::ptr_eq(entry.get(), self.lock) {
                entry.remove();
            }
        }
    }
}

pub struct PositionSearchCache {
    entries: HashMap<PositionSearchKey, PositionSearchResult>,
    order: VecDeque<PositionSearchKey>,
    capacity: usize,
}

impl Default for PositionSearchCache {
    fn default() -> Self {
        Self::with_capacity(POSITION_SEARCH_CACHE_CAPACITY)
    }
}

impl PositionSearchCache {
    fn with_capacity(capacity: usize) -> Self {
        Self {
            entries: HashMap::with_capacity(capacity),
            order: VecDeque::with_capacity(capacity),
            capacity,
        }
    }

    fn promote(&mut self, key: &PositionSearchKey) {
        if let Some(index) = self.order.iter().position(|candidate| candidate == key) {
            self.order.remove(index);
        }
        self.order.push_back(key.clone());
    }

    pub fn get(&mut self, key: &PositionSearchKey) -> Option<PositionSearchResult> {
        let result = self.entries.get(key).cloned()?;
        self.promote(key);
        Some(result)
    }

    pub fn insert(&mut self, key: PositionSearchKey, value: PositionSearchResult) {
        if self.capacity == 0 {
            return;
        }
        self.entries.insert(key.clone(), value);
        self.promote(&key);
        while self.entries.len() > self.capacity {
            if let Some(oldest) = self.order.pop_front() {
                self.entries.remove(&oldest);
            }
        }
    }

    pub fn remove_database(&mut self, database: &Path) {
        self.entries
            .retain(|(_, cached_path), _| cached_path.as_path() != database);
        self.order
            .retain(|(_, cached_path)| cached_path.as_path() != database);
    }

    #[cfg(test)]
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }
}

#[derive(Debug)]
pub struct PositionSearchCancellation {
    request_id: u64,
    database: PathBuf,
    pub(super) cancelled: AtomicBool,
    notify: tokio::sync::Notify,
    pub(super) background: AtomicBool,
    pub(super) preempted: AtomicBool,
}

impl PositionSearchCancellation {
    pub(super) fn cancel(&self) {
        if !self.cancelled.swap(true, Ordering::AcqRel) {
            self.notify.notify_one();
        }
    }

    async fn cancelled(&self) {
        if self.cancelled.load(Ordering::Acquire) {
            return;
        }
        self.notify.notified().await;
    }
}

pub type ActivePositionSearches = DashMap<String, Arc<PositionSearchCancellation>>;

pub(super) struct PositionSearchGuard<'a> {
    searches: &'a ActivePositionSearches,
    tab_id: String,
    pub(super) cancellation: Arc<PositionSearchCancellation>,
}

impl PositionSearchGuard<'_> {
    fn request_id(&self) -> u64 {
        self.cancellation.request_id
    }

    pub(super) fn is_cancelled(&self) -> bool {
        self.cancellation.cancelled.load(Ordering::Acquire)
    }

    pub(super) fn ensure_active(&self, stage: &str) -> Result<(), Error> {
        if self.is_cancelled() {
            info!(
                "cancelled position search request={} tab={} stage={stage}",
                self.request_id(),
                self.tab_id
            );
            Err(Error::SearchCancelled)
        } else {
            Ok(())
        }
    }

    pub(super) async fn cancelled(&self) {
        self.cancellation.cancelled().await;
    }
}

impl Drop for PositionSearchGuard<'_> {
    fn drop(&mut self) {
        if let Entry::Occupied(entry) = self.searches.entry(self.tab_id.clone()) {
            if Arc::ptr_eq(entry.get(), &self.cancellation) {
                entry.remove();
            }
        }
    }
}

pub(super) fn begin_position_search(
    searches: &ActivePositionSearches,
    tab_id: String,
    file: PathBuf,
    request_id: u64,
) -> PositionSearchGuard<'_> {
    let cancellation = Arc::new(PositionSearchCancellation {
        request_id,
        database: file,
        cancelled: AtomicBool::new(false),
        notify: tokio::sync::Notify::new(),
        background: AtomicBool::new(false),
        preempted: AtomicBool::new(false),
    });
    if let Some(previous) = searches.insert(tab_id.clone(), cancellation.clone()) {
        previous.cancel();
        info!(
            "superseded position search request={} database={} by request={} database={} tab={}",
            previous.request_id,
            previous.database.display(),
            request_id,
            cancellation.database.display(),
            tab_id
        );
    }
    PositionSearchGuard {
        searches,
        tab_id,
        cancellation,
    }
}

#[tauri::command]
#[specta::specta]
pub fn cancel_position_search(tab_id: String, state: tauri::State<'_, AppState>) -> bool {
    if let Some(search) = state.active_position_searches.get(&tab_id) {
        search.cancel();
        info!(
            "requested position search cancellation request={} database={} tab={tab_id}",
            search.request_id,
            search.database.display()
        );
        true
    } else {
        false
    }
}

#[derive(Debug, Hash, PartialEq, Eq, Clone)]
pub struct ExactData {
    pawn_home: u16,
    material: MaterialCount,
    position: Chess,
}

/// A pattern: the drawn pieces must stand on their squares, whatever else is on the board. The
/// pattern search adds squares that must be empty, the side to move and "exactly these pieces".
#[derive(Debug, Hash, PartialEq, Eq, Clone)]
pub struct PartialData {
    piece_positions: Setup,
    material: MaterialCount,
    empty: Bitboard,
    turn: Option<Color>,
    /// Pieces of each color and role when the material must be exactly the drawn one.
    exact_counts: Option<[u8; 10]>,
}

/// Pawns, knights, bishops, rooks and queens of each color, white's first. Kings are left out:
/// every position has one of each, drawn or not.
fn piece_counts(board: &Board) -> [u8; 10] {
    const ROLES: [Role; 5] = [
        Role::Pawn,
        Role::Knight,
        Role::Bishop,
        Role::Rook,
        Role::Queen,
    ];
    let mut counts = [0u8; 10];
    for (c, color) in [Color::White, Color::Black].into_iter().enumerate() {
        for (r, role) in ROLES.into_iter().enumerate() {
            counts[c * 5 + r] = (board.by_color(color) & board.by_role(role)).count() as u8;
        }
    }
    counts
}

/// Exact pawn placement for both colors; every other piece is ignored.
#[derive(Debug, Hash, PartialEq, Eq, Clone)]
pub struct PawnStructureData {
    white_pawns: Bitboard,
    black_pawns: Bitboard,
    pawn_home: u16,
}

#[derive(Debug, Hash, PartialEq, Eq, Clone)]
pub enum PositionQuery {
    Exact(ExactData),
    Partial(PartialData),
    Pawns(PawnStructureData),
}

impl PositionQuery {
    pub fn exact_from_fen(fen: &str) -> Result<PositionQuery, Error> {
        let fen = Fen::from_ascii(fen.as_bytes())?;
        let setup = fen.into_setup();
        let castling_mode = CastlingMode::detect(&setup);
        let position: Chess = setup.position(castling_mode)?;
        let pawn_home = get_pawn_home(position.board());
        let material = get_material_count(position.board());
        Ok(PositionQuery::Exact(ExactData {
            pawn_home,
            material,
            position,
        }))
    }

    #[cfg(test)]
    pub fn partial_from_fen(fen: &str) -> Result<PositionQuery, Error> {
        Self::pattern_from_fen(fen, &[], None, false)
    }

    /// A partial position with the pattern search's extra conditions.
    pub fn pattern_from_fen(
        fen: &str,
        empty: &[String],
        turn: Option<&str>,
        exact_material: bool,
    ) -> Result<PositionQuery, Error> {
        let fen = Fen::from_ascii(fen.as_bytes())?;
        let setup = fen.into_setup();
        let material = get_material_count(&setup.board);
        let invalid = |message: &str| -> Error {
            std::io::Error::new(std::io::ErrorKind::InvalidInput, message.to_string()).into()
        };
        let mut empty_squares = Bitboard::EMPTY;
        for name in empty {
            let square: Square = name.parse().map_err(|_| invalid("Invalid empty square"))?;
            empty_squares.add(square);
        }
        if !(empty_squares & setup.board.occupied()).is_empty() {
            return Err(invalid("A square cannot hold a piece and be empty"));
        }
        let turn = match turn {
            None => None,
            Some("white") => Some(Color::White),
            Some("black") => Some(Color::Black),
            Some(_) => return Err(invalid("Invalid side to move")),
        };
        let exact_counts = exact_material.then(|| piece_counts(&setup.board));
        Ok(PositionQuery::Partial(PartialData {
            piece_positions: setup,
            material,
            empty: empty_squares,
            turn,
            exact_counts,
        }))
    }

    pub fn pawns_from_fen(fen: &str) -> Result<PositionQuery, Error> {
        let fen = Fen::from_ascii(fen.as_bytes())?;
        let board = fen.into_setup().board;
        Ok(PositionQuery::Pawns(PawnStructureData {
            white_pawns: board.pawns() & board.white(),
            black_pawns: board.pawns() & board.black(),
            pawn_home: get_pawn_home(&board),
        }))
    }
}

#[derive(Debug, Clone, Default, Deserialize, Type, PartialEq, Eq, Hash)]
pub struct PositionQueryJs {
    pub fen: String,
    pub type_: String,
    /// Partial only: squares that must be empty ("e4").
    #[specta(optional)]
    #[serde(default)]
    pub empty: Option<Vec<String>>,
    /// Partial only: the side to move, "white" or "black".
    #[specta(optional)]
    #[serde(default)]
    pub turn: Option<String>,
    /// Partial only: the board holds the drawn pieces and no other.
    #[specta(optional)]
    #[serde(default)]
    pub exact_material: Option<bool>,
}

pub(super) fn convert_position_query(query: PositionQueryJs) -> Result<PositionQuery, Error> {
    match query.type_.as_str() {
        "exact" => PositionQuery::exact_from_fen(&query.fen),
        "partial" => PositionQuery::pattern_from_fen(
            &query.fen,
            query.empty.as_deref().unwrap_or_default(),
            query.turn.as_deref(),
            query.exact_material.unwrap_or(false),
        ),
        "pawns" => PositionQuery::pawns_from_fen(&query.fen),
        _ => Err(
            std::io::Error::new(std::io::ErrorKind::InvalidInput, "Invalid position query").into(),
        ),
    }
}

impl PositionQuery {
    fn matches(&self, position: &Chess) -> bool {
        match self {
            PositionQuery::Exact(ref data) => data.position == *position,
            PositionQuery::Partial(ref data) => {
                let query_board = &data.piece_positions.board;
                let tested_board = position.board();

                is_contained(tested_board.white(), query_board.white())
                    && is_contained(tested_board.black(), query_board.black())
                    && is_contained(tested_board.pawns(), query_board.pawns())
                    && is_contained(tested_board.knights(), query_board.knights())
                    && is_contained(tested_board.bishops(), query_board.bishops())
                    && is_contained(tested_board.rooks(), query_board.rooks())
                    && is_contained(tested_board.queens(), query_board.queens())
                    && is_contained(tested_board.kings(), query_board.kings())
                    && (tested_board.occupied() & data.empty).is_empty()
                    && data.turn.is_none_or(|turn| position.turn() == turn)
                    && data
                        .exact_counts
                        .is_none_or(|counts| piece_counts(tested_board) == counts)
            }
            PositionQuery::Pawns(ref data) => {
                let board = position.board();
                board.pawns() & board.white() == data.white_pawns
                    && board.pawns() & board.black() == data.black_pawns
            }
        }
    }

    fn is_reachable_by(&self, material: &MaterialCount, pawn_home: u16) -> bool {
        match self {
            PositionQuery::Exact(ref data) => {
                is_end_reachable(data.pawn_home, pawn_home)
                    && is_material_reachable(&data.material, material)
            }
            PositionQuery::Partial(ref data) => is_material_reachable(&data.material, material),
            // A pawn that left its home square never returns, so the game can be skipped.
            PositionQuery::Pawns(ref data) => is_end_reachable(data.pawn_home, pawn_home),
        }
    }

    pub(super) fn can_reach(&self, material: &MaterialCount, pawn_home: u16) -> bool {
        match self {
            PositionQuery::Exact(ref data) => {
                is_end_reachable(pawn_home, data.pawn_home)
                    && is_material_reachable(material, &data.material)
            }
            PositionQuery::Partial(_) => true,
            PositionQuery::Pawns(ref data) => is_end_reachable(pawn_home, data.pawn_home),
        }
    }
}

/// Returns true if the end pawn structure is reachable
pub(super) fn is_end_reachable(end: u16, pos: u16) -> bool {
    end & !pos == 0
}

/// Returns true if the end material is reachable
pub(super) fn is_material_reachable(end: &MaterialCount, pos: &MaterialCount) -> bool {
    end.white <= pos.white && end.black <= pos.black
}

/// Returns true if the subset is contained in the container
fn is_contained(container: Bitboard, subset: Bitboard) -> bool {
    container & subset == subset
}

#[derive(Debug, Serialize, Deserialize, Clone, Type)]
pub struct PositionStats {
    #[serde(rename = "move")]
    pub move_: String,
    pub white: i32,
    pub draw: i32,
    pub black: i32,
    pub unknown: i32,
}

fn get_move_after_match(
    move_blob: &[u8],
    fen: &Option<&str>,
    query: &PositionQuery,
) -> Result<Option<String>, Error> {
    Ok(find_position_match(move_blob, fen, query)?.map(|(_, san)| san))
}

/// First mainline occurrence, retaining the ply independently of FEN counters.
pub(super) fn find_position_match(
    move_blob: &[u8],
    fen: &Option<&str>,
    query: &PositionQuery,
) -> Result<Option<(u32, String)>, Error> {
    find_position_match_cancellable(move_blob, fen, query, &|| false)
}

pub(super) fn find_position_match_cancellable(
    move_blob: &[u8],
    fen: &Option<&str>,
    query: &PositionQuery,
    cancelled: &impl Fn() -> bool,
) -> Result<Option<(u32, String)>, Error> {
    find_match_with(
        iter_mainline_move_bytes(move_blob),
        decode_move,
        fen,
        query,
        cancelled,
    )
}

/// The same search over a game of the pattern index, whose moves are played without generating
/// the legal ones (see `pattern_index`).
pub(super) fn find_position_match_direct(
    codes: &[u8],
    fen: &Option<&str>,
    query: &PositionQuery,
    cancelled: &impl Fn() -> bool,
) -> Result<Option<(u32, String)>, Error> {
    find_match_with(
        codes
            .chunks_exact(2)
            .map(|pair| u16::from_le_bytes([pair[0], pair[1]])),
        super::pattern_index::decode,
        fen,
        query,
        cancelled,
    )
}

fn invalid_move() -> Error {
    std::io::Error::new(std::io::ErrorKind::InvalidData, "Invalid encoded move").into()
}

/// First mainline occurrence of `query`, replaying `moves` with `decode`.
fn find_match_with<T: Copy>(
    moves: impl Iterator<Item = T>,
    decode: impl Fn(T, &Chess) -> Option<shakmaty::Move>,
    fen: &Option<&str>,
    query: &PositionQuery,
    cancelled: &impl Fn() -> bool,
) -> Result<Option<(u32, String)>, Error> {
    let mut chess = if let Some(fen) = fen {
        let fen = Fen::from_ascii(fen.as_bytes())?;
        let setup = fen.into_setup();
        let castling_mode = CastlingMode::detect(&setup);
        Chess::from_setup(setup, castling_mode)?
    } else {
        Chess::default()
    };
    let mut mainline = moves.peekable();
    // The move played from the matching position, or "*" at the end of the game.
    let next_san = |chess: Chess, next: Option<T>| -> Result<String, Error> {
        let Some(next) = next else {
            return Ok("*".to_string());
        };
        let next_move = decode(next, &chess).ok_or_else(invalid_move)?;
        Ok(SanPlus::from_move(chess, &next_move).to_string())
    };

    if query.matches(&chess) {
        let next = mainline.peek().copied();
        return Ok(Some((0, next_san(chess, next)?)));
    }

    let mut ply = 0;
    while let Some(item) = mainline.next() {
        if ply % 64 == 0 && cancelled() {
            return Err(Error::SearchCancelled);
        }
        let m = decode(item, &chess).ok_or_else(invalid_move)?;
        chess.play_unchecked(&m);
        ply += 1;

        let is_irreversible =
            m.is_capture() || m.role() == shakmaty::Role::Pawn || m.is_promotion();

        if is_irreversible {
            let board = chess.board();
            if !query.is_reachable_by(&get_material_count(board), get_pawn_home(board)) {
                return Ok(None);
            }
        }
        if query.matches(&chess) {
            let next = mainline.peek().copied();
            return Ok(Some((ply, next_san(chess, next)?)));
        }
    }
    Ok(None)
}

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProgressPayload {
    pub progress: f64,
    pub id: String,
    pub finished: bool,
    pub request_id: u64,
}

#[tauri::command]
#[specta::specta]
pub async fn search_position(
    file: PathBuf,
    query: GameQuery,
    app: tauri::AppHandle,
    tab_id: String,
    state: tauri::State<'_, AppState>,
) -> Result<(Vec<PositionStats>, Vec<NormalizedGame>), Error> {
    let requested_at = Instant::now();
    let request_id = state
        .position_search_sequence
        .fetch_add(1, Ordering::Relaxed)
        + 1;
    let request = begin_position_search(
        &state.active_position_searches,
        tab_id.clone(),
        file.clone(),
        request_id,
    );
    info!("queued position search request={request_id} tab={tab_id}");
    let _ = app.emit(
        "search_progress",
        ProgressPayload {
            progress: 0.0,
            id: tab_id.clone(),
            finished: false,
            request_id,
        },
    );

    let collision_key = (query.clone(), file.clone());
    let collision_lock = {
        let entry = state
            .search_collisions
            .entry(collision_key.clone())
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())));
        entry.value().clone()
    };
    let _collision_cleanup = SearchCollisionCleanup {
        collisions: &state.search_collisions,
        key: collision_key.clone(),
        lock: &collision_lock,
    };

    let collision_wait_started = Instant::now();
    let _guard = tokio::select! {
        guard = collision_lock.lock() => guard,
        _ = request.cancelled() => {
            request.ensure_active("collision-wait")?;
            return Err(Error::SearchCancelled);
        }
    };
    info!(
        "acquired collision lock request={request_id} tab={tab_id} wait={:?}",
        collision_wait_started.elapsed()
    );
    request.ensure_active("collision-lock")?;

    if !MmapSearchIndex::is_up_to_date(&file) {
        super::clear_search_cache_for_db(&state, &file);
    }

    if let Some(pos) = state.line_cache.lock().unwrap().get(&collision_key) {
        request.ensure_active("cache-hit")?;
        info!(
            "completed position search request={request_id} tab={tab_id} source=cache total={:?}",
            requested_at.elapsed()
        );
        return Ok(pos);
    }

    let start = Instant::now();
    info!("start loading games request={request_id} tab={tab_id}");

    let semaphore_wait_started = Instant::now();
    let permit = tokio::select! {
        permit = state.new_request.acquire() => permit.unwrap(),
        _ = request.cancelled() => {
            request.ensure_active("semaphore-wait")?;
            return Err(Error::SearchCancelled);
        }
    };
    info!(
        "acquired search permit request={request_id} tab={tab_id} wait={:?}",
        semaphore_wait_started.elapsed()
    );
    request.ensure_active("semaphore")?;

    let mmap_index = {
        let mut cache = state.db_cache.lock().unwrap();
        let cache_is_current = cache.as_ref().is_some_and(|(cached_path, _)| {
            cached_path == &file && MmapSearchIndex::is_up_to_date(&file)
        });
        if !cache_is_current {
            *cache = None;
            let index_path = get_index_path(&file);

            if !MmapSearchIndex::is_up_to_date(&file) {
                info!("Search index not found, generating automatically...");
                drop(cache);
                if let Err(e) = super::generate_search_index(&file, &state) {
                    return Err(Error::from(std::io::Error::other(format!(
                        "Failed to generate search index: {}",
                        e
                    ))));
                }
                cache = state.db_cache.lock().unwrap();
            }

            info!("Loading games from mmap binary search index");
            match MmapSearchIndex::open(&index_path) {
                Ok(index) => {
                    info!(
                        "Opened mmap index with {} games request={request_id}: {:?}",
                        index.len(),
                        start.elapsed()
                    );
                    *cache = Some((file.clone(), index));
                }
                Err(e) => {
                    return Err(Error::from(e));
                }
            }
        }
        cache.as_ref().unwrap().1.clone()
    };

    let game_count = mmap_index.len();

    info!(
        "Ready to search {} games request={request_id} tab={tab_id}: {:?}",
        game_count,
        start.elapsed()
    );
    request.ensure_active("mmap-ready")?;

    let openings: DashMap<String, PositionStats> = DashMap::new();
    const MAX_SAMPLES: usize = 500;
    // Min-heap of (elo_key, game_id) to track top-rated sample games.
    // Using Reverse so peek() returns the entry with the lowest ELO,
    // which we can evict when a higher-rated game is found.
    let top_games: Mutex<BinaryHeap<Reverse<(i16, i32)>>> =
        Mutex::new(BinaryHeap::with_capacity(MAX_SAMPLES + 1));

    let processed = AtomicUsize::new(0);

    let parsed_position_query: Option<PositionQuery> = if let Some(pq) = &query.position {
        Some(convert_position_query(pq.clone())?)
    } else {
        None
    };

    let wanted_result = query.wanted_result.as_ref().and_then(|r| match r.as_str() {
        "whitewon" => Some(GameResult::WhiteWin),
        "blackwon" => Some(GameResult::BlackWin),
        "draw" => Some(GameResult::Draw),
        _ => None,
    });

    let scan_started = Instant::now();
    info!("start search request={request_id} tab={tab_id}");

    let process_entry = |entry: SearchGameEntryRef<'_>| -> Result<(), ()> {
        if request.is_cancelled() {
            return Err(());
        }
        if let Some(white) = query.player1 {
            if white != entry.white_id {
                return Ok(());
            }
        }

        if let Some(black) = query.player2 {
            if black != entry.black_id {
                return Ok(());
            }
        }

        if let Some(wanted) = wanted_result {
            if entry.result != wanted {
                return Ok(());
            }
        }

        if let Some(start_date) = &query.start_date {
            if let Some(date) = entry.date {
                if date < start_date.as_str() {
                    return Ok(());
                }
            }
        }

        if let Some(end_date) = &query.end_date {
            if let Some(date) = entry.date {
                if date > end_date.as_str() {
                    return Ok(());
                }
            }
        }

        if let Some(position_query) = &parsed_position_query {
            let end_material: MaterialCount = ByColor {
                white: entry.white_material,
                black: entry.black_material,
            };
            if position_query.can_reach(&end_material, entry.pawn_home) {
                if let Ok(Some(m)) = get_move_after_match(entry.moves, &entry.fen, position_query) {
                    let elo_key = entry.white_elo.max(entry.black_elo);
                    let mut heap = top_games.lock().unwrap();
                    if heap.len() < MAX_SAMPLES {
                        heap.push(Reverse((elo_key, entry.id)));
                    } else if let Some(&Reverse((min_elo, _))) = heap.peek() {
                        if elo_key > min_elo {
                            heap.pop();
                            heap.push(Reverse((elo_key, entry.id)));
                        }
                    }
                    drop(heap);

                    openings
                        .entry(m)
                        .and_modify(|opening| match entry.result {
                            GameResult::WhiteWin => opening.white += 1,
                            GameResult::BlackWin => opening.black += 1,
                            GameResult::Draw => opening.draw += 1,
                            GameResult::Other | GameResult::None => opening.unknown += 1,
                        })
                        .or_insert_with(|| PositionStats {
                            black: i32::from(entry.result == GameResult::BlackWin),
                            white: i32::from(entry.result == GameResult::WhiteWin),
                            draw: i32::from(entry.result == GameResult::Draw),
                            unknown: i32::from(matches!(
                                entry.result,
                                GameResult::Other | GameResult::None
                            )),
                            move_: String::new(),
                        });
                }
            }
        }
        Ok(())
    };

    const PROGRESS_BATCH_SIZE: usize = 2048;
    const PROGRESS_EMIT_INTERVAL: usize = 50000;
    let scan_result: Result<(), ()> = mmap_index
        .par_iter()
        .map_init(
            || 0usize,
            |local_processed, entry| {
                *local_processed += 1;
                if *local_processed >= PROGRESS_BATCH_SIZE {
                    *local_processed = 0;
                    if request.is_cancelled() {
                        return Err(());
                    }
                    let previous = processed.fetch_add(PROGRESS_BATCH_SIZE, Ordering::Relaxed);
                    let completed = (previous + PROGRESS_BATCH_SIZE).min(game_count);
                    if previous / PROGRESS_EMIT_INTERVAL != completed / PROGRESS_EMIT_INTERVAL {
                        let _ = app.emit(
                            "search_progress",
                            ProgressPayload {
                                progress: (completed as f64 / game_count as f64) * 100.0,
                                id: tab_id.clone(),
                                finished: false,
                                request_id,
                            },
                        );
                    }
                }
                process_entry(entry)
            },
        )
        .try_for_each(|result| result);

    if scan_result.is_err() {
        let _ = app.emit(
            "search_progress",
            ProgressPayload {
                progress: 0.0,
                id: tab_id.clone(),
                finished: true,
                request_id,
            },
        );
        request.ensure_active("mmap-scan")?;
        return Err(Error::SearchCancelled);
    }
    request.ensure_active("mmap-scan-complete")?;
    info!(
        "finished mmap scan request={request_id} tab={tab_id} processed={} elapsed={:?}",
        game_count,
        scan_started.elapsed()
    );

    let openings: Vec<PositionStats> = openings
        .into_iter()
        .map(|(k, mut v)| {
            v.move_ = k;
            v
        })
        .collect();
    let ids: Vec<i32> = top_games
        .into_inner()
        .unwrap()
        .into_iter()
        .map(|Reverse((_, id))| id)
        .collect();

    info!(
        "finished search aggregation request={request_id} tab={tab_id} elapsed={:?}",
        start.elapsed()
    );

    // Keep pooled SQLite connections available while the mmap scan runs and while duplicate
    // requests wait on the collision lock. The database is only needed for this final lookup.
    request.ensure_active("sqlite-start")?;
    let sqlite_started = Instant::now();
    let db = &mut get_db_or_create(&state, file.to_str().unwrap(), ConnectionOptions::default())?;
    let (white_players, black_players) = diesel::alias!(players as white, players as black);
    let games: Vec<(Game, Player, Player, Event, Site)> = games::table
        .inner_join(white_players.on(games::white_id.eq(white_players.field(players::id))))
        .inner_join(black_players.on(games::black_id.eq(black_players.field(players::id))))
        .inner_join(events::table.on(games::event_id.eq(events::id)))
        .inner_join(sites::table.on(games::site_id.eq(sites::id)))
        .filter(games::id.eq_any(ids))
        .order((games::white_elo.desc(), games::black_elo.desc()))
        .load(db)?;
    let normalized_games = normalize_games(games);
    request.ensure_active("sqlite-complete")?;
    info!(
        "finished sqlite hydration request={request_id} tab={tab_id} games={} elapsed={:?}",
        normalized_games.len(),
        sqlite_started.elapsed()
    );

    state.line_cache.lock().unwrap().insert(
        collision_key.clone(),
        (openings.clone(), normalized_games.clone()),
    );

    drop(permit);

    let _ = app.emit(
        "search_progress",
        ProgressPayload {
            progress: 100.0,
            id: tab_id.clone(),
            finished: true,
            request_id,
        },
    );

    info!(
        "completed position search request={request_id} tab={tab_id} source=scan total={:?}",
        requested_at.elapsed()
    );

    Ok((openings, normalized_games))
}

/// Which database games count as prior knowledge when looking for a novelty.
#[derive(Debug, Default, Clone)]
pub struct NoveltyReference {
    /// The analyzed game's PGN date; only earlier games count, as in ChessBase.
    pub date: Option<String>,
    /// Fallback without a usable date: games between these players are left out, so a game
    /// taken from the reference database does not count as its own prior knowledge.
    pub players: Option<(String, String)>,
}

/// "YYYY.MM.DD" with unknown month or day as "00", so dates compare as strings.
/// None when the year is unknown or the text is not a PGN date.
fn comparable_date(date: &str) -> Option<String> {
    // PGN dates use dots; some exports write ISO dashes (En Croissant 499c4478).
    let mut parts = date.trim().split(['.', '-']);
    let year = parts.next()?;
    if year.len() != 4 || !year.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let mut part = || -> Option<String> {
        match parts.next() {
            None => Some("00".to_string()),
            Some(value) if value.bytes().all(|b| b == b'?') => Some("00".to_string()),
            Some(value) if value.len() <= 2 && value.bytes().all(|b| b.is_ascii_digit()) => {
                Some(format!("{value:0>2}"))
            }
            Some(_) => None,
        }
    };
    let month = part()?;
    let day = part()?;
    Some(format!("{year}.{month}.{day}"))
}

fn player_ids(state: &AppState, file: &Path, name: &str) -> Result<Vec<i32>, Error> {
    let db = &mut get_db_or_create(state, &file.to_string_lossy(), ConnectionOptions::default())?;
    Ok(players::table
        .filter(players::name.eq(name))
        .select(players::id)
        .load(db)?)
}

/// Which of `positions` occur in some mainline of the counted database games, using one scan.
///
/// Matches positions exactly like an exact position search. A per-position search would scan
/// the whole database once for each rare position, which takes minutes on large databases.
/// The scan yields to interactive position searches and restarts once they finish.
pub async fn positions_in_db(
    file: PathBuf,
    positions: Vec<Chess>,
    reference: NoveltyReference,
    owner: String,
    state: tauri::State<'_, AppState>,
    cancelled: &AtomicBool,
    progress: &(dyn Fn(f32) + Sync),
) -> Result<Vec<bool>, Error> {
    if positions.is_empty() {
        return Ok(vec![]);
    }

    let game_date = reference.date.as_deref().and_then(comparable_date);
    let excluded_players = match (&game_date, &reference.players) {
        (None, Some((white, black))) => Some((
            player_ids(&state, &file, white)?,
            player_ids(&state, &file, black)?,
        )),
        _ => None,
    };
    let counts = |entry: &SearchGameEntryRef<'_>| -> bool {
        if let Some(game_date) = &game_date {
            // Undated games count as known, so no novelty is claimed against them.
            return entry
                .date
                .and_then(comparable_date)
                .is_none_or(|date| date < *game_date);
        }
        if let Some((white, black)) = &excluded_players {
            return !(white.contains(&entry.white_id) && black.contains(&entry.black_id));
        }
        true
    };

    // Registered as a background search so interactive searches preempt it.
    let sequence = state
        .position_search_sequence
        .fetch_add(1, Ordering::Relaxed)
        + 1;
    let request = begin_position_search(
        &state.active_position_searches,
        format!("novelty:{owner}"),
        file.clone(),
        sequence,
    );
    request
        .cancellation
        .background
        .store(true, Ordering::Release);
    let wait = || tokio::time::sleep(std::time::Duration::from_millis(50));

    loop {
        // Reset first, so a preemption that arrives after the wait below is not lost.
        request
            .cancellation
            .preempted
            .store(false, Ordering::Release);
        request
            .cancellation
            .cancelled
            .store(false, Ordering::Release);
        while state
            .active_position_searches
            .iter()
            .any(|search| !search.background.load(Ordering::Acquire))
        {
            if cancelled.load(Ordering::Relaxed) {
                return Err(Error::AnalysisCancelled);
            }
            wait().await;
        }

        let permit = loop {
            if cancelled.load(Ordering::Relaxed) {
                return Err(Error::AnalysisCancelled);
            }
            if let Ok(permit) = state.new_request.clone().try_acquire_owned() {
                break permit;
            }
            wait().await;
        };
        if request.is_cancelled() {
            // Preempted while waiting for a slot: let the interactive search go first.
            drop(permit);
            continue;
        }

        let mmap_index = {
            let mut cache = state.db_cache.lock().unwrap();
            let cache_is_current = cache.as_ref().is_some_and(|(cached_path, _)| {
                cached_path == &file && MmapSearchIndex::is_up_to_date(&file)
            });
            if !cache_is_current {
                *cache = None;
                if !MmapSearchIndex::is_up_to_date(&file) {
                    drop(cache);
                    super::clear_search_cache_for_db(&state, &file);
                    if let Err(e) = super::generate_search_index(&file, &state) {
                        return Err(Error::from(std::io::Error::other(format!(
                            "Failed to generate search index: {}",
                            e
                        ))));
                    }
                    cache = state.db_cache.lock().unwrap();
                }
                *cache = Some((file.clone(), MmapSearchIndex::open(&get_index_path(&file))?));
            }
            cache.as_ref().unwrap().1.clone()
        };

        let stop = || cancelled.load(Ordering::Relaxed) || request.is_cancelled();
        let result =
            scan_positions_in_index(&mmap_index, positions.clone(), &counts, &stop, progress);
        drop(permit);
        match result {
            Err(Error::AnalysisCancelled) if !cancelled.load(Ordering::Relaxed) => {
                info!("novelty scan for {owner} yielded to an interactive search");
                progress(0.0);
            }
            other => return other,
        }
    }
}

fn scan_positions_in_index(
    mmap_index: &MmapSearchIndex,
    positions: Vec<Chess>,
    counts: &(dyn Fn(&SearchGameEntryRef<'_>) -> bool + Sync),
    cancelled: &(dyn Fn() -> bool + Sync),
    progress: &(dyn Fn(f32) + Sync),
) -> Result<Vec<bool>, Error> {
    struct Target {
        pawn_home: u16,
        material: MaterialCount,
    }
    let targets: Vec<Target> = positions
        .iter()
        .map(|position| Target {
            pawn_home: get_pawn_home(position.board()),
            material: get_material_count(position.board()),
        })
        .collect();
    let mut indexes: HashMap<Chess, Vec<usize>> = HashMap::new();
    for (index, position) in positions.into_iter().enumerate() {
        indexes.entry(position).or_default().push(index);
    }
    let found: Vec<AtomicBool> = targets.iter().map(|_| AtomicBool::new(false)).collect();
    let remaining = AtomicUsize::new(targets.len());
    let mark = |chess: &Chess| {
        if let Some(matches) = indexes.get(chess) {
            for &index in matches {
                if !found[index].swap(true, Ordering::Relaxed) {
                    remaining.fetch_sub(1, Ordering::Relaxed);
                }
            }
        }
    };
    let any_open = |test: &dyn Fn(&Target) -> bool| {
        targets
            .iter()
            .zip(&found)
            .any(|(target, found)| !found.load(Ordering::Relaxed) && test(target))
    };

    let total = mmap_index.len().max(1);
    let processed = AtomicUsize::new(0);
    let scan = mmap_index
        .par_iter()
        .try_for_each(|entry| -> Result<(), ()> {
            if cancelled() {
                return Err(());
            }
            let done = processed.fetch_add(1, Ordering::Relaxed) + 1;
            if done % 50_000 == 0 {
                progress(done as f32 / total as f32);
            }
            if remaining.load(Ordering::Relaxed) == 0 || !counts(&entry) {
                return Ok(());
            }
            let end_material: MaterialCount = ByColor {
                white: entry.white_material,
                black: entry.black_material,
            };
            // Same pruning as an exact search: the game's final state must be reachable from a target.
            if !any_open(&|target| {
                is_end_reachable(entry.pawn_home, target.pawn_home)
                    && is_material_reachable(&end_material, &target.material)
            }) {
                return Ok(());
            }
            let mut chess = match entry.fen {
                Some(fen) => {
                    let Ok(fen) = Fen::from_ascii(fen.as_bytes()) else {
                        return Ok(());
                    };
                    let setup = fen.into_setup();
                    let mode = CastlingMode::detect(&setup);
                    let Ok(chess) = Chess::from_setup(setup, mode) else {
                        return Ok(());
                    };
                    chess
                }
                None => Chess::default(),
            };
            mark(&chess);
            for byte in iter_mainline_move_bytes(entry.moves) {
                let Some(m) = decode_move(byte, &chess) else {
                    return Ok(());
                };
                chess.play_unchecked(&m);
                if m.is_capture() || m.role() == shakmaty::Role::Pawn || m.is_promotion() {
                    let board = chess.board();
                    let pawn_home = get_pawn_home(board);
                    let material = get_material_count(board);
                    if !any_open(&|target| {
                        is_end_reachable(target.pawn_home, pawn_home)
                            && is_material_reachable(&target.material, &material)
                    }) {
                        break;
                    }
                }
                mark(&chess);
            }
            Ok(())
        });
    if scan.is_err() {
        return Err(Error::AnalysisCancelled);
    }
    progress(1.0);
    Ok(found.into_iter().map(AtomicBool::into_inner).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cache_key(id: i32, database: &str) -> PositionSearchKey {
        (
            GameQuery {
                player1: Some(id),
                ..GameQuery::default()
            },
            PathBuf::from(database),
        )
    }

    #[test]
    fn newer_position_search_cancels_previous_request_for_same_tab_and_database() {
        let searches = ActivePositionSearches::new();
        let first = begin_position_search(
            &searches,
            "analysis-tab".to_string(),
            PathBuf::from("games.db3"),
            1,
        );
        assert!(!first.is_cancelled());

        let second = begin_position_search(
            &searches,
            "analysis-tab".to_string(),
            PathBuf::from("games.db3"),
            2,
        );
        assert!(first.is_cancelled());
        assert!(!second.is_cancelled());

        drop(first);
        assert_eq!(searches.len(), 1);
        drop(second);
        assert!(searches.is_empty());
    }

    #[test]
    fn position_searches_in_other_tabs_do_not_cancel_each_other() {
        let searches = ActivePositionSearches::new();
        let first = begin_position_search(
            &searches,
            "first-tab".to_string(),
            PathBuf::from("games.db3"),
            1,
        );
        let other_tab = begin_position_search(
            &searches,
            "second-tab".to_string(),
            PathBuf::from("games.db3"),
            2,
        );
        assert!(!first.is_cancelled());
        assert!(!other_tab.is_cancelled());
    }

    #[test]
    fn changing_database_cancels_previous_request_in_same_tab() {
        let searches = ActivePositionSearches::new();
        let first = begin_position_search(
            &searches,
            "analysis-tab".to_string(),
            PathBuf::from("games.db3"),
            1,
        );
        let second = begin_position_search(
            &searches,
            "analysis-tab".to_string(),
            PathBuf::from("other.db3"),
            2,
        );

        assert!(first.is_cancelled());
        assert!(!second.is_cancelled());
    }

    #[tokio::test]
    async fn cancelled_position_search_wakes_without_waiting_for_a_permit() {
        let searches = ActivePositionSearches::new();
        let first = begin_position_search(
            &searches,
            "analysis-tab".to_string(),
            PathBuf::from("games.db3"),
            1,
        );
        let second = begin_position_search(
            &searches,
            "analysis-tab".to_string(),
            PathBuf::from("games.db3"),
            2,
        );

        tokio::time::timeout(std::time::Duration::from_millis(100), first.cancelled())
            .await
            .expect("superseded request should wake immediately");
        assert!(first.is_cancelled());
        assert!(!second.is_cancelled());
    }

    #[test]
    fn position_search_cache_evicts_least_recently_used_entry() {
        let mut cache = PositionSearchCache::with_capacity(2);
        let first = cache_key(1, "games.db3");
        let second = cache_key(2, "games.db3");
        let third = cache_key(3, "games.db3");

        cache.insert(first.clone(), (vec![], vec![]));
        cache.insert(second.clone(), (vec![], vec![]));
        assert!(cache.get(&first).is_some());
        cache.insert(third.clone(), (vec![], vec![]));

        assert!(cache.get(&first).is_some());
        assert!(cache.get(&second).is_none());
        assert!(cache.get(&third).is_some());
    }

    #[test]
    fn position_search_cache_can_invalidate_one_database() {
        let mut cache = PositionSearchCache::with_capacity(3);
        let first_database = cache_key(1, "games.db3");
        let second_database = cache_key(2, "other.db3");
        cache.insert(first_database.clone(), (vec![], vec![]));
        cache.insert(second_database.clone(), (vec![], vec![]));

        cache.remove_database(Path::new("games.db3"));

        assert!(cache.get(&first_database).is_none());
        assert!(cache.get(&second_database).is_some());
    }

    #[test]
    #[ignore = "requires CHESS_LAB_BENCH_DB pointing to a real indexed database"]
    fn benchmark_real_position_index_scan() {
        let database = PathBuf::from(
            std::env::var("CHESS_LAB_BENCH_DB")
                .expect("set CHESS_LAB_BENCH_DB to an indexed .db3 file"),
        );
        let index = MmapSearchIndex::open(get_index_path(&database)).unwrap();
        let query = PositionQuery::exact_from_fen(
            "r1bqkbnr/pppp1ppp/2n5/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq - 2 3",
        )
        .unwrap();
        let matches = AtomicUsize::new(0);
        let started = Instant::now();

        index.par_iter().for_each(|entry| {
            let end_material: MaterialCount = ByColor {
                white: entry.white_material,
                black: entry.black_material,
            };
            if query.can_reach(&end_material, entry.pawn_home)
                && get_move_after_match(entry.moves, &entry.fen, &query)
                    .unwrap_or(None)
                    .is_some()
            {
                matches.fetch_add(1, Ordering::Relaxed);
            }
        });

        let elapsed = started.elapsed();
        eprintln!(
            "scanned {} games in {:?}; matches={}",
            index.len(),
            elapsed,
            matches.load(Ordering::Relaxed)
        );
        assert!(matches.load(Ordering::Relaxed) > 0);
    }

    #[test]
    #[ignore = "requires CHESS_LAB_BENCH_DB pointing to a real indexed database"]
    fn benchmark_real_position_index_cancellation() {
        let database = PathBuf::from(
            std::env::var("CHESS_LAB_BENCH_DB")
                .expect("set CHESS_LAB_BENCH_DB to an indexed .db3 file"),
        );
        let index = MmapSearchIndex::open(get_index_path(&database)).unwrap();
        let query = PositionQuery::exact_from_fen(
            "r1bqkbnr/pppp1ppp/2n5/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq - 2 3",
        )
        .unwrap();
        let searches = ActivePositionSearches::new();
        let first =
            begin_position_search(&searches, "benchmark-tab".to_string(), database.clone(), 1);
        let scan_started = Instant::now();

        let (scan_result, scan_finished, cancelled_at) = std::thread::scope(|scope| {
            let canceller = scope.spawn(|| {
                std::thread::sleep(std::time::Duration::from_millis(100));
                let cancelled_at = Instant::now();
                let _latest =
                    begin_position_search(&searches, "benchmark-tab".to_string(), database, 2);
                cancelled_at
            });
            let scan_result: Result<(), ()> = index.par_iter().try_for_each(|entry| {
                if first.is_cancelled() {
                    return Err(());
                }
                let end_material: MaterialCount = ByColor {
                    white: entry.white_material,
                    black: entry.black_material,
                };
                if query.can_reach(&end_material, entry.pawn_home) {
                    let _ = get_move_after_match(entry.moves, &entry.fen, &query);
                }
                Ok(())
            });
            let scan_finished = Instant::now();
            (scan_result, scan_finished, canceller.join().unwrap())
        });

        let cancellation_latency = scan_finished.saturating_duration_since(cancelled_at);
        eprintln!(
            "cancelled real scan after {:?}; cancellation latency={:?}",
            scan_finished.duration_since(scan_started),
            cancellation_latency
        );
        assert!(scan_result.is_err());
        assert!(cancellation_latency < std::time::Duration::from_secs(2));
    }

    fn assert_partial_match(fen1: &str, fen2: &str) {
        let query = PositionQuery::partial_from_fen(fen1).unwrap();
        let fen = Fen::from_ascii(fen2.as_bytes()).unwrap();
        let chess = Chess::from_setup(fen.into_setup(), shakmaty::CastlingMode::Chess960).unwrap();
        assert!(query.matches(&chess));
    }

    fn pattern_matches(query: &PositionQuery, fen: &str) -> bool {
        let fen = Fen::from_ascii(fen.as_bytes()).unwrap();
        let chess = Chess::from_setup(fen.into_setup(), shakmaty::CastlingMode::Chess960).unwrap();
        query.matches(&chess)
    }

    #[test]
    fn pattern_requires_empty_squares() {
        // A white bishop on g7 with h6 empty.
        let query = PositionQuery::pattern_from_fen(
            "8/6B1/8/8/8/8/8/8 w - - 0 1",
            &["h6".into()],
            None,
            false,
        )
        .unwrap();
        assert!(pattern_matches(&query, "6k1/6B1/8/8/8/8/8/6K1 w - - 0 1"));
        assert!(!pattern_matches(&query, "6k1/6B1/7p/8/8/8/8/6K1 w - - 0 1"));
    }

    #[test]
    fn pattern_checks_the_side_to_move() {
        let query = PositionQuery::pattern_from_fen(
            "8/8/8/8/8/8/8/6N1 w - - 0 1",
            &[],
            Some("black"),
            false,
        )
        .unwrap();
        assert!(!pattern_matches(&query, "3k4/8/8/8/8/8/4K3/6N1 w - - 0 1"));
        assert!(pattern_matches(&query, "3k4/8/8/8/8/8/4K3/6N1 b - - 0 1"));
    }

    #[test]
    fn pattern_with_exact_material_rejects_extra_pieces() {
        // Rook and pawn on the seventh against rook: kings anywhere.
        let query = PositionQuery::pattern_from_fen("8/P7/8/8/8/8/8/8 w - - 0 1", &[], None, false)
            .unwrap();
        assert!(pattern_matches(&query, "k7/P7/8/8/8/8/6r1/1R4K1 w - - 0 1"));
        // Kings need not be drawn for "only these pieces".
        let exact =
            PositionQuery::pattern_from_fen("8/P7/8/8/8/8/6r1/1R6 w - - 0 1", &[], None, true)
                .unwrap();
        assert!(pattern_matches(&exact, "k7/P7/8/8/8/8/6r1/1R4K1 w - - 0 1"));
        assert!(!pattern_matches(
            &exact,
            "k7/P7/8/8/8/5n2/6r1/1R4K1 w - - 0 1"
        ));
    }

    #[test]
    fn pattern_rejects_a_square_both_full_and_empty() {
        assert!(PositionQuery::pattern_from_fen(
            "8/6B1/8/8/8/8/8/8 w - - 0 1",
            &["g7".into()],
            None,
            false
        )
        .is_err());
        assert!(PositionQuery::pattern_from_fen(
            "8/8/8/8/8/8/8/8 w - - 0 1",
            &["z9".into()],
            None,
            false
        )
        .is_err());
    }

    #[test]
    #[ignore = "requires CHESS_LAB_BENCH_DB pointing to a real indexed database"]
    fn benchmark_real_pattern_scan() {
        let database = PathBuf::from(
            std::env::var("CHESS_LAB_BENCH_DB")
                .expect("set CHESS_LAB_BENCH_DB to an indexed .db3 file"),
        );
        let index = MmapSearchIndex::open(get_index_path(&database)).unwrap();
        // White bishop on g7 against a castled black king (g8), h6 empty: the full replay worst case.
        let query = PositionQuery::pattern_from_fen(
            "6k1/6B1/8/8/8/8/8/8 w - - 0 1",
            &["h6".into()],
            None,
            false,
        )
        .unwrap();
        let matches = AtomicUsize::new(0);
        let started = Instant::now();
        index.par_iter().for_each(|entry| {
            if get_move_after_match(entry.moves, &entry.fen, &query)
                .unwrap_or(None)
                .is_some()
            {
                matches.fetch_add(1, Ordering::Relaxed);
            }
        });
        eprintln!(
            "pattern: scanned {} games in {:?}; matches={}",
            index.len(),
            started.elapsed(),
            matches.load(Ordering::Relaxed)
        );
    }

    #[test]
    #[ignore = "requires CHESS_LAB_BENCH_DB and CHESS_LAB_BENCH_OUT (where to write the pattern index)"]
    fn benchmark_real_pattern_index() {
        let database = PathBuf::from(std::env::var("CHESS_LAB_BENCH_DB").unwrap());
        let out = PathBuf::from(std::env::var("CHESS_LAB_BENCH_OUT").unwrap());
        let index = MmapSearchIndex::open(get_index_path(&database)).unwrap();
        let started = Instant::now();
        super::super::pattern_index::build(
            &index,
            &out,
            "bench",
            &std::sync::atomic::AtomicUsize::new(0),
        )
        .unwrap();
        let built = started.elapsed();
        let size = std::fs::metadata(&out).unwrap().len();
        let patterns = super::super::pattern_index::PatternIndex::open(&out, "bench", index.len())
            .unwrap()
            .unwrap();
        let query = PositionQuery::pattern_from_fen(
            "6k1/6B1/8/8/8/8/8/8 w - - 0 1",
            &["h6".into()],
            None,
            false,
        )
        .unwrap();
        for round in 0..2 {
            let matches = AtomicUsize::new(0);
            let started = Instant::now();
            (0..index.len()).into_par_iter().for_each(|i| {
                let entry = index.get_entry_ref(i).unwrap();
                if find_position_match_direct(patterns.moves(i), &entry.fen, &query, &|| false)
                    .unwrap_or(None)
                    .is_some()
                {
                    matches.fetch_add(1, Ordering::Relaxed);
                }
            });
            eprintln!(
                "pattern index: built in {built:?}, {} MB; scan {round}: {:?}; matches={}",
                size / 1_000_000,
                started.elapsed(),
                matches.load(Ordering::Relaxed)
            );
        }
    }

    #[test]
    fn exact_matches() {
        let query = PositionQuery::exact_from_fen(
            "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1",
        )
        .unwrap();
        let chess = Chess::default();
        assert!(query.matches(&chess));
    }

    #[test]
    fn empty_matches_anything() {
        assert_partial_match(
            "8/8/8/8/8/8/8/8 w - - 0 1",
            "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1",
        );
    }

    #[test]
    fn correct_partial_match() {
        assert_partial_match(
            "8/8/8/8/8/8/8/6N1 w - - 0 1",
            "3k4/8/8/8/8/4P3/3PKP2/6N1 w - - 0 1",
        );
    }

    #[test]
    #[should_panic]
    fn fail_partial_match() {
        assert_partial_match(
            "8/8/8/8/8/8/8/6N1 w - - 0 1",
            "3k4/8/8/8/8/4P3/3PKP2/7N w - - 0 1",
        );
        assert_partial_match(
            "8/8/8/8/8/8/8/6N1 w - - 0 1",
            "3k4/8/8/8/8/4P3/3PKP2/6n1 w - - 0 1",
        );
    }

    #[test]
    fn correct_exact_is_reachable() {
        let query =
            PositionQuery::exact_from_fen("rnbqkb1r/pppp1ppp/5n2/4p3/4P3/2N5/PPPP1PPP/R1BQKBNR")
                .unwrap();
        let chess = Chess::default();
        assert!(query.is_reachable_by(
            &get_material_count(chess.board()),
            get_pawn_home(chess.board())
        ));
    }

    #[test]
    fn correct_partial_is_reachable() {
        let query = PositionQuery::partial_from_fen("8/8/8/8/8/8/8/8").unwrap();
        let chess = Chess::default();
        assert!(query.is_reachable_by(
            &get_material_count(chess.board()),
            get_pawn_home(chess.board())
        ));
    }

    #[test]
    fn correct_partial_can_reach() {
        let query = PositionQuery::partial_from_fen("8/8/8/8/8/8/8/8").unwrap();
        let chess = Chess::default();
        assert!(query.can_reach(
            &get_material_count(chess.board()),
            get_pawn_home(chess.board())
        ));
    }

    #[test]
    fn get_move_after_exact_match_test() {
        let game = vec![12, 12]; // 1. e4 e5

        let query = PositionQuery::exact_from_fen(
            "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1",
        )
        .unwrap();
        let result = get_move_after_match(&game, &None, &query).unwrap();
        assert_eq!(result, Some("e4".to_string()));

        let query = PositionQuery::exact_from_fen(
            "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1",
        )
        .unwrap();
        let result = get_move_after_match(&game, &None, &query).unwrap();
        assert_eq!(result, Some("e5".to_string()));

        let query = PositionQuery::exact_from_fen(
            "rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2",
        )
        .unwrap();
        let result = get_move_after_match(&game, &None, &query).unwrap();
        assert_eq!(result, Some("*".to_string()));
    }

    #[test]
    fn get_move_after_partial_match_test() {
        let game = vec![12, 12]; // 1. e4 e5

        let query = PositionQuery::partial_from_fen("8/pppppppp/8/8/8/8/PPPPPPPP/8").unwrap();
        let result = get_move_after_match(&game, &None, &query).unwrap();
        assert_eq!(result, Some("e4".to_string()));
    }

    #[test]
    fn single_scan_finds_the_same_positions_as_exact_searches() {
        use crate::db::search_index::{SearchGameEntry, SearchIndex};
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("novelty.ecsi");
        let entry = |id, moves: Vec<u8>| SearchGameEntry {
            id,
            white_id: 1,
            black_id: 2,
            date: None,
            result: GameResult::Draw,
            pawn_home: get_pawn_home(&shakmaty::Board::default()),
            white_material: 39,
            black_material: 39,
            white_elo: 0,
            black_elo: 0,
            fen: None,
            moves,
        };
        // Only 1. e4 e5 is in the database.
        SearchIndex {
            entries: vec![entry(1, vec![12, 12])],
        }
        .write_to(&path)
        .unwrap();
        let index = MmapSearchIndex::open(&path).unwrap();

        let fens = [
            "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1",
            "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1",
            "rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2",
            "rnbqkbnr/pppp1ppp/8/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R b KQkq - 1 2",
        ];
        let positions: Vec<Chess> = fens
            .iter()
            .map(|fen| {
                Fen::from_ascii(fen.as_bytes())
                    .unwrap()
                    .into_position(CastlingMode::Standard)
                    .unwrap()
            })
            .collect();
        let found =
            scan_positions_in_index(&index, positions, &|_| true, &|| false, &|_| {}).unwrap();
        assert_eq!(found, vec![true, true, true, false]);
        for (fen, expected) in fens.iter().zip(&found) {
            let query = PositionQuery::exact_from_fen(fen).unwrap();
            let entry = index.get_entry_ref(0).unwrap();
            assert_eq!(
                find_position_match(entry.moves, &entry.fen, &query)
                    .unwrap()
                    .is_some(),
                *expected
            );
        }

        assert!(scan_positions_in_index(
            &index,
            vec![Chess::default()],
            &|_| true,
            &|| true,
            &|_| {}
        )
        .is_err());
        // Games that do not count (e.g. later than the analyzed game) are not prior knowledge.
        assert_eq!(
            scan_positions_in_index(
                &index,
                vec![Chess::default()],
                &|_| false,
                &|| false,
                &|_| {}
            )
            .unwrap(),
            vec![false]
        );
    }

    #[test]
    fn pgn_dates_compare_with_unknown_parts_as_zero() {
        assert_eq!(comparable_date("2024.1.5").as_deref(), Some("2024.01.05"));
        assert_eq!(comparable_date("1990.??.??").as_deref(), Some("1990.00.00"));
        assert_eq!(comparable_date("2001").as_deref(), Some("2001.00.00"));
        assert_eq!(comparable_date("????.??.??"), None);
        assert_eq!(comparable_date("yesterday"), None);
        assert!(comparable_date("1990.05.01").unwrap() < comparable_date("1990.05.02").unwrap());
        // A game known only by year does not count games from that same year as earlier.
        assert!(comparable_date("1990.05.01").unwrap() >= comparable_date("1990.??.??").unwrap());
    }

    #[test]
    fn pawn_structure_match_ignores_pieces_and_requires_exact_pawns() {
        // Same pawns as after 1. e4 e5, with every other piece moved or removed.
        let query =
            PositionQuery::pawns_from_fen("4k3/pppp1ppp/2n5/4p3/4P3/5N2/PPPP1PPP/4K3 b - - 0 1")
                .unwrap();
        let start = Chess::default();
        assert!(!query.matches(&start));
        let after: Chess =
            Fen::from_ascii(b"rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2")
                .unwrap()
                .into_position(CastlingMode::Standard)
                .unwrap();
        assert!(query.matches(&after));
        // Extra pawns are not the same structure, unlike a partial search.
        let after_e4: Chess =
            Fen::from_ascii(b"rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1")
                .unwrap()
                .into_position(CastlingMode::Standard)
                .unwrap();
        assert!(!query.matches(&after_e4));

        let game = vec![12, 12]; // 1. e4 e5
        assert_eq!(
            find_position_match(&game, &None, &query).unwrap(),
            Some((2, "*".into()))
        );
    }

    #[test]
    fn exact_match_preserves_castling_and_legal_en_passant() {
        let initial = Chess::default();
        let without =
            PositionQuery::exact_from_fen("rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w - - 0 1")
                .unwrap();
        assert!(!without.matches(&initial));
        let with_ep = PositionQuery::exact_from_fen("4k3/8/8/3pP3/8/8/8/4K3 w - d6 0 1").unwrap();
        let no_ep: Chess = Fen::from_ascii(b"4k3/8/8/3pP3/8/8/8/4K3 w - - 0 1")
            .unwrap()
            .into_position(CastlingMode::Standard)
            .unwrap();
        assert!(!with_ep.matches(&no_ep));
    }

    #[test]
    fn position_match_returns_first_ply_and_handles_final_position() {
        let query = PositionQuery::exact_from_fen(
            "rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 37 80",
        )
        .unwrap();
        assert_eq!(
            find_position_match(&[12, 12], &None, &query).unwrap(),
            Some((2, "*".into()))
        );
    }
}
