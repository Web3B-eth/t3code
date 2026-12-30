// Compiled into the pinned codex-exec. Keep the admitted turn ID, the authorized
// connection and the JSONL processor alive across a dropped Cloud attachment.
use super::*;
use codex_app_server_client::AppServerRequestHandle;
use codex_app_server_protocol::{
    ThreadTurnsListParams, Turn, TurnItemsView, TurnStatus, TurnsPage,
};

pub(super) fn notice(processor: &mut dyn EventProcessor, state: &str, cause: &str) {
    processor.output().stdout(
        serde_json::json!({
            "type": "cloud.connection", "state": state, "cause": cause
        })
        .to_string(),
    );
}

async fn find_turn(
    client: &AppServerClient,
    ids: &mut RequestIdSequencer,
    thread: &str,
    id: &str,
) -> anyhow::Result<Turn> {
    let mut cursor = None;
    let mut seen = HashSet::new();
    loop {
        let page: TurnsPage = client
            .request_typed(ClientRequest::ThreadTurnsList {
                request_id: ids.next(),
                params: ThreadTurnsListParams {
                    thread_id: thread.to_owned(),
                    cursor,
                    limit: Some(20),
                    defer_images: false,
                    sort_direction: Some(codex_app_server_protocol::SortDirection::Desc),
                    items_view: Some(TurnItemsView::NotLoaded),
                },
            })
            .await?;
        if let Some(turn) = page.data.into_iter().find(|turn| turn.id == id) {
            return Ok(turn);
        }
        cursor = page.next_cursor.filter(|next| seen.insert(next.clone()));
        anyhow::ensure!(cursor.is_some(), "admitted turn missing from history");
    }
}

pub(super) fn transient(error: &TypedRequestError) -> bool {
    matches!(error, TypedRequestError::Transport { source, .. }
        if matches!(source.kind(), std::io::ErrorKind::ConnectionAborted | std::io::ErrorKind::TimedOut))
}

// A live attachment need not replay a completion that landed in the gap.
// The worker invalidates this refresh signal if the attachment changes.
pub(super) async fn confirm(
    handle: AppServerRequestHandle,
    thread: String,
    id: String,
) -> anyhow::Result<()> {
    let AppServerRequestHandle::Cloud(handle) = handle else {
        anyhow::bail!("Cloud only");
    };
    let timeout = Duration::from_secs(15);
    let mut delay = Duration::from_millis(500);
    loop {
        tokio::time::sleep(delay).await;
        let probe = handle.probe_restored_turn(thread.clone(), &id, timeout);
        match tokio::time::timeout(timeout, probe).await {
            Ok(Ok(Some(refresh))) => {
                // A concurrent loss can already have retired the attachment.
                let _ = refresh.send(());
                return Ok(());
            }
            Ok(Err(error)) if !transient(&error) => anyhow::bail!("history unavailable"),
            _ => delay = (delay * 2).min(Duration::from_secs(30)),
        }
    }
}

pub(super) async fn recover(
    client: &AppServerClient,
    ids: &mut RequestIdSequencer,
    thread: &str,
    id: &str,
    mut terminal_seen: bool,
) -> anyhow::Result<Option<Turn>> {
    // A transport failure invalidates the held stream. Drop it before backing
    // off, and retain any completion evidence within the same outer deadline.
    let mut delay = Duration::from_millis(500);
    loop {
        match recover_once(client, ids, thread, id, &mut terminal_seen).await {
            Err(error)
                if error
                    .downcast_ref::<TypedRequestError>()
                    .is_some_and(transient)
                    || error.downcast_ref::<std::io::Error>().is_some_and(|e| {
                        matches!(
                            e.kind(),
                            std::io::ErrorKind::ConnectionAborted | std::io::ErrorKind::TimedOut
                        )
                    }) =>
            {
                tokio::time::sleep(delay).await;
                delay = (delay * 2).min(Duration::from_secs(5));
            }
            result => return result,
        }
    }
}

async fn recover_once(
    client: &AppServerClient,
    ids: &mut RequestIdSequencer,
    thread: &str,
    id: &str,
    terminal_seen: &mut bool,
) -> anyhow::Result<Option<Turn>> {
    let AppServerRequestHandle::Cloud(handle) = client.request_handle() else {
        anyhow::bail!("Cloud only");
    };
    let (settings, release) = handle
        .resume_disconnected_thread(thread.to_owned(), true, Duration::from_secs(15))
        .await?;
    anyhow::ensure!(
        settings.is_some_and(|s| s.thread.id == thread),
        "attachment unavailable"
    );
    let mut turn = find_turn(client, ids, thread, id).await?;
    // After the worker consumes a restored turn's completion, its saved
    // header can lag. Reinstalling here would wait for an event already seen.
    while *terminal_seen && turn.status == TurnStatus::InProgress {
        tokio::time::sleep(Duration::from_millis(500)).await;
        turn = find_turn(client, ids, thread, id).await?;
    }
    if turn.status == TurnStatus::InProgress {
        release.install(Some(id.to_owned())).await?;
        return Ok(None);
    }
    *terminal_seen = true;
    // Hold the replacement for the login and network checks on every page.
    // A saved header can precede the answer. Never promote progress text.
    for delay in [0, 500, 1000, 2000, 4000] {
        tokio::time::sleep(Duration::from_millis(delay)).await;
        let mut done = ServerNotification::TurnCompleted(TurnCompletedNotification {
            thread_id: thread.to_owned(),
            turn: turn.clone(),
        });
        maybe_backfill_turn_completed_items(
            false,
            ThreadHistoryMode::Paginated,
            client,
            ids,
            &mut done,
        )
        .await?;
        let ServerNotification::TurnCompleted(mut done) = done else {
            unreachable!()
        };
        if done.turn.status != TurnStatus::Completed
            || done.turn.items.iter().any(|item| {
                matches!(&item.payload, ThreadItemPayload::AgentMessage {
                phase: Some(codex_protocol::models::MessagePhase::FinalAnswer), text, ..
            } if !text.trim().is_empty())
            })
        {
            done.turn.items_view = TurnItemsView::Full;
            return Ok(Some(done.turn));
        }
    }
    anyhow::bail!("final reply unavailable")
}
