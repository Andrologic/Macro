//! Return of the browser after a person authorized an account for their personal
//! server. This computer only carries the answer, sealed, to that server: it checks
//! nothing, exchanges nothing and stores nothing.
use axum::{
    extract::{RawQuery, State},
    http::header,
    response::IntoResponse,
    routing::get,
    Router,
};
use std::{
    collections::HashMap,
    sync::{Arc, LazyLock, Mutex, PoisonError},
    time::Duration,
};
use tokio::sync::oneshot;

/// Same as the page prepared by the server.
const VALIDITY: Duration = Duration::from_secs(600);
/// Longest secret that a sealed request carries.
const MAX_ANSWER: usize = 8_192;
const MAX_WAITING: usize = 4;
const PAGE: &str = "Macro has received the answer. You can close this page.\nMacro a reçu la réponse. Vous pouvez fermer cette page.\n";

type Answer = Arc<Mutex<Option<oneshot::Sender<String>>>>;
/// Listeners by address. Dropping a receiver closes its listener.
static WAITING: LazyLock<Mutex<HashMap<String, oneshot::Receiver<String>>>> =
    LazyLock::new(Mutex::default);

/// Listen on a new address of the loopback, that nobody can guess.
#[tauri::command]
pub async fn mcp_account_listen() -> Result<String, String> {
    listen(VALIDITY).await
}

/// What the browser brought back, or an error after ten minutes or a cancellation.
#[tauri::command]
pub async fn mcp_account_answer(redirect_uri: String) -> Result<String, String> {
    let waiting = waiting().remove(&redirect_uri);
    let waiting = waiting.ok_or("unknown_callback")?;
    waiting.await.map_err(|_| "expired".to_string())
}

fn waiting() -> std::sync::MutexGuard<'static, HashMap<String, oneshot::Receiver<String>>> {
    WAITING.lock().unwrap_or_else(PoisonError::into_inner)
}

async fn listen(validity: Duration) -> Result<String, String> {
    let unavailable = |_| "callback_unavailable".to_string();
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .map_err(unavailable)?;
    let port = listener.local_addr().map_err(unavailable)?.port();
    let path = format!("/{}", uuid::Uuid::new_v4().simple());
    let (send, receive) = oneshot::channel();
    let (stop, stopped) = oneshot::channel::<()>();
    let answer: Answer = Arc::new(Mutex::new(Some(send)));
    let stop = Arc::new(Mutex::new(Some(stop)));
    let router = Router::new()
        .route(&path, get(received))
        .with_state((answer.clone(), stop));
    let redirect_uri = format!("http://127.0.0.1:{port}{path}");
    {
        let mut waiting = waiting();
        // An abandoned page must not keep a listener for its whole validity.
        waiting.retain(|_, receiver| {
            receiver
                .try_recv()
                .is_err_and(|error| error == oneshot::error::TryRecvError::Empty)
        });
        if waiting.len() >= MAX_WAITING {
            waiting.clear();
        }
        waiting.insert(redirect_uri.clone(), receive);
    }
    tokio::spawn(async move {
        let end = async move {
            tokio::select! {
                _ = stopped => {}
                () = tokio::time::sleep(validity) => {}
            }
        };
        let _ = axum::serve(listener, router)
            .with_graceful_shutdown(end)
            .await;
        // Tell whoever waits that nothing will come.
        answer.lock().unwrap_or_else(PoisonError::into_inner).take();
    });
    Ok(redirect_uri)
}

type Channels = (Answer, Arc<Mutex<Option<oneshot::Sender<()>>>>);

async fn received(
    State((answer, stop)): State<Channels>,
    RawQuery(query): RawQuery,
) -> impl IntoResponse {
    // The server checks the state. Without a code or an error, this is no answer.
    let named = |query: &String| {
        query
            .split('&')
            .any(|field| field.starts_with("code=") || field.starts_with("error="))
    };
    if let Some(query) = query.filter(|it| it.len() <= MAX_ANSWER && named(it)) {
        if let Some(answer) = answer.lock().unwrap_or_else(PoisonError::into_inner).take() {
            let _ = answer.send(query);
        }
        if let Some(stop) = stop.lock().unwrap_or_else(PoisonError::into_inner).take() {
            let _ = stop.send(());
        }
    }
    (
        [
            (header::CONTENT_TYPE, "text/plain; charset=utf-8"),
            (header::CACHE_CONTROL, "no-store"),
            (header::REFERRER_POLICY, "no-referrer"),
        ],
        PAGE,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn the_answer_is_given_once_to_the_page_that_asked() {
        let address = listen(VALIDITY).await.unwrap();
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let status = |url: String| {
            let client = client.clone();
            async move { client.get(url).send().await.unwrap().status().as_u16() }
        };
        let (origin, _) = address.rsplit_once('/').unwrap();
        assert_eq!(status(format!("{origin}/?code=guessed")).await, 404);
        // A page without an answer leaves the listener waiting.
        assert_eq!(status(address.clone()).await, 200);
        let query = "code=synthetic&state=synthetic%20state";
        assert_eq!(status(format!("{address}?{query}")).await, 200);
        assert_eq!(mcp_account_answer(address.clone()).await.unwrap(), query);
        assert_eq!(
            mcp_account_answer(address).await.unwrap_err(),
            "unknown_callback"
        );
    }

    #[tokio::test]
    async fn a_page_left_open_expires() {
        let address = listen(Duration::from_millis(20)).await.unwrap();
        assert_eq!(mcp_account_answer(address).await.unwrap_err(), "expired");
    }
}
