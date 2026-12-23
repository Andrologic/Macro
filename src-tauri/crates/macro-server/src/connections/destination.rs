/// Address accepted by a plan. The host classifies it, but an address that is
/// visibly local or in clear text can never pass for a public one.
pub(crate) fn destination(value: &str, local_network: bool) -> bool {
    let secure = value.strip_prefix("https://");
    let Some(rest) = secure.or_else(|| value.strip_prefix("http://")) else {
        return false;
    };
    let authority = rest.split('/').next().unwrap_or_default();
    if value.len() > 2048
        || authority.is_empty()
        || rest.contains(|c: char| c.is_whitespace() || c.is_control() || "@?#\\".contains(c))
    {
        return false;
    }
    local_network || (secure.is_some() && public_name(authority))
}

/// A complete DNS name with an optional port, never an IP literal.
fn public_name(authority: &str) -> bool {
    let (host, port) = authority.split_once(':').unwrap_or((authority, "443"));
    let labels: Vec<_> = host.split('.').collect();
    let last = labels.last().copied().unwrap_or_default();
    let reserved = ["local", "localhost", "internal", "lan"];
    port.parse::<u16>().is_ok_and(|port| port != 0)
        && labels.len() > 1
        && labels.iter().all(|label| {
            !label.is_empty()
                && label
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
        && last.starts_with(|c: char| c.is_ascii_alphabetic())
        && !reserved.iter().any(|name| last.eq_ignore_ascii_case(name))
        && !host.to_ascii_lowercase().ends_with(".home.arpa")
}
