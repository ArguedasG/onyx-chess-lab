//! Model duel (market study 3, I-84/I-85): a human-move model against the catalog bot of a level,
//! both sampling like the catalog bots of that level (`sampling`). Up to 2400 the bot is Maia 3 5M
//! at its rating; above, Maia 3 5M at 2400 with the Stockfish filter of `strength_plan` (no style).
//! A score near 50 % means the tested model, at the rating it was given, plays like the bot of that
//! level; otherwise the Elo difference is the correction a bot built on it would need.
//!
//! - `ONYX_DUEL_KIND`: `dsc`, `maia` or `bot`; `ONYX_DUEL_PATH`: the tested engine (a DSC
//!   executable or a Maia 3 launcher such as `maia3-79m.exe`; for `bot`, the Maia 3 5M launcher),
//!   `ONYX_DUEL_ARGS` its arguments separated by `|`. A `bot` is the catalog bot of the level with
//!   another filter margin: its "rating" in `ONYX_DUEL_ELOS` is the margin in cp (`3000@80`).
//!   `dscbot`: the same with DSC (`ONYX_DUEL_PATH`) at `ONYX_DUEL_BOT_ELO` (2550) instead of Maia.
//! - `ONYX_DUEL_REF`: the level of the reference bot when it is not the tested level, to measure
//!   levels above the catalog's top (`2800` against `3000@2720`). Each side samples like its level.
//! - `ONYX_MAIA_PATH`: the Maia 3 5M launcher (the reference). `HF_HOME` if the weights are elsewhere.
//!   `ONYX_STOCKFISH_PATH` for levels above 2400.
//! - `ONYX_DUEL_ELOS` (`1200|1600|2000|2400`): bot levels, each one optionally with the tested
//!   model's rating (`2000@1880`); without it, the level plus `ONYX_DUEL_OFFSET` (0).
//!   `ONYX_DUEL_GAMES` per level (40), `ONYX_DUEL_OUT` (results folder), `ONYX_DUEL_TAG` (name of
//!   the results, `{kind}{offset}` by default) and `ONYX_DUEL_MINUTES` (12).
//! - `cargo test --release model_duel -- --ignored --nocapture`. Finished games are kept in
//!   `games-{tag}.jsonl` and skipped, so a lot stopped by its budget goes on where it was.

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
    bot_candidates::{
        policy_launch, top_candidates, verify_candidates, wait_for_maia_move, MaiaCandidate,
    },
    bot_strength::{filtered_probabilities, strength_plan, StrengthPlan, PURE_MAIA_MAX_ELO},
    bot_style::{LIKELY_MASS, LIKELY_MAX},
    engine::{BaseEngine, GoMode},
};

const START_FEN: &str = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";
const MAX_PLIES: usize = 300;

#[derive(Debug, Clone, Serialize, Deserialize)]
struct DuelGame {
    /// The bot's level.
    elo: u32,
    /// The tested model's rating (0 in the first duels, where it was `elo` plus the offset).
    #[serde(default)]
    tested_elo: u32,
    game: u32,
    tested_white: bool,
    result: String,
    tested_score: f32,
    reason: String,
    plies: u32,
    pgn: String,
    /// The reference bot's level (0: the same as `elo`).
    #[serde(default)]
    reference: u32,
}

fn env_or<T: std::str::FromStr>(name: &str, default: T) -> T {
    std::env::var(name)
        .ok()
        .and_then(|value| value.trim().parse().ok())
        .unwrap_or(default)
}

/// Temperature and top-p of the catalog bots of that level (`catalogSampling` in `humanBots.ts`),
/// with the temperature scale of `strength_plan` above 2400.
fn sampling(elo: u32) -> (f32, f32) {
    let (temperature, top_p) = if elo <= 1200 {
        (1.12, 0.96)
    } else if elo <= 1800 {
        (1.0, 0.94)
    } else if elo <= 2100 {
        (0.92, 0.92)
    } else if elo <= 2300 {
        (0.82, 0.88)
    } else {
        (0.72, 0.84)
    };
    (temperature * strength_plan(elo).temperature_scale, top_p)
}

/// A bot level and the rating the tested model plays it with: `2000` or `2000@1880`.
fn parse_level(text: &str, offset: i32) -> Option<(u32, u32)> {
    let (level, tested) = match text.trim().split_once('@') {
        Some((level, tested)) => (level.trim().parse().ok()?, tested.trim().parse().ok()?),
        None => {
            let level: u32 = text.trim().parse().ok()?;
            (level, (level as i32 + offset).max(0) as u32)
        }
    };
    Some((level, tested))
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
    async fn start(kind: &str, path: &Path, args: &[String]) -> Model {
        if kind == "dsc" {
            let mut engine = BaseEngine::spawn(path.to_path_buf(), args).await.unwrap();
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
                        // DSC may list them from least to most likely: the filter takes the first ones.
                        result.sort_by(|a: &(String, f32), b| b.1.total_cmp(&a.1));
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

/// The tested side: a human-move model, or a catalog bot with another filter margin.
enum Tested {
    Model(Box<Model>),
    Bot(Box<Bot>),
}

impl Tested {
    async fn policy(
        &mut self,
        moves: &[String],
        level: u32,
        tested_elo: u32,
        opponent: u32,
    ) -> Vec<(String, f32)> {
        match self {
            Tested::Model(model) => model.policy(moves, tested_elo, opponent).await,
            Tested::Bot(bot) => {
                let plan = StrengthPlan {
                    margin_cp: tested_elo as i32,
                    ..strength_plan(level)
                };
                bot.policy_with(moves, plan, opponent).await
            }
        }
    }

    async fn quit(self) {
        match self {
            Tested::Model(model) => (*model).quit().await,
            Tested::Bot(bot) => (*bot).quit().await,
        }
    }
}

/// The catalog bot of a level, without style: Maia 3 5M, with the Stockfish filter above 2400.
struct Bot {
    maia: Model,
    stockfish: Option<BaseEngine>,
    /// The rating asked from the model instead of the plan's (a DSC bot with the filter).
    model_elo: Option<u32>,
}

impl Bot {
    async fn start(maia_path: &Path, stockfish: bool) -> Bot {
        Bot::with_model(Model::start("maia", maia_path, &[]).await, stockfish, None).await
    }

    async fn with_model(model: Model, stockfish: bool, model_elo: Option<u32>) -> Bot {
        let stockfish = match stockfish {
            true => {
                let path = std::env::var("ONYX_STOCKFISH_PATH").expect("ONYX_STOCKFISH_PATH");
                let mut engine = BaseEngine::spawn(PathBuf::from(path), &[]).await.unwrap();
                engine.init_uci().await.unwrap();
                engine.set_option("Threads", 1).await.unwrap();
                engine.set_option("Hash", 64).await.unwrap();
                Some(engine)
            }
            false => None,
        };
        Bot {
            maia: model,
            stockfish,
            model_elo,
        }
    }

    /// The bot's distribution: Maia's, keeping above 2400 only the candidates Stockfish puts within
    /// the level's margin of the best one, as `choose_bot_move` does.
    async fn policy(&mut self, moves: &[String], elo: u32, opponent: u32) -> Vec<(String, f32)> {
        self.policy_with(moves, strength_plan(elo), opponent).await
    }

    async fn policy_with(
        &mut self,
        moves: &[String],
        plan: StrengthPlan,
        opponent: u32,
    ) -> Vec<(String, f32)> {
        let elo = self.model_elo.unwrap_or(plan.maia_elo);
        let policy = self.maia.policy(moves, elo, opponent).await;
        if plan.filter_probability == 0.0 || policy.len() < 2 {
            return policy;
        }
        let stockfish = self
            .stockfish
            .as_mut()
            .expect("ONYX_STOCKFISH_PATH for levels above 2400");
        let raw: Vec<MaiaCandidate> = policy
            .iter()
            .map(|(uci, probability)| MaiaCandidate {
                uci: uci.clone(),
                probability: *probability,
            })
            .collect();
        let likely: Vec<String> = top_candidates(&raw, LIKELY_MASS, LIKELY_MAX)
            .into_iter()
            .map(|candidate| candidate.uci)
            .collect();
        let verified = verify_candidates(
            stockfish,
            START_FEN,
            moves,
            &likely,
            &GoMode::Time(plan.verify_ms),
        )
        .await
        .unwrap();
        let probabilities: Vec<f32> = raw.iter().map(|c| c.probability).collect();
        filtered_probabilities(&raw, &probabilities, &verified, plan.margin_cp)
            .into_iter()
            .zip(policy)
            .filter(|(probability, _)| *probability > 0.0)
            .map(|(probability, (uci, _))| (uci, probability))
            .collect()
    }

    async fn quit(self) {
        self.maia.quit().await;
        if let Some(mut stockfish) = self.stockfish {
            let _ = stockfish.quit().await;
        }
    }
}

async fn play(
    tested: &mut Tested,
    reference: &mut Bot,
    elo: u32,
    tested_elo: u32,
    reference_level: u32,
    game: u32,
) -> DuelGame {
    let tested_white = game.is_multiple_of(2);
    let mut rng = StdRng::seed_from_u64(u64::from(elo) * 1_000 + u64::from(game));
    let tested_sampling = sampling(elo);
    let reference_sampling = sampling(reference_level);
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
        let (policy, (temperature, top_p)) = if tested_turn {
            let opponent = reference_level;
            let policy = tested.policy(&moves, elo, tested_elo, opponent).await;
            (policy, tested_sampling)
        } else {
            // The reference faces the tested model's rating, as in the first duels; with another
            // reference level, the tested level.
            let opponent = if reference_level == elo {
                tested_elo
            } else {
                elo
            };
            let policy = reference.policy(&moves, reference_level, opponent).await;
            (policy, reference_sampling)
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
        tested_elo,
        game,
        tested_white,
        result: result.to_string(),
        tested_score,
        reason: reason.to_string(),
        plies: moves.len() as u32,
        pgn,
        reference: if reference_level == elo {
            0
        } else {
            reference_level
        },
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

fn summary(games: &[DuelGame], kind: &str, tag: &str) -> String {
    let mut by_elo: BTreeMap<(u32, u32, u32), Vec<&DuelGame>> = BTreeMap::new();
    for game in games {
        let reference = if game.reference == 0 {
            game.elo
        } else {
            game.reference
        };
        by_elo
            .entry((game.elo, game.tested_elo, reference))
            .or_default()
            .push(game);
    }
    let mut text = format!(
        "# Duelo {tag}: {kind} contra el bot del catálogo de cada nivel\n\n\
         El bot es Maia 3 5M a su nivel hasta 2400 y Maia 3 5M 2400 con el filtro de Stockfish por \
         encima, sin estilo. Diferencia positiva: el modelo juega más fuerte que el bot de \
         referencia; nivel medido: el de la referencia más la diferencia.\n\n\
         | Nivel | Rating del modelo | Referencia | Partidas | Puntuación del modelo | Diferencia de Elo (IC 95 %) | Nivel medido | Tablas | Jugadas medias |\n\
         | --- | --- | --- | --- | --- | --- | --- | --- | --- |\n"
    );
    for ((elo, tested_elo, reference), list) in by_elo {
        let n = list.len() as f64;
        let scores: Vec<f64> = list.iter().map(|g| f64::from(g.tested_score)).collect();
        let mean = scores.iter().sum::<f64>() / n;
        let variance = scores.iter().map(|s| (s - mean).powi(2)).sum::<f64>() / (n - 1.0).max(1.0);
        let half = 1.96 * (variance / n).sqrt();
        let draws = list.iter().filter(|g| g.tested_score == 0.5).count();
        let plies = list.iter().map(|g| f64::from(g.plies)).sum::<f64>() / n;
        let _ = writeln!(
            text,
            "| {elo} | {} | {reference} | {} | {:.1} % | {:+.0} ({:+.0} a {:+.0}) | {:.0} | {draws} | {:.0} |",
            if tested_elo == 0 {
                "—".to_string()
            } else {
                tested_elo.to_string()
            },
            list.len(),
            mean * 100.0,
            elo_from_score(mean),
            elo_from_score(mean - half),
            elo_from_score(mean + half),
            f64::from(reference) + elo_from_score(mean),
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
    let levels: Vec<(u32, u32)> = std::env::var("ONYX_DUEL_ELOS")
        .unwrap_or_else(|_| "1200|1600|2000|2400".into())
        .split('|')
        .filter_map(|level| parse_level(level, offset))
        .collect();
    let args: Vec<String> = std::env::var("ONYX_DUEL_ARGS")
        .map(|args| {
            args.split('|')
                .filter(|a| !a.is_empty())
                .map(String::from)
                .collect()
        })
        .unwrap_or_default();
    let tag = std::env::var("ONYX_DUEL_TAG").unwrap_or_else(|_| format!("{kind}{offset:+}"));
    let deadline = Instant::now() + Duration::from_secs(minutes * 60);
    let file = out.join(format!("games-{tag}.jsonl"));
    let done = read_games(&file);

    let reference_level: Option<u32> = std::env::var("ONYX_DUEL_REF")
        .ok()
        .and_then(|value| value.trim().parse().ok());
    let filtered = levels
        .iter()
        .any(|(elo, _)| reference_level.unwrap_or(*elo) > PURE_MAIA_MAX_ELO);
    let mut tested = match kind.as_str() {
        "bot" => Tested::Bot(Box::new(Bot::start(&tested_path, true).await)),
        "dscbot" => {
            let dsc = Model::start("dsc", &tested_path, &args).await;
            let elo: u32 = env_or("ONYX_DUEL_BOT_ELO", 2550);
            Tested::Bot(Box::new(Bot::with_model(dsc, true, Some(elo)).await))
        }
        _ => Tested::Model(Box::new(Model::start(&kind, &tested_path, &args).await)),
    };
    let mut reference = Bot::start(&maia_path, filtered).await;
    let started = Instant::now();
    let mut played = 0;
    'all: for &(elo, tested_elo) in &levels {
        for game in 0..games_per_elo {
            let against = reference_level.unwrap_or(elo);
            if done.iter().any(|g| {
                g.elo == elo
                    && g.game == game
                    && (g.tested_elo == tested_elo || g.tested_elo == 0)
                    && (if g.reference == 0 { g.elo } else { g.reference }) == against
            }) {
                continue;
            }
            if Instant::now() >= deadline {
                println!("time budget reached at {elo}: run the lot again to go on");
                break 'all;
            }
            let record = play(&mut tested, &mut reference, elo, tested_elo, against, game).await;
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
    let text = summary(&read_games(&file), &kind, &tag);
    fs::write(out.join(format!("summary-{tag}.md")), &text).unwrap();
    println!("{text}");
}

#[test]
fn a_level_may_name_the_tested_rating() {
    assert_eq!(parse_level("2000", 0), Some((2000, 2000)));
    assert_eq!(parse_level("2000", -120), Some((2000, 1880)));
    assert_eq!(parse_level(" 2600@2350 ", 50), Some((2600, 2350)));
    assert_eq!(parse_level("x", 0), None);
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
