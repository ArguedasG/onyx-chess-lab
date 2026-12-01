//! Model duel (market study 3, I-84/I-85): a human-move model against Maia 3 5M, the model of the
//! catalog bots up to 2400, both at the same rating and sampling like the bots (`sampling`), with
//! no Stockfish. A score near 50 % means the tested model plays at the strength its rating says on
//! Maia's scale; otherwise the Elo difference is the correction a bot built on it would need.
//!
//! - `ONYX_DUEL_KIND`: `dsc` or `maia`; `ONYX_DUEL_PATH`: the tested engine (a DSC executable or a
//!   Maia 3 launcher such as `maia3-79m.exe`).
//! - `ONYX_MAIA_PATH`: the Maia 3 5M launcher (the reference). `HF_HOME` if the weights are elsewhere.
//! - `ONYX_DUEL_ELOS` (`1200|1600|2000|2400`), `ONYX_DUEL_GAMES` per rating (40),
//!   `ONYX_DUEL_OFFSET` (added to the tested model's own rating, 0), `ONYX_DUEL_OUT` (results
//!   folder) and `ONYX_DUEL_MINUTES` (12).
//! - `cargo test --release model_duel -- --ignored --nocapture`. Finished games are kept in
//!   `games.jsonl` and skipped, so a lot stopped by its budget goes on where it was.

use std::{
    collections::{BTreeMap, HashMap},
    fmt::Write as _,
    fs,
    io::Write as _,
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

use rand::{rngs::StdRng, Rng, SeedableRng};
use serde::{Deserialize, Serialize};
use shakmaty::{
    san::SanPlus, uci::UciMove, zobrist::Zobrist64, zobrist::ZobristHash, Chess, Color,
    EnPassantMode, Outcome, Position,
};

use crate::{
    bot_candidates::{policy_launch, wait_for_maia_move},
    engine::{BaseEngine, GoMode},
};

const START_FEN: &str = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";
const MAX_PLIES: usize = 300;

#[derive(Debug, Clone, Serialize, Deserialize)]
struct DuelGame {
    elo: u32,
    game: u32,
    tested_white: bool,
    result: String,
    tested_score: f32,
    reason: String,
    plies: u32,
    pgn: String,
}

fn env_or<T: std::str::FromStr>(name: &str, default: T) -> T {
    std::env::var(name)
        .ok()
        .and_then(|value| value.trim().parse().ok())
        .unwrap_or(default)
}

/// Temperature and top-p of the catalog bots at that strength, as in the style laboratory.
fn sampling(elo: u32) -> (f32, f32) {
    if elo >= 1900 {
        (0.82, 0.88)
    } else {
        (1.0, 0.94)
    }
}

/// Samples a move from a distribution with the bots' temperature and top-p.
fn sample(moves: &[(String, f32)], temperature: f32, top_p: f32, rng: &mut StdRng) -> String {
    let mut weighted: Vec<(String, f64)> = moves
        .iter()
        .map(|(uci, p)| {
            (
                uci.clone(),
                f64::from(p.max(1e-9)).powf(1.0 / f64::from(temperature)),
            )
        })
        .collect();
    weighted.sort_by(|a, b| b.1.total_cmp(&a.1));
    let total: f64 = weighted.iter().map(|(_, w)| w).sum();
    let mut kept = Vec::new();
    let mut covered = 0.0;
    for (uci, w) in weighted {
        let share = w / total;
        if covered >= f64::from(top_p) && !kept.is_empty() {
            break;
        }
        covered += share;
        kept.push((uci, share));
    }
    let kept_total: f64 = kept.iter().map(|(_, w)| w).sum();
    let mut draw = rng.gen::<f64>() * kept_total;
    for (uci, w) in &kept {
        if draw < *w {
            return uci.clone();
        }
        draw -= w;
    }
    kept.last().unwrap().0.clone()
}

enum Model {
    Maia(BaseEngine),
    Dsc(BaseEngine),
}

impl Model {
    async fn start(kind: &str, path: &Path) -> Model {
        if kind == "dsc" {
            let mut engine = BaseEngine::spawn(path.to_path_buf(), &[]).await.unwrap();
            engine.init_uci().await.unwrap();
            engine.set_option("OutputMode", "likelihood").await.unwrap();
            engine.set_option("MultiPV", 20).await.unwrap();
            engine.set_option("RatingSystem", "lichess").await.unwrap();
            engine.set_option("TimeControl", "blitz").await.unwrap();
            return Model::Dsc(engine);
        }
        let scripts = std::env::temp_dir().join("onyx-model-duel");
        let (program, args) = policy_launch(path, &[], &scripts)
            .unwrap()
            .expect("the Maia launcher has its Python next to it");
        let mut engine = BaseEngine::spawn(program, &args).await.unwrap();
        engine.init_uci().await.unwrap();
        engine
            .set_option_if_supported("MultiPV", "1")
            .await
            .unwrap();
        Model::Maia(engine)
    }

    /// The model's distribution for the position after `moves`, for a player of `elo` against
    /// `opponent`.
    async fn policy(&mut self, moves: &[String], elo: u32, opponent: u32) -> Vec<(String, f32)> {
        match self {
            Model::Maia(engine) => {
                engine.set_option("SelfElo", elo).await.unwrap();
                engine.set_option("OppoElo", opponent).await.unwrap();
                engine.set_position(START_FEN, moves).await.unwrap();
                engine.go(&GoMode::Nodes(1)).await.unwrap();
                let (best, policy) = wait_for_maia_move(engine).await.unwrap();
                match policy {
                    Some(policy) => policy.into_iter().map(|c| (c.uci, c.probability)).collect(),
                    None => vec![(best, 1.0)],
                }
            }
            Model::Dsc(engine) => {
                engine.set_option("Elo", elo).await.unwrap();
                engine.set_option("SelfElo", elo).await.unwrap();
                engine.set_option("OppoElo", opponent).await.unwrap();
                engine.set_position(START_FEN, moves).await.unwrap();
                engine.send("go").await.unwrap();
                let mut result = Vec::new();
                loop {
                    let line = engine
                        .reader_mut()
                        .unwrap()
                        .next_line()
                        .await
                        .unwrap()
                        .expect("DSC closed");
                    if let Some(best) = line.strip_prefix("bestmove ") {
                        if result.is_empty() {
                            result.push((best.split_whitespace().next().unwrap().to_string(), 1.0));
                        }
                        break;
                    }
                    if let Some((uci, tail)) = line
                        .strip_prefix("info string ")
                        .and_then(|rest| rest.split_once(" (P: "))
                    {
                        if let Ok(p) = tail.trim_end_matches("%)").parse::<f32>() {
                            result.push((uci.to_string(), p / 100.0));
                        }
                    }
                }
                result
            }
        }
    }

    async fn quit(self) {
        let (Model::Maia(mut engine) | Model::Dsc(mut engine)) = self;
        let _ = engine.quit().await;
    }
}

async fn play(
    tested: &mut Model,
    reference: &mut Model,
    elo: u32,
    offset: i32,
    game: u32,
) -> DuelGame {
    let tested_white = game % 2 == 0;
    let mut rng = StdRng::seed_from_u64(u64::from(elo) * 1_000 + u64::from(game));
    let (temperature, top_p) = sampling(elo);
    let tested_elo = (elo as i32 + offset).max(0) as u32;
    let mut position = Chess::default();
    let mut moves: Vec<String> = Vec::new();
    let mut sans: Vec<String> = Vec::new();
    let mut repetitions: HashMap<u64, u32> = HashMap::new();
    let hash = |position: &Chess| position.zobrist_hash::<Zobrist64>(EnPassantMode::Legal).0;
    repetitions.insert(hash(&position), 1);
    let (result, reason) = loop {
        if let Some(outcome) = position.outcome() {
            break match outcome {
                Outcome::Decisive {
                    winner: Color::White,
                } => ("1-0", "checkmate"),
                Outcome::Decisive {
                    winner: Color::Black,
                } => ("0-1", "checkmate"),
                Outcome::Draw => ("1/2-1/2", "draw"),
            };
        }
        if position.halfmoves() >= 100 {
            break ("1/2-1/2", "fifty-moves");
        }
        if repetitions.get(&hash(&position)).copied().unwrap_or(0) >= 3 {
            break ("1/2-1/2", "repetition");
        }
        if moves.len() >= MAX_PLIES {
            break ("1/2-1/2", "ply-limit");
        }
        let tested_turn = (position.turn() == Color::White) == tested_white;
        let policy = if tested_turn {
            tested.policy(&moves, tested_elo, elo).await
        } else {
            reference.policy(&moves, elo, tested_elo).await
        };
        // Only legal moves (a model may write castling as the king taking the rook).
        let legal: Vec<(String, f32)> = policy
            .into_iter()
            .filter_map(|(uci, p)| {
                let m = uci.parse::<UciMove>().ok()?.to_move(&position).ok()?;
                Some((m.to_uci(shakmaty::CastlingMode::Standard).to_string(), p))
            })
            .collect();
        let uci = if legal.is_empty() {
            let m = position.legal_moves()[0].clone();
            m.to_uci(shakmaty::CastlingMode::Standard).to_string()
        } else {
            sample(&legal, temperature, top_p, &mut rng)
        };
        let m = uci.parse::<UciMove>().unwrap().to_move(&position).unwrap();
        let san = SanPlus::from_move_and_play_unchecked(&mut position, &m);
        sans.push(san.to_string());
        moves.push(uci);
        *repetitions.entry(hash(&position)).or_insert(0) += 1;
    };
    let tested_score = match (result, tested_white) {
        ("1-0", true) | ("0-1", false) => 1.0,
        ("1/2-1/2", _) => 0.5,
        _ => 0.0,
    };
    let mut pgn = String::new();
    for (ply, san) in sans.iter().enumerate() {
        if ply % 2 == 0 {
            let _ = write!(pgn, "{}. ", ply / 2 + 1);
        }
        let _ = write!(pgn, "{san} ");
    }
    pgn.push_str(result);
    DuelGame {
        elo,
        game,
        tested_white,
        result: result.to_string(),
        tested_score,
        reason: reason.to_string(),
        plies: moves.len() as u32,
        pgn,
    }
}

fn elo_from_score(score: f64) -> f64 {
    let score = score.clamp(0.01, 0.99);
    400.0 * (score / (1.0 - score)).log10()
}

fn read_games(file: &Path) -> Vec<DuelGame> {
    fs::read_to_string(file)
        .unwrap_or_default()
        .lines()
        .filter_map(|line| serde_json::from_str(line).ok())
        .collect()
}

fn summary(games: &[DuelGame], kind: &str, offset: i32) -> String {
    let mut by_elo: BTreeMap<u32, Vec<&DuelGame>> = BTreeMap::new();
    for game in games {
        by_elo.entry(game.elo).or_default().push(game);
    }
    let mut text = format!(
        "# Duelo: {kind} (desplazamiento {offset:+}) contra Maia 3 5M al mismo rating\n\n\
         | Rating | Partidas | Puntuación del modelo | Diferencia de Elo (IC 95 %) | Tablas | Jugadas medias |\n\
         | --- | --- | --- | --- | --- | --- |\n"
    );
    for (elo, list) in by_elo {
        let n = list.len() as f64;
        let scores: Vec<f64> = list.iter().map(|g| f64::from(g.tested_score)).collect();
        let mean = scores.iter().sum::<f64>() / n;
        let variance = scores.iter().map(|s| (s - mean).powi(2)).sum::<f64>() / (n - 1.0).max(1.0);
        let half = 1.96 * (variance / n).sqrt();
        let draws = list.iter().filter(|g| g.tested_score == 0.5).count();
        let plies = list.iter().map(|g| f64::from(g.plies)).sum::<f64>() / n;
        let _ = writeln!(
            text,
            "| {elo} | {} | {:.1} % | {:+.0} ({:+.0} a {:+.0}) | {draws} | {:.0} |",
            list.len(),
            mean * 100.0,
            elo_from_score(mean),
            elo_from_score(mean - half),
            elo_from_score(mean + half),
            plies / 2.0
        );
    }
    text
}

#[tokio::test]
#[ignore = "needs DSC or Maia 3 and minutes of games"]
async fn model_duel() {
    let kind = std::env::var("ONYX_DUEL_KIND").unwrap_or_else(|_| "dsc".into());
    let tested_path = PathBuf::from(std::env::var("ONYX_DUEL_PATH").expect("ONYX_DUEL_PATH"));
    let maia_path = PathBuf::from(std::env::var("ONYX_MAIA_PATH").expect("ONYX_MAIA_PATH"));
    let out = PathBuf::from(std::env::var("ONYX_DUEL_OUT").expect("ONYX_DUEL_OUT"));
    fs::create_dir_all(&out).unwrap();
    let offset: i32 = env_or("ONYX_DUEL_OFFSET", 0);
    let games_per_elo: u32 = env_or("ONYX_DUEL_GAMES", 40);
    let minutes: u64 = env_or("ONYX_DUEL_MINUTES", 12);
    let elos: Vec<u32> = std::env::var("ONYX_DUEL_ELOS")
        .unwrap_or_else(|_| "1200|1600|2000|2400".into())
        .split('|')
        .filter_map(|e| e.trim().parse().ok())
        .collect();
    let deadline = Instant::now() + Duration::from_secs(minutes * 60);
    let file = out.join(format!("games-{kind}{offset:+}.jsonl"));
    let done = read_games(&file);

    let mut tested = Model::start(&kind, &tested_path).await;
    let mut reference = Model::start("maia", &maia_path).await;
    let started = Instant::now();
    let mut played = 0;
    'all: for &elo in &elos {
        for game in 0..games_per_elo {
            if done.iter().any(|g| g.elo == elo && g.game == game) {
                continue;
            }
            if Instant::now() >= deadline {
                println!("time budget reached at {elo}: run the lot again to go on");
                break 'all;
            }
            let record = play(&mut tested, &mut reference, elo, offset, game).await;
            let mut handle = fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(&file)
                .unwrap();
            writeln!(handle, "{}", serde_json::to_string(&record).unwrap()).unwrap();
            played += 1;
        }
    }
    tested.quit().await;
    reference.quit().await;
    println!("{played} games in {:.0} s", started.elapsed().as_secs_f32());
    let text = summary(&read_games(&file), &kind, offset);
    fs::write(out.join(format!("summary-{kind}{offset:+}.md")), &text).unwrap();
    println!("{text}");
}

#[test]
fn top_p_keeps_the_most_likely_moves() {
    let mut rng = StdRng::seed_from_u64(1);
    let moves = vec![
        ("a".to_string(), 0.9),
        ("b".to_string(), 0.09),
        ("c".to_string(), 0.01),
    ];
    for _ in 0..50 {
        assert_eq!(sample(&moves, 1.0, 0.5, &mut rng), "a");
    }
}
