//! HTTPS transport bound to one configured Connect relay. No automatic replay.
use super::{
    session::RelayOrigin,
    transport::{
        Access, Method, RelayReply, RelayRequest, RelayTransport, TransportError, BODY_BYTES,
        POLL_MS,
    },
};
use reqwest::{header, redirect, retry, Client, ClientBuilder, Url};
use std::time::Duration;
use TransportError::{Interrupted, Offline};

/// Construct one client per configured relay. Its origin is never chosen by a delivery.
pub struct HttpsRelay {
    origin: RelayOrigin,
    client: Client,
}

impl HttpsRelay {
    pub fn new(origin: RelayOrigin) -> Result<Self, TransportError> {
        Self::build(origin, Client::builder())
    }

    fn build(origin: RelayOrigin, builder: ClientBuilder) -> Result<Self, TransportError> {
        let url = Url::parse(origin.as_str()).map_err(|_| Offline)?;
        // A normalized host must agree with the origin used in signed statements.
        if url.origin().ascii_serialization() != origin.as_str() {
            return Err(Offline);
        }
        let client = builder
            .use_rustls_tls()
            .https_only(true)
            .no_proxy()
            .redirect(redirect::Policy::none())
            .retry(retry::never())
            .no_gzip()
            .no_brotli()
            .no_deflate()
            .no_zstd()
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_millis(POLL_MS as u64 + 10_000))
            .build()
            .map_err(|_| Offline)?;
        Ok(Self { origin, client })
    }
}

impl RelayTransport for HttpsRelay {
    async fn send(&self, request: RelayRequest<'_>) -> Result<RelayReply, TransportError> {
        if request.origin != &self.origin
            || request.body.len() > BODY_BYTES
            || (request.route.access() == Access::Session) != request.session.is_some()
        {
            return Err(Offline);
        }
        let path = request.route.path().map_err(|_| Offline)?;
        let url = format!("{}{path}", self.origin.as_str());
        let mut builder = match request.route.method() {
            Method::Get if request.body.is_empty() => self.client.get(url),
            Method::Get => return Err(Offline),
            Method::Post => self
                .client
                .post(url)
                .header(header::CONTENT_TYPE, "application/json")
                .body(request.body.to_vec()),
        };
        if let Some(session) = request.session {
            builder =
                builder.bearer_auth(session.token(request.route).map_err(|_| Offline)?.expose());
        }
        let mut reply = builder.send().await.map_err(|error| {
            if error.is_builder() || error.is_connect() {
                Offline
            } else {
                Interrupted
            }
        })?;
        let status = reply.status();
        if status.is_redirection()
            || reply
                .content_length()
                .is_some_and(|size| size > BODY_BYTES as u64)
        {
            return Err(Interrupted);
        }
        let mut body = Vec::new();
        while let Some(bytes) = reply.chunk().await.map_err(|_| Interrupted)? {
            if bytes.len() > BODY_BYTES - body.len() {
                return Err(Interrupted);
            }
            body.extend_from_slice(&bytes);
        }
        Ok(RelayReply {
            status: status.as_u16(),
            body,
        })
    }
}

#[cfg(all(test, target_os = "linux"))]
mod tests;
