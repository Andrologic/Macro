use std::net::IpAddr;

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

/// Whether a device names an address of the local network that Argentic may call
/// once a plan approves it: a private IP literal over HTTPS, or the machine itself
/// over HTTP too. Any other address must pass for a public one.
///
/// A name is never local, because its address could change after the approval.
pub(crate) fn declared_local(value: &str) -> bool {
    let Some((scheme, rest)) = value.split_once("://") else {
        return false;
    };
    let authority = rest.split('/').next().unwrap_or_default();
    let Some(address) = literal(authority) else {
        return false;
    };
    match scheme {
        "https" => address.is_loopback() || private(address),
        "http" => address.is_loopback(),
        _ => false,
    }
}

/// IP literal in its canonical form, with an optional port. The user then approves
/// the very address that is called.
fn literal(authority: &str) -> Option<IpAddr> {
    let (host, port) = match authority.strip_prefix('[') {
        Some(rest) => rest.split_once(']')?,
        None => authority.split_at(authority.find(':').unwrap_or(authority.len())),
    };
    let address: IpAddr = host.parse().ok()?;
    let valid_port = port.is_empty()
        || port.strip_prefix(':').is_some_and(|port| {
            port.parse::<u16>()
                .is_ok_and(|number| number != 0 && number.to_string() == port)
        });
    (valid_port && address.is_ipv6() == authority.starts_with('[') && address.to_string() == host)
        .then_some(address)
}

/// RFC 1918 and RFC 4193 only. Link-local addresses reach metadata services.
fn private(address: IpAddr) -> bool {
    match address {
        IpAddr::V4(address) => address.is_private(),
        IpAddr::V6(address) => address.is_unique_local(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_canonical_private_literals_are_declared_local() {
        for value in [
            "https://10.0.0.1/v1",
            "https://172.16.0.1",
            "https://172.31.255.254:8443/v1",
            "https://192.168.1.20:8443/v1",
            "https://[fd00::20]:8443/v1",
            "https://127.0.0.1/v1",
            "https://[::1]/v1",
            "http://127.0.0.1:11434/v1",
            "http://[::1]:11434/v1",
        ] {
            assert!(declared_local(value), "{value}");
            assert!(destination(value, true), "{value}");
            assert!(!destination(value, false), "{value}");
        }
    }

    #[test]
    fn every_other_address_stays_subject_to_the_public_rules() {
        for value in [
            // Clear text to another machine.
            "http://192.168.1.20/v1",
            "http://[fd00::20]/v1",
            "http://first.example.test/v1",
            // Names, even local ones.
            "http://localhost:11434/v1",
            "https://localhost/v1",
            "https://model.local/v1",
            "https://192.168.1.20.example.test.lan/v1",
            // Public, shared, link-local, unspecified and mapped addresses.
            "https://8.8.8.8/v1",
            "https://172.32.0.1/v1",
            "https://100.64.0.1/v1",
            "https://169.254.169.254/v1",
            "https://0.0.0.0/v1",
            "https://[2001:db8::1]/v1",
            "https://[fe80::1]/v1",
            "https://[::]/v1",
            "https://[::ffff:192.168.1.20]/v1",
            // Forms that do not show the called address, or malformed ones.
            "https://192.168.1/v1",
            "https://3232235796/v1",
            "https://0xc0a80114/v1",
            "https://192.168.001.020/v1",
            "https://[FD00::20]/v1",
            "https://[fd00:0::20]/v1",
            "https://[192.168.1.20]/v1",
            "https://fd00::20/v1",
            "https://192.168.1.20:0/v1",
            "https://192.168.1.20:65536/v1",
            "https://192.168.1.20:/v1",
            "https://192.168.1.20:+443/v1",
            "https://[fd00::20]8443/v1",
            "HTTPS://192.168.1.20/v1",
            "https://user@192.168.1.20/v1",
            "https://192.168.1.20@8.8.8.8/v1",
            "https://192.168.1.20\\@example.test/v1",
            "ftp://127.0.0.1/v1",
        ] {
            assert!(!declared_local(value), "{value}");
            assert!(!destination(value, false), "{value}");
        }
        assert!(!declared_local("https://first.example.test/v1"));
        assert!(destination("https://first.example.test/v1", false));
        for suffix in ["?key=1", "#part", "/a b"] {
            let value = format!("https://192.168.1.20/v1{suffix}");
            assert!(!destination(&value, declared_local(&value)), "{value}");
        }
    }
}
