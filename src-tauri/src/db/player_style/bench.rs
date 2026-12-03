//! Twin evaluation bench (I-67, market study 3): how well Maia, the twin's fit and Stockfish
//! predict a real player's moves, measured the way the twin measures itself (`measure_player_style`)
//! but from a PGN and with more detail: first choice, top 3 and log-likelihood, a sweep of Maia
//! ratings, and the gain of the rating, the temperature and the style kept apart.
//!
//! It runs in short lots whose work adds up: Maia's answers are kept per rating in the output
//! folder, so a lot stopped by its time budget goes on where it was. The summary is rewritten at
//! the end of every lot with the ratings already complete.
//!
//! - `ONYX_BENCH_PGN`: the player's games; `ONYX_BENCH_PLAYER`: their name as in the PGN
//!   (aliases separated by `|`, case ignored); `ONYX_BENCH_OUT`: results folder.
//! - `ONYX_MAIA_PATH` and `ONYX_MAIA_ARGS` (separated by `|`): the managed Maia 3 launcher.
//! - Optional: `ONYX_BENCH_LAST_GAMES` (only the most recent games); `ONYX_TOBY_PATH` (Toby 2, on the test positions; `ONYX_TOBY_SOURCE`, by default
//!   `Chess.com Blitz`, `ONYX_TOBY_TC`, by default `Blitz`, and `ONYX_TOBY_BASE` /
//!   `ONYX_TOBY_INC` in seconds); `ONYX_STOCKFISH_PATH` and `ONYX_BENCH_SF_NODES` (200000); `ONYX_BENCH_ELO` (the
//!   baseline, by default the median rating of the player in the PGN); `ONYX_BENCH_ELOS` (ratings
//!   separated by `|`, by default the baseline and ±100…±400); `ONYX_BENCH_MAX_POSITIONS` (2000);
//!   `ONYX_BENCH_MINUTES` (12).
//! - `cargo test --release twin_bench -- --ignored --nocapture`.

use std::{
    collections::BTreeMap,
    fmt::Write as _,
    fs,
    io::Write as _,
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

use pgn_reader::BufferedReader;
use serde::{Deserialize, Serialize};
use vampirc_uci::{UciInfoAttribute, UciMessage};

use super::*;
use crate::db::{Importer, TempGame};

/// Share of the most recent games left out to check the fit, with a minimum.
const TEST_SHARE: f32 = 0.2;
const MIN_TEST_GAMES: usize = 5;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
struct BenchPosition {
    game: usize,
    moves: Vec<String>,
    played: String,
    opponent_elo: Option<i32>,
    test: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct BenchGame {
    date: String,
    opponent: String,
    player_white: bool,
    player_elo: Option<i32>,
    opponent_elo: Option<i32>,
    test: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct BenchSetup {
    pgn: String,
    player: String,
    baseline: u32,
    games: Vec<BenchGame>,
    positions: Vec<BenchPosition>,
}

/// One answer of an engine for a position: its moves, most likely or best first.
#[derive(Debug, Clone, Serialize, Deserialize)]
struct Answer {
    index: usize,
    moves: Vec<(String, f32)>,
}

fn env(name: &str) -> String {
    std::env::var(name).unwrap_or_else(|_| panic!("{name} is required"))
}

fn env_or<T: std::str::FromStr>(name: &str, default: T) -> T {
    std::env::var(name)
        .ok()
        .and_then(|value| value.trim().parse().ok())
        .unwrap_or(default)
}

fn read_games(pgn: &Path, aliases: &[String]) -> Vec<(TempGame, bool)> {
    let bytes = fs::read(pgn).expect("ONYX_BENCH_PGN can be read");
    let mut importer = Importer::new(None);
    let is_player = |name: &Option<String>| {
        name.as_deref().is_some_and(|name| {
            aliases
                .iter()
                .any(|alias| alias == &name.trim().to_lowercase())
        })
    };
    BufferedReader::new(bytes.as_slice())
        .into_iter(&mut importer)
        .flatten()
        .flatten()
        .filter(|game| game.fen.is_none())
        .filter_map(|game| {
            let white = is_player(&game.white_name);
            let black = is_player(&game.black_name);
            (white != black).then_some((game, white))
        })
        .collect()
}

fn median(mut values: Vec<i32>) -> Option<i32> {
    values.sort_unstable();
    values.get(values.len() / 2).copied()
}

/// Games sorted by date, the most recent share marked as test, and the positions measured.
fn build_setup(pgn: &Path, player: &str, max_positions: usize) -> BenchSetup {
    let aliases: Vec<String> = player
        .split('|')
        .map(|alias| alias.trim().to_lowercase())
        .filter(|alias| !alias.is_empty())
        .collect();
    let mut games = read_games(pgn, &aliases);
    assert!(
        !games.is_empty(),
        "no game of {player} in the PGN (check the name as it appears in White/Black)"
    );
    // Stable: games without a date keep the PGN order.
    // Unknown parts of a date ("????.??.??") count as the oldest.
    let date_key = |game: &TempGame| game.date.clone().unwrap_or_default().replace('?', "0");
    games.sort_by_key(|(game, _)| date_key(game));
    // `ONYX_BENCH_LAST_GAMES`: only the most recent games, for players whose level changed.
    let last: usize = env_or("ONYX_BENCH_LAST_GAMES", 0);
    if last > 0 && games.len() > last {
        games.drain(..games.len() - last);
    }
    let test_games = ((games.len() as f32 * TEST_SHARE).ceil() as usize)
        .max(MIN_TEST_GAMES)
        .min(games.len() / 2);
    let first_test = games.len() - test_games;

    let mut bench_games = Vec::new();
    let mut train = Vec::new();
    let mut test = Vec::new();
    for (index, (game, player_white)) in games.iter().enumerate() {
        let is_test = index >= first_test;
        let (player_elo, opponent_elo, opponent) = if *player_white {
            (game.white_elo, game.black_elo, game.black_name.clone())
        } else {
            (game.black_elo, game.white_elo, game.white_name.clone())
        };
        bench_games.push(BenchGame {
            date: game.date.clone().unwrap_or_default(),
            opponent: opponent.unwrap_or_default(),
            player_white: *player_white,
            player_elo,
            opponent_elo,
            test: is_test,
        });
        let reference = StyleGameRef {
            file: PathBuf::new(),
            id: index as i32,
            player_white: *player_white,
            opponent_elo,
            test: is_test,
        };
        for position in positions_of_game(&game.moves, &reference, 0) {
            let position = BenchPosition {
                game: index,
                moves: position.moves,
                played: position.played,
                opponent_elo: position.opponent_elo,
                test: is_test,
            };
            if is_test {
                test.push(position);
            } else {
                train.push(position);
            }
        }
    }
    // Keep a quarter for the test at most and the most recent training positions.
    let test_cap = (max_positions / 4).max(1);
    test.truncate(test_cap);
    let train_cap = max_positions.saturating_sub(test.len());
    let skip = train.len().saturating_sub(train_cap);
    let mut positions: Vec<BenchPosition> = train.into_iter().skip(skip).collect();
    positions.extend(test);

    let ratings: Vec<i32> = games
        .iter()
        .filter_map(|(game, white)| {
            if *white {
                game.white_elo
            } else {
                game.black_elo
            }
        })
        .collect();
    let baseline = env_or::<u32>("ONYX_BENCH_ELO", 0);
    let baseline = if baseline > 0 {
        baseline
    } else {
        median(ratings).expect("no rating in the PGN: set ONYX_BENCH_ELO") as u32
    }
    .clamp(600, 2600);
    BenchSetup {
        pgn: pgn.display().to_string(),
        player: player.to_string(),
        baseline,
        games: bench_games,
        positions,
    }
}

fn load_setup(out: &Path, pgn: &Path, player: &str, max_positions: usize) -> BenchSetup {
    let file = out.join("positions.json");
    if let Ok(text) = fs::read_to_string(&file) {
        let setup: BenchSetup = serde_json::from_str(&text).expect("positions.json is valid");
        assert!(
            setup.pgn == pgn.display().to_string() && setup.player == player,
            "{} belongs to another PGN or player: use another ONYX_BENCH_OUT",
            file.display()
        );
        return setup;
    }
    let setup = build_setup(pgn, player, max_positions);
    fs::write(&file, serde_json::to_string(&setup).unwrap()).unwrap();
    setup
}

fn ratings_of(baseline: u32) -> Vec<u32> {
    if let Ok(list) = std::env::var("ONYX_BENCH_ELOS") {
        let mut ratings: Vec<u32> = if maia_tag().is_empty() {
            vec![baseline]
        } else {
            Vec::new()
        };
        for elo in list
            .split('|')
            .filter_map(|elo| elo.trim().parse::<u32>().ok())
        {
            let elo = elo.clamp(600, 2600);
            if !ratings.contains(&elo) {
                ratings.push(elo);
            }
        }
        return ratings;
    }
    // The nearest ratings first, so a short lot measures the most useful ones.
    let mut ratings = vec![baseline];
    for step in 1..=4 {
        for sign in [-1, 1] {
            let elo = (baseline as i32 + sign * step * 100).clamp(600, 2600) as u32;
            if !ratings.contains(&elo) {
                ratings.push(elo);
            }
        }
    }
    ratings
}

fn read_answers(file: &Path) -> BTreeMap<usize, Vec<(String, f32)>> {
    fs::read_to_string(file)
        .unwrap_or_default()
        .lines()
        .filter_map(|line| serde_json::from_str::<Answer>(line).ok())
        .map(|answer| (answer.index, answer.moves))
        .collect()
}

fn append_answer(file: &Path, answer: &Answer) {
    let mut handle = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(file)
        .unwrap();
    writeln!(handle, "{}", serde_json::to_string(answer).unwrap()).unwrap();
}

fn maia_file(out: &Path, tag: &str, elo: u32) -> PathBuf {
    out.join(format!("maia{tag}-{elo}.jsonl"))
}

/// Another Maia 3 size (`ONYX_BENCH_MAIA_TAG`, such as `23m`): its answers go to their own files and
/// only the ratings of `ONYX_BENCH_ELOS` are measured.
fn maia_tag() -> String {
    std::env::var("ONYX_BENCH_MAIA_TAG").unwrap_or_default()
}

/// `ONYX_BENCH_TEST_ONLY=1`: Maia measures only the test positions (to compare models).
fn test_only() -> bool {
    std::env::var("ONYX_BENCH_TEST_ONLY").is_ok_and(|value| value == "1")
}

async fn start_maia() -> BaseEngine {
    let maia_path = PathBuf::from(env("ONYX_MAIA_PATH"));
    let maia_args: Vec<String> = std::env::var("ONYX_MAIA_ARGS")
        .unwrap_or_default()
        .split('|')
        .filter(|arg| !arg.is_empty())
        .map(str::to_string)
        .collect();
    let scripts = std::env::temp_dir().join("onyx-twin-bench");
    let (program, args) = policy_launch(&maia_path, &maia_args, &scripts)
        .unwrap()
        .expect("the Maia launcher has its Python next to it");
    let mut maia = BaseEngine::spawn(program, &args).await.unwrap();
    maia.init_uci().await.unwrap();
    maia.set_option_if_supported("MultiPV", "1").await.unwrap();
    maia
}

/// Maia's policy for every position at each rating, until the deadline. Returns whether all of
/// them are complete.
async fn run_maia(out: &Path, setup: &BenchSetup, ratings: &[u32], deadline: Instant) -> bool {
    let mut maia: Option<BaseEngine> = None;
    for &elo in ratings {
        let file = maia_file(out, &maia_tag(), elo);
        let done = read_answers(&file);
        let needed = if test_only() {
            setup.positions.iter().filter(|p| p.test).count()
        } else {
            setup.positions.len()
        };
        if done.len() >= needed {
            continue;
        }
        if maia.is_none() {
            maia = Some(start_maia().await);
        }
        let engine = maia.as_mut().unwrap();
        engine
            .set_option_if_supported("SelfElo", elo)
            .await
            .unwrap();
        engine.set_option_if_supported("Elo", elo).await.unwrap();
        engine.new_game().await.unwrap();
        let started = Instant::now();
        let mut measured = 0;
        let mut opponent: Option<i32> = None;
        for (index, position) in setup.positions.iter().enumerate() {
            if done.contains_key(&index) || (test_only() && !position.test) {
                continue;
            }
            if Instant::now() >= deadline {
                println!("time budget reached at {elo}: run the lot again to go on");
                if let Some(mut engine) = maia.take() {
                    let _ = engine.quit().await;
                }
                return false;
            }
            let opponent_elo = position.opponent_elo.map(|elo| elo.clamp(600, 2600));
            if opponent_elo != opponent {
                if let Some(elo) = opponent_elo {
                    engine
                        .set_option_if_supported("OppoElo", elo)
                        .await
                        .unwrap();
                }
                opponent = opponent_elo;
            }
            engine
                .set_position(START_FEN, &position.moves)
                .await
                .unwrap();
            engine.go(&GoMode::Depth(1)).await.unwrap();
            let (_, policy) = wait_for_maia_move(engine).await.unwrap();
            let policy = policy.expect("Maia did not report its probabilities");
            append_answer(
                &file,
                &Answer {
                    index,
                    moves: policy.into_iter().map(|c| (c.uci, c.probability)).collect(),
                },
            );
            measured += 1;
        }
        println!(
            "Maia {elo}: {measured} positions in {:.0} s",
            started.elapsed().as_secs_f32()
        );
    }
    if let Some(mut engine) = maia {
        let _ = engine.quit().await;
    }
    true
}

/// Stockfish's three best moves on the test positions, until the deadline.
async fn run_stockfish(out: &Path, setup: &BenchSetup, deadline: Instant) -> bool {
    let Ok(path) = std::env::var("ONYX_STOCKFISH_PATH") else {
        return true;
    };
    let nodes: u32 = env_or("ONYX_BENCH_SF_NODES", 200_000);
    let file = out.join("stockfish.jsonl");
    let done = read_answers(&file);
    let pending: Vec<usize> = (0..setup.positions.len())
        .filter(|&index| setup.positions[index].test && !done.contains_key(&index))
        .collect();
    if pending.is_empty() {
        return true;
    }
    let mut engine = BaseEngine::spawn(PathBuf::from(path), &[]).await.unwrap();
    engine.init_uci().await.unwrap();
    engine.set_option("Threads", 1).await.unwrap();
    engine.set_option("Hash", 64).await.unwrap();
    engine.set_option("MultiPV", 3).await.unwrap();
    let started = Instant::now();
    for index in pending {
        if Instant::now() >= deadline {
            println!("time budget reached in Stockfish: run the lot again to go on");
            let _ = engine.quit().await;
            return false;
        }
        let position = &setup.positions[index];
        engine
            .set_position(START_FEN, &position.moves)
            .await
            .unwrap();
        engine.go(&GoMode::Nodes(nodes)).await.unwrap();
        let mut lines: BTreeMap<u16, String> = BTreeMap::new();
        loop {
            let line = engine
                .reader_mut()
                .unwrap()
                .next_line()
                .await
                .unwrap()
                .expect("Stockfish closed");
            match vampirc_uci::parse_one(&line) {
                UciMessage::Info(attrs) => {
                    let mut rank = 1;
                    let mut first = None;
                    for attr in &attrs {
                        match attr {
                            UciInfoAttribute::MultiPv(value) => rank = *value,
                            UciInfoAttribute::Pv(pv) => first = pv.first().map(|m| m.to_string()),
                            _ => {}
                        }
                    }
                    if let Some(first) = first {
                        lines.insert(rank, first);
                    }
                }
                UciMessage::BestMove { .. } => break,
                _ => {}
            }
        }
        append_answer(
            &file,
            &Answer {
                index,
                moves: lines.into_values().map(|uci| (uci, 1.0)).collect(),
            },
        );
    }
    println!("Stockfish: {:.0} s", started.elapsed().as_secs_f32());
    let _ = engine.quit().await;
    true
}

/// Toby 2's distribution for the test positions (Display = Full), until the deadline. The moves it
/// does not list share `others` (stored as `@others:<count>`).
async fn run_toby(out: &Path, setup: &BenchSetup, deadline: Instant) -> bool {
    let Ok(path) = std::env::var("ONYX_TOBY_PATH") else {
        return true;
    };
    let file = out.join("toby.jsonl");
    let done = read_answers(&file);
    let pending: Vec<usize> = (0..setup.positions.len())
        .filter(|&index| setup.positions[index].test && !done.contains_key(&index))
        .collect();
    if pending.is_empty() {
        return true;
    }
    let source = std::env::var("ONYX_TOBY_SOURCE").unwrap_or_else(|_| "Chess.com Blitz".into());
    let control = std::env::var("ONYX_TOBY_TC").unwrap_or_else(|_| "Blitz".into());
    let mut engine = BaseEngine::spawn(PathBuf::from(path), &[]).await.unwrap();
    engine.init_uci().await.unwrap();
    let mut options: Vec<(&str, String)> = vec![
        ("Display", "Full".into()),
        ("Rating Source", source),
        ("Time Control", control),
        ("Move Evaluations", "Off".into()),
        ("Provisional Lines", "false".into()),
        ("Deepening", "false".into()),
        ("MultiPV", "500".into()),
    ];
    for (name, key) in [
        ("Base Time", "ONYX_TOBY_BASE"),
        ("Increment", "ONYX_TOBY_INC"),
    ] {
        if let Ok(value) = std::env::var(key) {
            options.push((name, value));
        }
    }
    for (name, value) in options {
        engine.set_option(name, value).await.unwrap();
    }
    let started = Instant::now();
    let mut measured = 0;
    for index in pending {
        if Instant::now() >= deadline {
            println!("time budget reached in Toby: run the lot again to go on");
            let _ = engine.quit().await;
            return false;
        }
        let position = &setup.positions[index];
        let game = &setup.games[position.game];
        let player = game.player_elo.unwrap_or(setup.baseline as i32);
        let opponent = game.opponent_elo.unwrap_or(player);
        let (white, black) = if game.player_white {
            (player, opponent)
        } else {
            (opponent, player)
        };
        engine.set_option("White Rating", white).await.unwrap();
        engine.set_option("Black Rating", black).await.unwrap();
        engine.send("isready").await.unwrap();
        engine
            .set_position(START_FEN, &position.moves)
            .await
            .unwrap();
        engine.send("go").await.unwrap();
        let mut block: Vec<(String, f32)> = Vec::new();
        let mut final_block: Option<Vec<(String, f32)>> = None;
        loop {
            let line = engine
                .reader_mut()
                .unwrap()
                .next_line()
                .await
                .unwrap()
                .expect("Toby closed");
            let words: Vec<&str> = line.split_whitespace().collect();
            match words.as_slice() {
                ["info", "string", "toby", "begin", ..] => block.clear(),
                ["info", "string", "toby", "move", uci, "san", _, "prob", prob, ..] => {
                    if let Ok(prob) = prob.parse::<f32>() {
                        block.push((uci.to_string(), prob));
                    }
                }
                ["info", "string", "toby", "others", mass, count, ..] => {
                    if let Ok(mass) = mass.parse::<f32>() {
                        block.push((format!("@others:{count}"), mass));
                    }
                }
                ["info", "string", "toby", "end", "stage", _, "final", "1", ..] => {
                    final_block = Some(block.clone());
                }
                ["bestmove", ..] => break,
                _ => {}
            }
        }
        let moves = final_block.unwrap_or(block);
        append_answer(&file, &Answer { index, moves });
        measured += 1;
    }
    println!(
        "Toby: {measured} positions in {:.0} s",
        started.elapsed().as_secs_f32()
    );
    let _ = engine.quit().await;
    true
}

/// DSC's distribution for the test positions (`ONYX_DSC_PATH`), with the recorded ratings of each
/// game (`ONYX_DSC_RATINGS`: fide, lichess or other; `ONYX_DSC_TC`: bullet, blitz, rapid or
/// classical). It lists its 20 most likely moves; the rest share what is left (`@others:<count>`).
async fn run_dsc(out: &Path, setup: &BenchSetup, deadline: Instant) -> bool {
    let Ok(path) = std::env::var("ONYX_DSC_PATH") else {
        return true;
    };
    // `ONYX_DSC_OFFSET`: added to both players' ratings, to see how DSC is calibrated.
    let offset: i32 = env_or("ONYX_DSC_OFFSET", 0);
    let file = out.join(if offset == 0 {
        "dsc.jsonl".to_string()
    } else {
        format!("dsc{offset:+}.jsonl")
    });
    let done = read_answers(&file);
    let pending: Vec<usize> = (0..setup.positions.len())
        .filter(|&index| setup.positions[index].test && !done.contains_key(&index))
        .collect();
    if pending.is_empty() {
        return true;
    }
    let mut engine = BaseEngine::spawn(PathBuf::from(path), &[]).await.unwrap();
    engine.init_uci().await.unwrap();
    engine.set_option("OutputMode", "likelihood").await.unwrap();
    engine.set_option("MultiPV", 20).await.unwrap();
    engine
        .set_option(
            "RatingSystem",
            std::env::var("ONYX_DSC_RATINGS").unwrap_or_else(|_| "other".into()),
        )
        .await
        .unwrap();
    engine
        .set_option(
            "TimeControl",
            std::env::var("ONYX_DSC_TC").unwrap_or_else(|_| "blitz".into()),
        )
        .await
        .unwrap();
    let started = Instant::now();
    let mut measured = 0;
    for index in pending {
        if Instant::now() >= deadline {
            println!("time budget reached in DSC: run the lot again to go on");
            let _ = engine.quit().await;
            return false;
        }
        let position = &setup.positions[index];
        let game = &setup.games[position.game];
        let player = game.player_elo.unwrap_or(setup.baseline as i32) + offset;
        let opponent = game.opponent_elo.map_or(player, |elo| elo + offset);
        engine.set_option("Elo", player).await.unwrap();
        engine.set_option("SelfElo", player).await.unwrap();
        engine.set_option("OppoElo", opponent).await.unwrap();
        engine
            .set_position(START_FEN, &position.moves)
            .await
            .unwrap();
        engine.send("go").await.unwrap();
        let mut moves: Vec<(String, f32)> = Vec::new();
        loop {
            let line = engine
                .reader_mut()
                .unwrap()
                .next_line()
                .await
                .unwrap()
                .expect("DSC closed");
            if line.starts_with("bestmove") {
                break;
            }
            let Some(rest) = line.strip_prefix("info string ") else {
                continue;
            };
            if let Some((uci, tail)) = rest.split_once(" (P: ") {
                if let Ok(p) = tail.trim_end_matches("%)").parse::<f32>() {
                    moves.push((uci.to_string(), p / 100.0));
                }
            } else if let Some(summary) = rest.split_once(" legal moves shown, together ") {
                // "(5 of 32 legal moves shown, together 100.00%)"
                let total: Option<u32> = summary.0.rsplit(' ').next().and_then(|n| n.parse().ok());
                let shown: f32 = summary.1.trim_end_matches("%)").parse().unwrap_or(100.0);
                if let Some(total) = total {
                    let count = total.saturating_sub(moves.len() as u32).max(1);
                    moves.push((format!("@others:{count}"), (1.0 - shown / 100.0).max(0.0)));
                }
            }
        }
        append_answer(&file, &Answer { index, moves });
        measured += 1;
    }
    println!(
        "DSC: {measured} positions in {:.0} s",
        started.elapsed().as_secs_f32()
    );
    let _ = engine.quit().await;
    true
}

/// Rank and log-probability of the move played in one of Toby's answers.
fn toby_judged(position: &BenchPosition, answer: &[(String, f32)]) -> Option<(usize, f64)> {
    let (chess, _) = replay(&position.moves)?;
    let played = position
        .played
        .parse::<UciMove>()
        .ok()?
        .to_move(&chess)
        .ok()?;
    let listed: Vec<(Option<shakmaty::Move>, f32)> = answer
        .iter()
        .filter(|(uci, _)| !uci.starts_with('@'))
        .map(|(uci, p)| {
            (
                uci.parse::<UciMove>()
                    .ok()
                    .and_then(|u| u.to_move(&chess).ok()),
                *p,
            )
        })
        .collect();
    let probability = match listed.iter().find(|(m, _)| m.as_ref() == Some(&played)) {
        Some((_, p)) => *p,
        None => answer
            .iter()
            .find_map(|(uci, mass)| {
                let count: f32 = uci.strip_prefix("@others:")?.parse().ok()?;
                Some(mass / count.max(1.0))
            })
            .unwrap_or(0.0),
    };
    let rank = listed.iter().filter(|(_, p)| *p > probability).count();
    Some((rank, f64::from(probability.max(1e-9)).ln()))
}

fn mean_and_error(values: &[f64]) -> (f64, f64) {
    let n = values.len();
    if n < 2 {
        return (0.0, 0.0);
    }
    let mean = values.iter().sum::<f64>() / n as f64;
    let variance = values.iter().map(|v| (v - mean).powi(2)).sum::<f64>() / (n - 1) as f64;
    (mean, (variance / n as f64).sqrt())
}

/// Samples of one rating, keyed by position, from Maia's answers.
fn samples_of(
    setup: &BenchSetup,
    answers: &BTreeMap<usize, Vec<(String, f32)>>,
) -> Vec<(usize, Sample)> {
    setup
        .positions
        .iter()
        .enumerate()
        .filter_map(|(index, position)| {
            let policy: Vec<MaiaCandidate> = answers
                .get(&index)?
                .iter()
                .map(|(uci, probability)| MaiaCandidate {
                    uci: uci.clone(),
                    probability: *probability,
                })
                .collect();
            let (chess, recapture_on) = replay(&position.moves)?;
            let sample = sample_of(
                &chess,
                recapture_on,
                &policy,
                &position.played,
                position.test,
                position.game as u32,
            )?;
            Some((index, sample))
        })
        .collect()
}

/// Rank of the move played (0 is the most likely) and its probability under a configuration.
fn judged(sample: &Sample, weights: StyleWeights, temperature: f32) -> (usize, f64) {
    let probabilities = tempered(styled(sample, weights), temperature);
    let played = probabilities[sample.played];
    let rank = probabilities.iter().filter(|&&p| p > played).count();
    (rank, f64::from(played.max(1e-9)).ln())
}

#[derive(Default, Clone)]
struct Score {
    n: usize,
    top1: usize,
    top3: usize,
    log_likelihood: f64,
}

impl Score {
    fn add(&mut self, rank: usize, log: f64) {
        self.n += 1;
        self.top1 += usize::from(rank == 0);
        self.top3 += usize::from(rank < 3);
        self.log_likelihood += log;
    }

    fn row(&self, name: &str) -> String {
        if self.n == 0 {
            return format!("| {name} | 0 | – | – | – |\n");
        }
        let n = self.n as f64;
        format!(
            "| {name} | {} | {:.1} % | {:.1} % | {:.3} |\n",
            self.n,
            100.0 * self.top1 as f64 / n,
            100.0 * self.top3 as f64 / n,
            self.log_likelihood / n
        )
    }
}

fn score(
    samples: &[(usize, Sample)],
    test: bool,
    weights: StyleWeights,
    temperature: f32,
) -> Score {
    let mut result = Score::default();
    for (_, sample) in samples.iter().filter(|(_, s)| s.test == test) {
        let (rank, log) = judged(sample, weights, temperature);
        result.add(rank, log);
    }
    result
}

/// Best configuration on the training positions among the ratings, temperatures and weights given.
fn best_on_train(
    by_elo: &[(u32, Vec<(usize, Sample)>)],
    temperatures: &[f32],
    grid: &[f32],
) -> (usize, StyleWeights, f32) {
    let mut best = (0, StyleWeights::NEUTRAL, 1.0, f64::NEG_INFINITY);
    for (index, (_, samples)) in by_elo.iter().enumerate() {
        for &temperature in temperatures {
            for &aggression in grid {
                for &simplification in grid {
                    let weights = StyleWeights {
                        aggression,
                        simplification,
                    };
                    let train = score(samples, false, weights, temperature);
                    let value = train.log_likelihood / train.n.max(1) as f64;
                    if value > best.3 + 1e-9 {
                        best = (index, weights, temperature, value);
                    }
                }
            }
        }
    }
    (best.0, best.1, best.2)
}

/// Paired difference of log-likelihood per move (configuration minus baseline) with its standard
/// error, on the test positions both have.
fn paired(
    base: &[(usize, Sample)],
    other: &[(usize, Sample)],
    weights: StyleWeights,
    temperature: f32,
) -> (f64, f64, usize) {
    let base: BTreeMap<usize, &Sample> = base
        .iter()
        .filter(|(_, s)| s.test)
        .map(|(i, s)| (*i, s))
        .collect();
    let diffs: Vec<f64> = other
        .iter()
        .filter(|(_, s)| s.test)
        .filter_map(|(index, sample)| {
            let reference = base.get(index)?;
            Some(
                judged(sample, weights, temperature).1
                    - judged(reference, StyleWeights::NEUTRAL, 1.0).1,
            )
        })
        .collect();
    let n = diffs.len();
    if n < 2 {
        return (0.0, 0.0, n);
    }
    let mean = diffs.iter().sum::<f64>() / n as f64;
    let variance = diffs.iter().map(|d| (d - mean).powi(2)).sum::<f64>() / (n - 1) as f64;
    (mean, (variance / n as f64).sqrt(), n)
}

fn describe(elo: u32, weights: StyleWeights, temperature: f32) -> String {
    format!(
        "Maia {elo}, T {temperature:.2}, agresión {:+.2}, simplificación {:+.2}",
        weights.aggression, weights.simplification
    )
}

fn summary(out: &Path, setup: &BenchSetup, ratings: &[u32]) -> String {
    let by_elo: Vec<(u32, Vec<(usize, Sample)>)> = ratings
        .iter()
        .filter_map(|&elo| {
            let answers = read_answers(&maia_file(out, "", elo));
            (answers.len() >= setup.positions.len()).then(|| (elo, samples_of(setup, &answers)))
        })
        .collect();
    let mut text = String::new();
    let test_games = setup.games.iter().filter(|g| g.test).count();
    let test_positions = setup.positions.iter().filter(|p| p.test).count();
    let _ = writeln!(text, "# Banco del gemelo: {}\n", setup.player);
    let _ = writeln!(
        text,
        "{} partidas ({} de prueba, las más recientes), {} posiciones ({} de prueba). Rating base: {}.\n",
        setup.games.len(),
        test_games,
        setup.positions.len(),
        test_positions,
        setup.baseline
    );
    let Some(base_index) = by_elo.iter().position(|(elo, _)| *elo == setup.baseline) else {
        let _ = writeln!(text, "Falta completar Maia al rating base.");
        return text;
    };
    let base = &by_elo[base_index].1;

    let _ = writeln!(text, "## Maia sola por rating (posiciones de prueba)\n");
    let _ = writeln!(
        text,
        "| Configuración | Jugadas | Primera opción | Entre las 3 primeras | Log-verosimilitud |"
    );
    let _ = writeln!(text, "| --- | --- | --- | --- | --- |");
    let mut sorted: Vec<&(u32, Vec<(usize, Sample)>)> = by_elo.iter().collect();
    sorted.sort_by_key(|(elo, _)| *elo);
    for (elo, samples) in sorted {
        text.push_str(
            &score(samples, true, StyleWeights::NEUTRAL, 1.0).row(&format!("Maia {elo}")),
        );
    }

    // What each knob adds, chosen on the older games and checked on the recent ones.
    let only_rating = best_on_train(&by_elo, &[1.0], &[0.0]);
    let with_temperature = best_on_train(&by_elo, &TEMPERATURES, &[0.0]);
    let full = best_on_train(&by_elo, &TEMPERATURES, &GRID);
    let _ = writeln!(
        text,
        "\n## Qué aporta cada ajuste (elegido en las partidas antiguas)\n"
    );
    let _ = writeln!(
        text,
        "| Configuración | Jugadas | Primera opción | Entre las 3 primeras | Log-verosimilitud |"
    );
    let _ = writeln!(text, "| --- | --- | --- | --- | --- |");
    text.push_str(
        &score(base, true, StyleWeights::NEUTRAL, 1.0)
            .row(&format!("Maia al rating base ({})", setup.baseline)),
    );
    let mut gains = String::new();
    for (name, (index, weights, temperature)) in [
        ("Solo rating", only_rating),
        ("Rating y temperatura", with_temperature),
        ("Autoajuste completo", full),
    ] {
        let (elo, samples) = &by_elo[index];
        text.push_str(
            &score(samples, true, weights, temperature)
                .row(&format!("{name}: {}", describe(*elo, weights, temperature))),
        );
        let (mean, error, n) = paired(base, samples, weights, temperature);
        let _ = writeln!(
            gains,
            "- {name}: {mean:+.4} ± {error:.4} por jugada frente a Maia al rating base ({n} jugadas).",
        );
    }

    // A best rating at the edge of the sweep may be beyond it.
    let lowest = by_elo.iter().map(|(elo, _)| *elo).min().unwrap_or_default();
    let highest = by_elo.iter().map(|(elo, _)| *elo).max().unwrap_or_default();
    let best_elo = by_elo[only_rating.0].0;
    let at_edge = by_elo.len() > 1 && (best_elo == lowest || best_elo == highest);

    let mut engines: Vec<(String, String)> = vec![
        ("toby.jsonl".into(), "Toby 2 (Standard, CPU)".into()),
        ("dsc.jsonl".into(), "DSC-79M".into()),
    ];
    let mut offsets: Vec<(i32, String)> = fs::read_dir(out)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name().to_string_lossy().to_string();
            let offset: i32 = name
                .strip_prefix("dsc")?
                .strip_suffix(".jsonl")?
                .parse()
                .ok()?;
            Some((offset, name))
        })
        .collect();
    offsets.sort();
    for (offset, name) in offsets {
        engines.push((name, format!("DSC-79M ({offset:+})")));
    }
    for (file_name, label) in &engines {
        let label = label.as_str();
        let toby = read_answers(&out.join(file_name));
        if !toby.is_empty() {
            let mut result = Score::default();
            let mut diffs_base: Vec<f64> = Vec::new();
            let mut diffs_best: Vec<f64> = Vec::new();
            let base_by_index: BTreeMap<usize, &Sample> =
                base.iter().map(|(i, s)| (*i, s)).collect();
            let (best_index, _, _) = only_rating;
            let best_by_index: BTreeMap<usize, &Sample> =
                by_elo[best_index].1.iter().map(|(i, s)| (*i, s)).collect();
            for (index, answer) in &toby {
                let Some((rank, log)) = toby_judged(&setup.positions[*index], answer) else {
                    continue;
                };
                result.add(rank, log);
                if let Some(sample) = base_by_index.get(index) {
                    diffs_base.push(log - judged(sample, StyleWeights::NEUTRAL, 1.0).1);
                }
                if let Some(sample) = best_by_index.get(index) {
                    diffs_best.push(log - judged(sample, StyleWeights::NEUTRAL, 1.0).1);
                }
            }
            text.push_str(&result.row(label));
            for (name, diffs) in [
                ("Maia al rating base", diffs_base),
                ("Maia al mejor rating (solo rating)", diffs_best),
            ] {
                let (mean, error) = mean_and_error(&diffs);
                let _ = writeln!(
                    gains,
                    "- {label}: {mean:+.4} ± {error:.4} por jugada frente a {name} ({} jugadas).",
                    diffs.len()
                );
            }
        }
    }

    let stockfish = read_answers(&out.join("stockfish.jsonl"));
    if !stockfish.is_empty() {
        let mut result = Score::default();
        for (index, answer) in &stockfish {
            let position = &setup.positions[*index];
            let Some((chess, _)) = replay(&position.moves) else {
                continue;
            };
            let played = position
                .played
                .parse::<UciMove>()
                .ok()
                .and_then(|uci| uci.to_move(&chess).ok());
            let rank = answer
                .iter()
                .position(|(uci, _)| {
                    uci.parse::<UciMove>()
                        .ok()
                        .and_then(|uci| uci.to_move(&chess).ok())
                        == played
                })
                .unwrap_or(usize::MAX);
            result.add(rank, 0.0);
        }
        let row = result.row("Stockfish (MultiPV 3)");
        // Stockfish gives no probabilities: no log-likelihood.
        let row = row
            .rsplit_once("| ")
            .map_or(row.clone(), |(head, _)| format!("{head}| – |\n"));
        text.push_str(&row);
    }
    let _ = writeln!(
        text,
        "\nGanancia emparejada de log-verosimilitud (misma jugada, ± error estándar). El gemelo \
         solo adopta un ajuste si gana más de {MIN_GAIN} por jugada.\n"
    );
    text.push_str(&gains);
    if at_edge {
        let _ = writeln!(
            text,
            "\n**El mejor rating ({best_elo}) está en el borde del barrido:** puede estar más \
             allá. Conviene ampliarlo con `ONYX_BENCH_ELOS`."
        );
    }

    // The app's own decision with the same data (baseline first, as `measure_player_style`).
    let mut ordered: Vec<EloSamples> = Vec::new();
    for (elo, samples) in std::iter::once(&by_elo[base_index])
        .chain(by_elo.iter().filter(|(elo, _)| *elo != setup.baseline))
    {
        let answers = read_answers(&maia_file(out, "", *elo));
        let _ = samples;
        ordered.push(EloSamples {
            elo: *elo,
            samples: samples_of(setup, &answers)
                .into_iter()
                .map(|(_, s)| s)
                .collect(),
        });
    }
    let decision = summarize(&ordered, true, true, false);
    let _ = writeln!(
        text,
        "\nDecisión de Onyx con estos datos: {} → {}.",
        describe(
            decision.elo,
            StyleWeights {
                aggression: decision.weights_aggression,
                simplification: decision.weights_simplification
            },
            decision.temperature
        ),
        if decision.improves {
            "mejora a Maia y se usaría"
        } else {
            "no mejora a Maia; se queda Maia sola"
        }
    );

    // Other Maia 3 sizes, on the test positions, against Maia 5M at its best rating.
    let mut others: Vec<(String, u32, PathBuf)> = fs::read_dir(out)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name().to_string_lossy().to_string();
            let stem = name.strip_prefix("maia")?.strip_suffix(".jsonl")?;
            let (tag, elo) = stem.rsplit_once('-')?;
            let elo: u32 = elo.parse().ok()?;
            (!tag.is_empty()).then(|| (tag.to_string(), elo, entry.path()))
        })
        .collect();
    others.sort();
    if !others.is_empty() {
        let (best_index, _, _) = only_rating;
        let (best_elo, best_samples) = &by_elo[best_index];
        let _ = writeln!(
            text,
            "\n## Otros tamaños de Maia 3 (posiciones de prueba)\n\nGanancia emparejada frente a \
             Maia 5M a {best_elo} (el mejor rating de las partidas antiguas).\n"
        );
        let _ = writeln!(
            text,
            "| Modelo | Jugadas | Primera opción | Entre las 3 primeras | Log-verosimilitud | \
             Frente a 5M |"
        );
        let _ = writeln!(text, "| --- | --- | --- | --- | --- | --- |");
        for (tag, elo, file) in others {
            let samples = samples_of(setup, &read_answers(&file));
            let row = score(&samples, true, StyleWeights::NEUTRAL, 1.0)
                .row(&format!("Maia {tag} a {elo}"));
            let (mean, error, n) = paired(best_samples, &samples, StyleWeights::NEUTRAL, 1.0);
            let _ = writeln!(text, "{} {mean:+.4} ± {error:.4} ({n}) |", row.trim_end());
        }
    }

    // One strip per test game for the full fit: ● first choice, ◐ in the top 3, ○ elsewhere.
    let (index, weights, temperature) = full;
    let (_, samples) = &by_elo[index];
    let _ = writeln!(
        text,
        "\n## Tira por partida de prueba (autoajuste completo)\n"
    );
    let _ = writeln!(
        text,
        "● primera opción · ◐ entre las 3 primeras · ○ fuera\n"
    );
    let mut by_game: BTreeMap<usize, String> = BTreeMap::new();
    for (position, sample) in samples.iter().filter(|(_, s)| s.test) {
        let (rank, _) = judged(sample, weights, temperature);
        let mark = match rank {
            0 => '●',
            1 | 2 => '◐',
            _ => '○',
        };
        by_game
            .entry(setup.positions[*position].game)
            .or_default()
            .push(mark);
    }
    for (game, strip) in by_game {
        let info = &setup.games[game];
        let _ = writeln!(
            text,
            "- {} vs {} ({}): {}",
            info.date,
            info.opponent,
            if info.player_white {
                "blancas"
            } else {
                "negras"
            },
            strip
        );
    }
    text
}

#[tokio::test]
#[ignore = "needs Maia 3, a PGN and minutes of work"]
async fn twin_bench() {
    let out = PathBuf::from(env("ONYX_BENCH_OUT"));
    fs::create_dir_all(&out).unwrap();
    let pgn = PathBuf::from(env("ONYX_BENCH_PGN"));
    let player = env("ONYX_BENCH_PLAYER");
    let max_positions: usize = env_or("ONYX_BENCH_MAX_POSITIONS", 2000);
    let minutes: u64 = env_or("ONYX_BENCH_MINUTES", 12);
    let deadline = Instant::now() + Duration::from_secs(minutes * 60);

    let setup = load_setup(&out, &pgn, &player, max_positions);
    let ratings = ratings_of(setup.baseline);
    println!(
        "{}: {} games, {} positions, ratings {:?}",
        setup.player,
        setup.games.len(),
        setup.positions.len(),
        ratings
    );
    let maia_done = run_maia(&out, &setup, &ratings, deadline).await;
    let toby_done = maia_done && run_toby(&out, &setup, deadline).await;
    let toby_done = toby_done && run_dsc(&out, &setup, deadline).await;
    let stockfish_done = toby_done && run_stockfish(&out, &setup, deadline).await;
    // The summary reads every rating of Maia 5M measured so far, whatever this lot measured.
    let mut measured: Vec<u32> = fs::read_dir(&out)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name().to_string_lossy().to_string();
            name.strip_prefix("maia-")?
                .strip_suffix(".jsonl")?
                .parse()
                .ok()
        })
        .collect();
    measured.sort_unstable();
    measured.retain(|&elo| elo != setup.baseline);
    measured.insert(0, setup.baseline);
    let text = summary(&out, &setup, &measured);
    fs::write(out.join("summary.md"), &text).unwrap();
    println!("{text}");
    if !(maia_done && stockfish_done) {
        println!("Lot incomplete: run it again with the same ONYX_BENCH_OUT.");
    }
}

#[test]
fn ratings_go_from_the_nearest_outwards() {
    std::env::remove_var("ONYX_BENCH_ELOS");
    assert_eq!(
        ratings_of(1500),
        vec![1500, 1400, 1600, 1300, 1700, 1200, 1800, 1100, 1900]
    );
    assert_eq!(ratings_of(2500)[..4], [2500, 2400, 2600, 2300]);
}

#[test]
fn the_rank_counts_the_moves_more_likely_than_the_one_played() {
    let sample = Sample {
        probabilities: vec![0.5, 0.3, 0.2],
        traits: vec![MoveTraits::default(); 3],
        likely: vec![true, true, true],
        played: 1,
        phase: 1.0,
        test: true,
        game: 0,
    };
    let (rank, log) = judged(&sample, StyleWeights::NEUTRAL, 1.0);
    assert_eq!(rank, 1);
    assert!((log - 0.3_f64.ln()).abs() < 1e-6);
}
