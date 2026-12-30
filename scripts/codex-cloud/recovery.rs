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

pub(super) async fn recover(
    client: &AppServerClient,
    ids: &mut RequestIdSequencer,
    thread: &str,
    id: &str,
) -> anyhow::Result<Option<Turn>> {
    let AppServerRequestHandle::Cloud(handle) = client.request_handle() else {
        anyhow::bail!("Cloud only");
    };
    // This API only attaches. Dropping the guard abandons the replacement.
    let (settings, release) = handle
        .resume_disconnected_thread(thread.to_owned(), true, Duration::from_secs(15))
        .await?;
    anyhow::ensure!(
        settings.is_some_and(|s| s.thread.id == thread),
        "attachment unavailable"
    );
    let turn = find_turn(client, ids, thread, id).await?;
    if turn.status != TurnStatus::InProgress {
        // Use exec's normal paginated completion backfill, even when another
        // client has since started a newer turn.
        let mut done = ServerNotification::TurnCompleted(TurnCompletedNotification {
            thread_id: thread.to_owned(),
            turn,
        });
        // Keep the replacement held through the history reads. This also keeps
        // Codex's current-login and network-permit checks on every page.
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
        done.turn.items_view = TurnItemsView::Full;
        return Ok(Some(done.turn));
    }
    release.install(Some(id.to_owned())).await?;
    Ok(None)
}
