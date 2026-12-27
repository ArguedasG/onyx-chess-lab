//! Next moves of many exact positions, read in one pass over the search index.
//!
//! The Build tab needs the moves of every position of a repertoire. Asking `query_position` for
//! each one reads the whole database every time; here each game is replayed once for all of them.
//! Only the statistics are kept (no list of games), so thousands of positions stay in memory.
use super::{
    encoding::{decode_move, iter_mainline_move_bytes},
    get_material_count, get_pawn_home,
    position_query::{canonical_query, fingerprint, open_index, preempt_background_searches},
    search::{begin_position_search, is_end_reachable, is_material_reachable, PositionStats},
    search_index::GameResult,
    GameQuery, MaterialCount, MmapSearchIndex, PositionQueryJs,
};
use crate::{error::Error, AppState};
use rayon::prelude::*;
use shakmaty::{fen::Fen, san::SanPlus, ByColor, CastlingMode, Chess, FromSetup, Position, Role};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{atomic::Ordering, Mutex},
    time::{Duration, Instant},
};
use tauri::Manager;

/// Positions per call; the caller splits longer lists.
const MAX_POSITIONS: usize = 2000;
const MAX_CACHED_POSITIONS: usize = 20_000;
const SCAN_BATCH: usize = 65_536;
/// Slot of the games that end in the position; the others are the encoded next move (a byte).
const GAME_END: usize = 256;
const SLOTS: usize = GAME_END + 1;

/// White wins, draws, black wins and games without a result.
type Counts = [u32; 4];

fn invalid(message: &str) -> Error {
    std::io::Error::other(message).into()
}

/// The moves already read from one revision of one database.
#[derive(Default)]
pub struct PositionMovesCache {
    database: PathBuf,
    fingerprint: String,
    moves: HashMap<String, Vec<PositionStats>>,
}

impl PositionMovesCache {
    fn get(&self, database: &Path, fingerprint: &str, fen: &str) -> Option<Vec<PositionStats>> {
        (self.database == database && self.fingerprint == fingerprint)
            .then(|| self.moves.get(fen).cloned())
            .flatten()
    }

    fn insert(
        &mut self,
        database: &Path,
        fingerprint: &str,
        found: &HashMap<String, Vec<PositionStats>>,
    ) {
        if self.database != database
            || self.fingerprint != fingerprint
            || self.moves.len() + found.len() > MAX_CACHED_POSITIONS
        {
            self.moves.clear();
            self.database = database.into();
            self.fingerprint = fingerprint.into();
        }
        self.moves.extend(
            found
                .iter()
                .map(|(fen, moves)| (fen.clone(), moves.clone())),
        );
    }

    pub(super) fn remove_database(&mut self, database: &Path) {
        if self.database == database {
            *self = Self::default();
        }
    }
}

fn canonical_fen(fen: &str) -> Result<String, Error> {
    let query = canonical_query(GameQuery {
        position: Some(PositionQueryJs {
            fen: fen.into(),
            type_: "exact".into(),
            ..Default::default()
        }),
        ..Default::default()
    })?;
    Ok(query.position.unwrap().fen)
}

fn parse(fen: &str) -> Result<Chess, Error> {
    let setup = Fen::from_ascii(fen.as_bytes())?.into_setup();
    let mode = CastlingMode::detect(&setup);
    Ok(Chess::from_setup(setup, mode)?)
}

/// The positions looked for, with quick tests to leave most of the games early.
struct Targets {
    indexes: HashMap<Chess, usize>,
    /// Distinct pawn homes and material of the targets, which decide if a game can reach them.
    groups: Vec<(u16, MaterialCount)>,
    /// One bit per hash of the occupied squares: most positions of a game are ruled out here.
    occupied: Vec<u64>,
}

fn group_of(chess: &Chess) -> (u16, MaterialCount) {
    (
        get_pawn_home(chess.board()),
        get_material_count(chess.board()),
    )
}

fn occupied_bit(chess: &Chess) -> (usize, u64) {
    let hash = chess
        .board()
        .occupied()
        .0
        .wrapping_mul(0x9E37_79B9_7F4A_7C15)
        >> 48;
    ((hash >> 6) as usize, 1 << (hash & 63))
}

impl Targets {
    fn new(positions: &[Chess]) -> Self {
        let mut occupied = vec![0; 1024];
        let mut groups: Vec<(u16, MaterialCount)> = Vec::new();
        for chess in positions {
            let (word, bit) = occupied_bit(chess);
            occupied[word] |= bit;
            let group = group_of(chess);
            if !groups.contains(&group) {
                groups.push(group);
            }
        }
        Self {
            indexes: positions.iter().cloned().zip(0..).collect(),
            groups,
            occupied,
        }
    }

    fn find(&self, chess: &Chess) -> Option<usize> {
        let (word, bit) = occupied_bit(chess);
        if self.occupied[word] & bit == 0 {
            return None;
        }
        self.indexes.get(chess).copied()
    }
}

/// The moves played from each position (different ones), counting every game once per position,
/// as `query_position` does.
fn scan_moves(
    index: &MmapSearchIndex,
    positions: &[Chess],
    cancelled: &(impl Fn() -> bool + Sync),
) -> Result<Vec<Vec<PositionStats>>, Error> {
    let targets = Targets::new(positions);
    let totals: Mutex<Vec<Counts>> = Mutex::new(vec![[0; 4]; positions.len() * SLOTS]);
    (0..index.len().div_ceil(SCAN_BATCH))
        .into_par_iter()
        .try_for_each(|batch| -> Result<(), Error> {
            let mut counts: Vec<Counts> = vec![[0; 4]; positions.len() * SLOTS];
            // Groups the game can still reach and positions it already went through.
            let mut open: Vec<(u16, MaterialCount)> = Vec::new();
            let mut seen: Vec<usize> = Vec::new();
            let start = batch * SCAN_BATCH;
            for i in start..(start + SCAN_BATCH).min(index.len()) {
                if cancelled() {
                    return Err(Error::SearchCancelled);
                }
                let entry = index.get_entry_ref(i).unwrap();
                let end = ByColor {
                    white: entry.white_material,
                    black: entry.black_material,
                };
                // The final state of the game rules positions out, one by one: the count of a
                // position must not depend on the others looked for with it.
                let leads_here = |(pawn_home, material): &(u16, MaterialCount)| {
                    is_end_reachable(entry.pawn_home, *pawn_home)
                        && is_material_reachable(&end, material)
                };
                open.clear();
                open.extend(targets.groups.iter().filter(|group| leads_here(group)));
                if open.is_empty() {
                    continue;
                }
                let mut chess = match entry.fen {
                    None => Chess::default(),
                    Some(fen) => match parse(fen) {
                        Ok(chess) => chess,
                        Err(_) => continue,
                    },
                };
                let result = match entry.result {
                    GameResult::WhiteWin => 0,
                    GameResult::Draw => 1,
                    GameResult::BlackWin => 2,
                    _ => 3,
                };
                seen.clear();
                let mut moves = iter_mainline_move_bytes(entry.moves);
                loop {
                    let next = moves.next();
                    if let Some(target) = targets.find(&chess) {
                        if !seen.contains(&target) && leads_here(&group_of(&chess)) {
                            seen.push(target);
                            let slot = next.map_or(GAME_END, usize::from);
                            counts[target * SLOTS + slot][result] += 1;
                        }
                    }
                    let Some(m) = next.and_then(|byte| decode_move(byte, &chess)) else {
                        break;
                    };
                    chess.play_unchecked(&m);
                    if m.is_capture() || m.role() == Role::Pawn || m.is_promotion() {
                        let (pawn_home, material) = group_of(&chess);
                        open.retain(|(target_home, target_material)| {
                            is_end_reachable(*target_home, pawn_home)
                                && is_material_reachable(target_material, &material)
                        });
                        if open.is_empty() {
                            break;
                        }
                    }
                }
            }
            let mut totals = totals.lock().unwrap();
            for (total, count) in totals.iter_mut().zip(&counts) {
                for (total, count) in total.iter_mut().zip(count) {
                    *total += count;
                }
            }
            Ok(())
        })?;
    let totals = totals.into_inner().unwrap();
    Ok(positions
        .iter()
        .zip(totals.chunks_exact(SLOTS))
        .map(|(chess, slots)| {
            slots
                .iter()
                .enumerate()
                .filter(|(_, counts)| counts.iter().any(|&count| count > 0))
                .filter_map(|(slot, counts)| {
                    let move_ = if slot == GAME_END {
                        "*".to_string()
                    } else {
                        // A move that cannot be played comes from a damaged game: not counted.
                        let m = decode_move(slot as u8, chess)?;
                        SanPlus::from_move(chess.clone(), &m).to_string()
                    };
                    let [white, draw, black, unknown] = counts.map(|count| count as i32);
                    Some(PositionStats {
                        move_,
                        white,
                        draw,
                        black,
                        unknown,
                    })
                })
                .collect()
        })
        .collect())
}

/// The moves played from each of `fens`, in the same order. Background requests wait for the
/// interactive searches and are preempted by them ("Search preempted": ask again).
#[tauri::command]
#[specta::specta]
pub async fn query_position_moves(
    file: PathBuf,
    fens: Vec<String>,
    tab_id: String,
    background: bool,
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
) -> Result<Vec<Vec<PositionStats>>, Error> {
    if fens.len() > MAX_POSITIONS {
        return Err(invalid("Too many positions"));
    }
    let file = file.canonicalize()?;
    let keys = fens
        .iter()
        .map(|fen| canonical_fen(fen))
        .collect::<Result<Vec<_>, _>>()?;
    let known = |revision: &str| -> HashMap<String, Vec<PositionStats>> {
        let cache = state.position_moves.lock().unwrap();
        keys.iter()
            .filter_map(|key| Some((key.clone(), cache.get(&file, revision, key)?)))
            .collect()
    };
    let in_order = |found: HashMap<String, Vec<PositionStats>>| -> Vec<Vec<PositionStats>> {
        keys.iter().map(|key| found[key].clone()).collect()
    };
    // Known positions answer at once, without stopping a search that is running. There is no
    // fingerprint while the index is missing: it is built below.
    if let Ok(revision) = fingerprint(&file) {
        let found = known(&revision);
        if keys.iter().all(|key| found.contains_key(key)) {
            return Ok(in_order(found));
        }
    }

    let sequence = state
        .position_search_sequence
        .fetch_add(1, Ordering::Relaxed)
        + 1;
    let request = begin_position_search(
        &state.active_position_searches,
        tab_id.clone(),
        file.clone(),
        sequence,
    );
    request
        .cancellation
        .background
        .store(background, Ordering::Release);
    if !background {
        preempt_background_searches(&state.active_position_searches);
    }
    let run = async {
        let _background_permit = if background {
            while state
                .active_position_searches
                .iter()
                .any(|s| s.key() != &tab_id && !s.background.load(Ordering::Acquire))
            {
                tokio::select! {
                    _ = tokio::time::sleep(Duration::from_millis(25)) => {},
                    _ = request.cancelled() => return Err(Error::SearchCancelled),
                }
            }
            Some(tokio::select! {
                permit = state.background_position_request.acquire() => permit.unwrap(),
                _ = request.cancelled() => return Err(Error::SearchCancelled),
            })
        } else {
            None
        };
        let _permit = tokio::select! {
            permit = state.new_request.acquire() => permit.unwrap(),
            _ = request.cancelled() => return Err(Error::SearchCancelled),
        };
        let build_lock = tokio::select! {
            lock = state.position_index_build.lock() => lock,
            _ = request.cancelled() => return Err(Error::SearchCancelled),
        };
        let index_app = app.clone();
        let index_file = file.clone();
        let flag = request.cancellation.clone();
        let index = tauri::async_runtime::spawn_blocking(move || {
            open_index(
                &index_file,
                &index_app.state::<AppState>(),
                &|| flag.cancelled.load(Ordering::Acquire),
                &|_| {},
            )
        })
        .await
        .map_err(|e| invalid(&e.to_string()))??;
        drop(build_lock);
        request.ensure_active("moves-index")?;

        let revision = fingerprint(&file)?;
        // Read again: another request may have found them while this one waited.
        let mut found = known(&revision);
        let mut missing: Vec<String> = keys
            .iter()
            .filter(|key| !found.contains_key(*key))
            .cloned()
            .collect();
        missing.sort();
        missing.dedup();
        let positions = missing
            .iter()
            .map(|fen| parse(fen))
            .collect::<Result<Vec<_>, _>>()?;
        let flag = request.cancellation.clone();
        let started = Instant::now();
        let moves = tauri::async_runtime::spawn_blocking(move || {
            scan_moves(&index, &positions, &|| {
                flag.cancelled.load(Ordering::Acquire)
            })
        })
        .await
        .map_err(|e| invalid(&e.to_string()))??;
        request.ensure_active("moves-scan")?;
        if fingerprint(&file)? != revision {
            return Err(invalid("Position query expired"));
        }
        log::info!(
            "position moves positions={} scan_ms={}",
            missing.len(),
            started.elapsed().as_millis()
        );
        let new: HashMap<_, _> = missing.into_iter().zip(moves).collect();
        state
            .position_moves
            .lock()
            .unwrap()
            .insert(&file, &revision, &new);
        found.extend(new);
        Ok(in_order(found))
    }
    .await;
    if request.cancellation.preempted.load(Ordering::Acquire) {
        return Err(invalid("Search preempted"));
    }
    run
}

#[cfg(test)]
mod tests {
    use super::*;
    use shakmaty::EnPassantMode;

    /// Varied legal games: at each ply, a move picked from the first legal ones, so that many
    /// games share positions. Returns every position they go through.
    fn varied_games(count: i32) -> (tempfile::TempDir, PathBuf, AppState, Vec<String>) {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("varied.db3");
        let mut db = rusqlite::Connection::open(&path).unwrap();
        db.execute_batch(include_str!("create.sql")).unwrap();
        let tx = db.transaction().unwrap();
        let mut fens = Vec::new();
        for id in 1..=count {
            let mut chess = Chess::default();
            let mut bytes = Vec::new();
            for ply in 0..(20 + id as usize % 30) {
                fens.push(Fen::from_position(chess.clone(), EnPassantMode::Legal).to_string());
                let legal = chess.legal_moves();
                if legal.is_empty() {
                    break;
                }
                let spread = if ply < 6 { 2 } else { legal.len() };
                let pick = (id as usize * 7 + ply * 13 + id as usize / (ply + 1)) % spread;
                bytes.push(pick as u8);
                chess.play_unchecked(&legal[pick]);
            }
            fens.push(Fen::from_position(chess.clone(), EnPassantMode::Legal).to_string());
            let material = get_material_count(chess.board());
            let result = ["1-0", "0-1", "1/2-1/2", "*"][id as usize % 4];
            tx.execute("INSERT INTO Games (ID,EventID,SiteID,WhiteID,BlackID,Date,WhiteElo,BlackElo,WhiteMaterial,BlackMaterial,Result,PlyCount,Moves,PawnHome) VALUES (?1,0,0,0,0,NULL,2400,2300,?2,?3,?4,?5,?6,?7)",
                rusqlite::params![id, material.white, material.black, result, bytes.len() as i32, bytes, get_pawn_home(chess.board())]).unwrap();
        }
        // Knights out and back: a game goes through the initial position twice but counts once.
        let mut chess = Chess::default();
        let mut bytes = Vec::new();
        for uci in ["g1f3", "g8f6", "f3g1", "f6g8", "e2e4"] {
            let m = uci
                .parse::<shakmaty::uci::UciMove>()
                .unwrap()
                .to_move(&chess)
                .unwrap();
            bytes.push(chess.legal_moves().iter().position(|x| *x == m).unwrap() as u8);
            chess.play_unchecked(&m);
        }
        tx.execute("INSERT INTO Games (ID,EventID,SiteID,WhiteID,BlackID,Date,WhiteElo,BlackElo,WhiteMaterial,BlackMaterial,Result,PlyCount,Moves,PawnHome) VALUES (?1,0,0,0,0,NULL,2400,2300,39,39,'1-0',5,?2,?3)",
            rusqlite::params![count + 1, bytes, get_pawn_home(chess.board())]).unwrap();
        tx.commit().unwrap();
        drop(db);
        fens.sort();
        fens.dedup();
        (dir, path, AppState::default(), fens)
    }

    fn sorted(mut moves: Vec<PositionStats>) -> Vec<(String, i32, i32, i32, i32)> {
        moves.sort_by(|a, b| a.move_.cmp(&b.move_));
        moves
            .into_iter()
            .map(|m| (m.move_, m.white, m.draw, m.black, m.unknown))
            .collect()
    }

    #[test]
    fn one_pass_gives_the_same_moves_as_a_search_per_position() {
        let (_dir, path, state, fens) = varied_games(120);
        let index = open_index(&path, &state, &|| false, &|_| {}).unwrap();
        let mut keys: Vec<String> = fens.iter().map(|fen| canonical_fen(fen).unwrap()).collect();
        keys.sort();
        keys.dedup();
        let start = keys
            .iter()
            .position(|fen| fen.starts_with("rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w"));
        // A sample, with the initial position in it.
        let keys: Vec<String> = keys
            .into_iter()
            .skip(start.unwrap() % 5)
            .step_by(5)
            .collect();
        let positions: Vec<Chess> = keys.iter().map(|fen| parse(fen).unwrap()).collect();
        let all = scan_moves(&index, &positions, &|| false).unwrap();
        let (mut shared, mut found) = (0, 0);
        for (fen, moves) in keys.iter().zip(all) {
            let single = super::super::position_query::tests::snapshot(
                &path,
                &state,
                GameQuery::new().position(PositionQueryJs {
                    fen: fen.clone(),
                    type_: "exact".into(),
                    ..Default::default()
                }),
            );
            shared += usize::from(moves.len() > 1);
            found += usize::from(!moves.is_empty());
            assert_eq!(
                sorted(moves),
                sorted(single.summary.openings.clone()),
                "{fen}"
            );
        }
        // Not all: a game that ends with more material (a promotion) is left out by both searches.
        assert!(found > positions.len() * 9 / 10 && shared > 3);
        assert!(matches!(
            scan_moves(&index, &positions, &|| true),
            Err(Error::SearchCancelled)
        ));
    }

    #[test]
    fn cache_keeps_one_revision_of_one_database() {
        let found = |fen: &str| HashMap::from([(fen.to_string(), Vec::new())]);
        let (a, b) = (Path::new("a.db3"), Path::new("b.db3"));
        let mut cache = PositionMovesCache::default();
        cache.insert(a, "1", &found("x"));
        cache.insert(a, "1", &found("y"));
        assert!(cache.get(a, "1", "x").is_some() && cache.get(a, "1", "y").is_some());
        assert!(cache.get(a, "2", "x").is_none() && cache.get(b, "1", "x").is_none());
        cache.insert(a, "2", &found("z"));
        assert!(cache.get(a, "1", "x").is_none() && cache.get(a, "2", "x").is_none());
        cache.remove_database(b);
        assert!(cache.get(a, "2", "z").is_some());
        cache.remove_database(a);
        assert!(cache.get(a, "2", "z").is_none());
    }

    #[test]
    #[ignore = "read-only measurement; requires CHESS_LAB_BENCH_DB"]
    fn benchmark_position_moves() {
        let path = PathBuf::from(std::env::var("CHESS_LAB_BENCH_DB").unwrap());
        let index = MmapSearchIndex::open(super::super::get_index_path(&path)).unwrap();
        // The positions most games go through, as in a wide repertoire.
        let mut positions = vec![Chess::default()];
        let mut frontier = positions.clone();
        while positions.len() < 1000 {
            let moves = scan_moves(&index, &frontier, &|| false).unwrap();
            let mut next = Vec::new();
            for (chess, mut stats) in frontier.iter().zip(moves) {
                stats.retain(|m| m.move_ != "*");
                stats.sort_by_key(|m| -(m.white + m.draw + m.black + m.unknown));
                for stat in stats.iter().take(4) {
                    let san: SanPlus = stat.move_.parse().unwrap();
                    let mut child = chess.clone();
                    child.play_unchecked(&san.san.to_move(chess).unwrap());
                    if !positions.contains(&child) {
                        positions.push(child.clone());
                        next.push(child);
                    }
                }
            }
            frontier = next;
        }
        for count in [1, 1, 10, 53, 200, 1000] {
            let started = Instant::now();
            scan_moves(&index, &positions[..count], &|| false).unwrap();
            eprintln!(
                "positions={count} scan_ms={}",
                started.elapsed().as_millis()
            );
        }
    }
}
