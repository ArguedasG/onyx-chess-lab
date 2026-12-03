//! How often a human-like engine (Maia) plays each move in a position.
//!
//! Maia's plain UCI interface orders its candidate moves but does not print their probabilities.
//! Through Onyx's policy wrapper it does, and `engine_move_policy` reads the whole distribution in
//! one query per position. For any other engine the distribution is estimated by asking for a move
//! several times with sampling on (`Temperature` 1, `TopP` 1). Maia takes seconds to start, so the
//! process of a session (`id`) stays alive between requests until `close_engine_sampler` is called.

use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, LazyLock,
    },
    time::Instant,
};

use log::info;
use serde::Serialize;
use specta::Type;
use tokio::sync::Mutex;

use crate::{
    bot_candidates::{policy_launch, prepare_policy_output, wait_for_maia_move},
    engine::{BaseEngine, EngineOption, GoMode},
    error::Error,
    progress::update_progress,
    AppState,
};

/// Bounds of one request: enough samples for a useful estimate, few enough to stay quick.
const MAX_SAMPLES: u32 = 64;
const MAX_POSITIONS: usize = 400;
/// Live sampler sessions; older ones are closed first beyond this.
const MAX_SESSIONS: usize = 2;

/// A move with the probability the engine gives it (`engine_move_policy`).
#[derive(Debug, Clone, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PolicyMove {
    pub uci: String,
    pub probability: f32,
}

#[derive(Debug, Clone, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SampledMove {
    pub uci: String,
    pub count: u32,
}

struct Session {
    /// Engine path, arguments and options the process was started with.
    identity: String,
    process: BaseEngine,
    last_used: Instant,
}

static SESSIONS: LazyLock<Mutex<HashMap<String, Session>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

async fn start(
    engine: &str,
    engine_args: &[String],
    uci_options: &[EngineOption],
) -> Result<BaseEngine, Error> {
    let mut process = BaseEngine::spawn(PathBuf::from(engine), engine_args).await?;
    process.init_uci().await?;
    for option in uci_options {
        process
            .set_option_if_supported(&option.name, &option.value)
            .await?;
    }
    // Pure sampling from the policy, one candidate line (the others are not needed).
    process.set_option_if_supported("Temperature", "1").await?;
    process.set_option_if_supported("TopP", "1").await?;
    process.set_option_if_supported("MultiPV", 1).await?;
    Ok(process)
}

/// Samples per position, most frequent first. Options such as Maia's `Elo` come from the caller.
#[tauri::command]
#[specta::specta]
pub async fn sample_engine_moves(
    id: String,
    engine: String,
    engine_args: Vec<String>,
    fens: Vec<String>,
    samples: u32,
    uci_options: Vec<EngineOption>,
    state: tauri::State<'_, AppState>,
    app: tauri::AppHandle,
) -> Result<Vec<Vec<SampledMove>>, Error> {
    if fens.is_empty() {
        return Ok(Vec::new());
    }
    if fens.len() > MAX_POSITIONS {
        return Err(Error::InvalidRequest(format!(
            "At most {MAX_POSITIONS} positions per request"
        )));
    }
    let samples = samples.clamp(1, MAX_SAMPLES);
    let cancelled = Arc::new(AtomicBool::new(false));
    if let Some(previous) = state
        .analysis_cancel_flags
        .insert(id.clone(), cancelled.clone())
    {
        previous.store(true, Ordering::SeqCst);
    }
    let identity = format!(
        "{engine}|{}|{}",
        engine_args.join(" "),
        uci_options
            .iter()
            .map(|option| format!("{}={}", option.name, option.value))
            .collect::<Vec<_>>()
            .join(";")
    );
    let result = async {
        let mut sessions = SESSIONS.lock().await;
        let reuse = sessions
            .get(&id)
            .is_some_and(|session| session.identity == identity);
        if !reuse {
            if let Some(mut old) = sessions.remove(&id) {
                old.process.kill_sync();
            }
            close_oldest_beyond_limit(&mut sessions);
            let process = start(&engine, &engine_args, &uci_options).await?;
            sessions.insert(
                id.clone(),
                Session {
                    identity: identity.clone(),
                    process,
                    last_used: Instant::now(),
                },
            );
        }
        let session = sessions.get_mut(&id).expect("inserted above");
        session.last_used = Instant::now();
        let outcome = sample(&mut session.process, &fens, samples, &cancelled, |done| {
            let _ = update_progress(
                &state.progress_state,
                &app,
                id.clone(),
                done as f32 / fens.len() as f32 * 100.0,
                false,
            );
        })
        .await;
        if outcome.is_err() {
            // A cancelled or broken process is not reused.
            if let Some(mut session) = sessions.remove(&id) {
                session.process.kill_sync();
            }
        }
        outcome
    }
    .await;
    state
        .analysis_cancel_flags
        .remove_if(&id, |_, current| Arc::ptr_eq(current, &cancelled));
    let _ = update_progress(&state.progress_state, &app, id, 100.0, true);
    result
}

/// The engine's whole move distribution for each position, one query per position, for engines
/// that report it: Maia 3 through Onyx's policy wrapper (`bot_candidates::policy_launch`). Sixteen
/// samples cost sixteen queries and only estimate it. `None` when the engine cannot report it (not
/// a Maia 3 launcher with its Python next to it): the caller samples instead. Shares the sessions
/// of `sample_engine_moves`, so the process stays alive between requests of the same `id`.
#[tauri::command]
#[specta::specta]
pub async fn engine_move_policy(
    id: String,
    engine: String,
    engine_args: Vec<String>,
    fens: Vec<String>,
    uci_options: Vec<EngineOption>,
    state: tauri::State<'_, AppState>,
    app: tauri::AppHandle,
) -> Result<Option<Vec<Vec<PolicyMove>>>, Error> {
    use tauri::Manager;
    if fens.is_empty() {
        return Ok(Some(Vec::new()));
    }
    if fens.len() > MAX_POSITIONS {
        return Err(Error::InvalidRequest(format!(
            "At most {MAX_POSITIONS} positions per request"
        )));
    }
    let scripts_dir = app.path().app_data_dir()?.join("scripts");
    let Some((program, args)) =
        policy_launch(std::path::Path::new(&engine), &engine_args, &scripts_dir)?
    else {
        return Ok(None);
    };
    let cancelled = Arc::new(AtomicBool::new(false));
    if let Some(previous) = state
        .analysis_cancel_flags
        .insert(id.clone(), cancelled.clone())
    {
        previous.store(true, Ordering::SeqCst);
    }
    let identity = format!(
        "policy|{engine}|{}|{}",
        engine_args.join(" "),
        uci_options
            .iter()
            .map(|option| format!("{}={}", option.name, option.value))
            .collect::<Vec<_>>()
            .join(";")
    );
    let result = async {
        let mut sessions = SESSIONS.lock().await;
        let reuse = sessions
            .get(&id)
            .is_some_and(|session| session.identity == identity);
        if !reuse {
            if let Some(mut old) = sessions.remove(&id) {
                old.process.kill_sync();
            }
            close_oldest_beyond_limit(&mut sessions);
            let mut process = BaseEngine::spawn(program, &args).await?;
            process.init_uci().await?;
            for option in &uci_options {
                process
                    .set_option_if_supported(&option.name, &option.value)
                    .await?;
            }
            process.set_option_if_supported("MultiPV", 1).await?;
            let names: Vec<String> = uci_options.iter().map(|o| o.name.clone()).collect();
            prepare_policy_output(&mut process, std::path::Path::new(&engine), &names).await?;
            sessions.insert(
                id.clone(),
                Session {
                    identity: identity.clone(),
                    process,
                    last_used: Instant::now(),
                },
            );
        }
        let session = sessions.get_mut(&id).expect("inserted above");
        session.last_used = Instant::now();
        let outcome = policies(&mut session.process, &fens, &cancelled, |done| {
            let _ = update_progress(
                &state.progress_state,
                &app,
                id.clone(),
                done as f32 / fens.len() as f32 * 100.0,
                false,
            );
        })
        .await;
        if !matches!(outcome, Ok(Some(_))) {
            // A cancelled, broken or policy-less process is not reused.
            if let Some(mut session) = sessions.remove(&id) {
                session.process.kill_sync();
            }
        }
        outcome
    }
    .await;
    state
        .analysis_cancel_flags
        .remove_if(&id, |_, current| Arc::ptr_eq(current, &cancelled));
    let _ = update_progress(&state.progress_state, &app, id, 100.0, true);
    result
}

/// Closes the least recently used sessions until there is room for a new one.
fn close_oldest_beyond_limit(sessions: &mut HashMap<String, Session>) {
    while sessions.len() >= MAX_SESSIONS {
        let oldest = sessions
            .iter()
            .min_by_key(|(_, session)| session.last_used)
            .map(|(key, _)| key.clone());
        match oldest.and_then(|key| sessions.remove(&key)) {
            Some(mut session) => session.process.kill_sync(),
            None => break,
        }
    }
}

/// One query per position; `None` as soon as the wrapper does not print a policy.
async fn policies(
    process: &mut BaseEngine,
    fens: &[String],
    cancelled: &AtomicBool,
    progress: impl Fn(usize),
) -> Result<Option<Vec<Vec<PolicyMove>>>, Error> {
    let started = Instant::now();
    let mut result = Vec::with_capacity(fens.len());
    for (index, fen) in fens.iter().enumerate() {
        progress(index);
        if cancelled.load(Ordering::SeqCst) {
            return Err(Error::AnalysisCancelled);
        }
        process.set_position(fen, &[]).await?;
        process.go(&GoMode::Nodes(1)).await?;
        let (_, policy) = wait_for_maia_move(process).await?;
        let Some(policy) = policy else {
            return Ok(None);
        };
        result.push(
            policy
                .into_iter()
                .filter(|candidate| candidate.probability > 0.0)
                .map(|candidate| PolicyMove {
                    uci: candidate.uci,
                    probability: candidate.probability,
                })
                .collect(),
        );
    }
    info!(
        "Move policy: {} positions in {} ms",
        fens.len(),
        started.elapsed().as_millis()
    );
    Ok(Some(result))
}

/// Ends the sampler process of a session.
#[tauri::command]
#[specta::specta]
pub async fn close_engine_sampler(id: String) -> Result<(), Error> {
    if let Some(mut session) = SESSIONS.lock().await.remove(&id) {
        let _ = session.process.quit().await;
        session.process.kill_sync();
    }
    Ok(())
}

async fn sample(
    process: &mut BaseEngine,
    fens: &[String],
    samples: u32,
    cancelled: &AtomicBool,
    progress: impl Fn(usize),
) -> Result<Vec<Vec<SampledMove>>, Error> {
    let started = Instant::now();
    let mut result = Vec::with_capacity(fens.len());
    for (index, fen) in fens.iter().enumerate() {
        progress(index);
        let mut counts: HashMap<String, u32> = HashMap::new();
        for _ in 0..samples {
            if cancelled.load(Ordering::SeqCst) {
                return Err(Error::AnalysisCancelled);
            }
            process.set_position(fen, &[]).await?;
            process.go(&GoMode::Nodes(1)).await?;
            let best = process.wait_for_bestmove().await?;
            if best != "0000" && best != "(none)" {
                *counts.entry(best).or_default() += 1;
            }
        }
        let mut moves: Vec<SampledMove> = counts
            .into_iter()
            .map(|(uci, count)| SampledMove { uci, count })
            .collect();
        moves.sort_by(|a, b| b.count.cmp(&a.count).then_with(|| a.uci.cmp(&b.uci)));
        result.push(moves);
    }
    info!(
        "Move sampling: {} positions × {samples} samples in {} ms",
        fens.len(),
        started.elapsed().as_millis()
    );
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Times sampling (16 queries) against reading the policy (1 query) with a real Maia 3
    /// launcher: `ONYX_MAIA_PATH`. `cargo test --release policy_vs_sampling -- --ignored --nocapture`.
    #[tokio::test]
    #[ignore = "needs Maia 3 with its Python"]
    async fn policy_vs_sampling() {
        let path = std::env::var("ONYX_MAIA_PATH").expect("ONYX_MAIA_PATH");
        let options = [EngineOption {
            name: "Elo".into(),
            value: "1500".into(),
        }];
        let mut fens = Vec::new();
        let mut position = shakmaty::Chess::default();
        for uci in [
            "e2e4", "e7e5", "g1f3", "b8c6", "f1b5", "a7a6", "b5a4", "g8f6", "e1g1", "f8e7", "f1e1",
            "b7b5", "a4b3", "d7d6", "c2c3", "e8g8", "h2h3", "c6a5", "b3c2", "c7c5", "d2d4", "d8c7",
            "b1d2", "c5d4", "c3d4", "a5c6", "d2b3", "a6a5", "c1e3", "a5a4",
        ] {
            use shakmaty::Position;
            let m = uci
                .parse::<shakmaty::uci::UciMove>()
                .unwrap()
                .to_move(&position)
                .unwrap();
            position.play_unchecked(&m);
            fens.push(
                shakmaty::fen::Fen::from_position(position.clone(), shakmaty::EnPassantMode::Legal)
                    .to_string(),
            );
        }
        let cancelled = AtomicBool::new(false);

        let mut sampler = start(&path, &[], &options).await.unwrap();
        let timer = Instant::now();
        let sampled = sample(&mut sampler, &fens, 16, &cancelled, |_| {})
            .await
            .unwrap();
        let sampling_ms = timer.elapsed().as_millis();
        let _ = sampler.quit().await;

        let scripts = std::env::temp_dir().join("onyx-policy-test");
        let (program, args) = policy_launch(std::path::Path::new(&path), &[], &scripts)
            .unwrap()
            .expect("a Maia 3 launcher");
        let mut reader = BaseEngine::spawn(program, &args).await.unwrap();
        reader.init_uci().await.unwrap();
        reader.set_option_if_supported("Elo", "1500").await.unwrap();
        let timer = Instant::now();
        let policy = policies(&mut reader, &fens, &cancelled, |_| {})
            .await
            .unwrap()
            .expect("the wrapper prints the policy");
        let policy_ms = timer.elapsed().as_millis();
        let _ = reader.quit().await;

        let same_top = sampled
            .iter()
            .zip(&policy)
            .filter(|(s, p)| s.first().map(|m| &m.uci) == p.first().map(|m| &m.uci))
            .count();
        println!(
            "{} positions: sampling (16 queries) {sampling_ms} ms, policy (1 query) {policy_ms} ms; \
             same most frequent move in {same_top}",
            fens.len()
        );
        assert_eq!(policy.len(), fens.len());
    }

    /// DSC through the same path as Maia: `ONYX_DSC_PATH`.
    /// `cargo test --release dsc_policy_is_read -- --ignored --nocapture`.
    #[tokio::test]
    #[ignore = "needs a DSC engine"]
    async fn dsc_policy_is_read() {
        let path = std::env::var("ONYX_DSC_PATH").expect("ONYX_DSC_PATH");
        let scripts = std::env::temp_dir().join("onyx-policy-test");
        let (program, args) = policy_launch(std::path::Path::new(&path), &[], &scripts)
            .unwrap()
            .expect("DSC reports its policy");
        let mut engine = BaseEngine::spawn(program, &args).await.unwrap();
        engine.init_uci().await.unwrap();
        engine.set_option_if_supported("Elo", "1800").await.unwrap();
        engine.set_option_if_supported("MultiPV", 1).await.unwrap();
        prepare_policy_output(&mut engine, std::path::Path::new(&path), &["Elo".into()])
            .await
            .unwrap();
        let fens =
            vec!["r1bqkbnr/1ppp1ppp/p1n5/1B2p3/4P3/5N2/PPPP1PPP/RNBQK2R w KQkq - 0 4".to_string()];
        let cancelled = AtomicBool::new(false);
        let policy = policies(&mut engine, &fens, &cancelled, |_| {})
            .await
            .unwrap()
            .expect("DSC prints its probabilities");
        let _ = engine.quit().await;
        let total: f32 = policy[0].iter().map(|m| m.probability).sum();
        println!(
            "{:?}, total {total:.3}",
            &policy[0][..policy[0].len().min(5)]
        );
        // The probabilities are read; which move leads depends on the model (a DSC with history
        // predicts much worse from a lone FEN: the `-fen` variants are trained for that).
        assert!(policy[0].len() > 1 && total > 0.7);
    }
}
