//! Discord webhook delivery for discovery picks (opt-in, user-supplied URL).
//! Sent from Rust so it doesn't depend on Discord's CORS headers, and the URL
//! is validated so this can't be used to POST arbitrary data elsewhere.

use std::time::Duration;
use url::Url;

const ALLOWED_HOSTS: &[&str] = &[
    "discord.com",
    "discordapp.com",
    "ptb.discord.com",
    "canary.discord.com",
];

fn validate_webhook(raw: &str) -> Result<Url, String> {
    let url = Url::parse(raw.trim()).map_err(|_| "Not a valid URL".to_string())?;
    if url.scheme() != "https" {
        return Err("Discord webhooks must use https".into());
    }
    let host = url.host_str().unwrap_or_default();
    if !ALLOWED_HOSTS.contains(&host) {
        return Err("Not a Discord webhook URL".into());
    }
    if !url.path().starts_with("/api/webhooks/") {
        return Err("Not a Discord webhook URL (expected /api/webhooks/…)".into());
    }
    Ok(url)
}

fn post_webhook(url: &str, payload: &serde_json::Value) -> Result<(), String> {
    let body = serde_json::to_string(payload).map_err(|e| format!("payload: {e}"))?;
    match ureq::post(url)
        .set("Content-Type", "application/json")
        .timeout(Duration::from_secs(15))
        .send_string(&body)
    {
        Ok(_) => Ok(()),
        Err(ureq::Error::Status(code, resp)) => {
            let text = resp.into_string().unwrap_or_default();
            Err(format!(
                "Discord webhook failed ({code}): {}",
                text.chars().take(200).collect::<String>()
            ))
        }
        Err(e) => Err(format!("Discord webhook failed: {e}")),
    }
}

#[tauri::command(async)]
pub fn discord_post(url: String, payload: serde_json::Value) -> Result<(), String> {
    let url = validate_webhook(&url)?;
    post_webhook(url.as_str(), &payload)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;
    use std::thread;
    use tiny_http::{Response, Server, StatusCode};

    #[test]
    fn accepts_real_webhooks() {
        assert!(validate_webhook("https://discord.com/api/webhooks/123/abc").is_ok());
        assert!(validate_webhook("https://discordapp.com/api/webhooks/1/x").is_ok());
        assert!(validate_webhook("https://canary.discord.com/api/webhooks/1/x").is_ok());
    }

    #[test]
    fn rejects_everything_else() {
        for bad in [
            "http://discord.com/api/webhooks/1/x",
            "https://evil.com/api/webhooks/1/x",
            "https://discord.com.evil.com/api/webhooks/1/x",
            "https://discord.com/api/users/@me",
            "https://127.0.0.1/api/webhooks/1/x",
            "not a url",
        ] {
            assert!(validate_webhook(bad).is_err(), "should reject {bad}");
        }
    }

    #[test]
    fn post_webhook_handles_200_success() {
        let server = Server::http("127.0.0.1:0").unwrap();
        let port = server.server_addr().to_ip().unwrap().port();
        let handle = thread::spawn(move || {
            let mut req = server.recv().unwrap();
            let ct = req
                .headers()
                .iter()
                .find(|h| h.field.as_str().as_str().eq_ignore_ascii_case("content-type"))
                .map(|h| h.value.as_str().to_string());
            let mut body = String::new();
            req.as_reader().read_to_string(&mut body).unwrap();
            req.respond(Response::from_string("ok").with_status_code(StatusCode(200)))
                .unwrap();
            (ct, body)
        });

        let payload = serde_json::json!({ "content": "hello toki" });
        post_webhook(&format!("http://127.0.0.1:{port}/api/webhooks/1/a"), &payload).unwrap();

        let (ct, body) = handle.join().unwrap();
        assert_eq!(ct.as_deref(), Some("application/json"));
        assert_eq!(serde_json::from_str::<serde_json::Value>(&body).unwrap(), payload);
    }

    #[test]
    fn post_webhook_truncates_non_2xx_error_body_at_200_chars() {
        let server = Server::http("127.0.0.1:0").unwrap();
        let port = server.server_addr().to_ip().unwrap().port();
        let long_body = format!("{}TAIL", "x".repeat(250));
        let expected_prefix = format!("Discord webhook failed (400): {}", "x".repeat(200));
        let handle = thread::spawn(move || {
            let req = server.recv().unwrap();
            req.respond(Response::from_string(long_body).with_status_code(StatusCode(400)))
                .unwrap();
        });

        let err = post_webhook(
            &format!("http://127.0.0.1:{port}/api/webhooks/1/a"),
            &serde_json::json!({ "content": "hi" }),
        )
        .unwrap_err();
        handle.join().unwrap();
        assert_eq!(err, expected_prefix);
        assert!(!err.contains("TAIL"));
    }

    #[test]
    fn post_webhook_surfaces_transport_errors() {
        // Bind and immediately drop a listener to obtain a closed local port.
        let port = {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            listener.local_addr().unwrap().port()
        };
        let err = post_webhook(
            &format!("http://127.0.0.1:{port}/api/webhooks/1/a"),
            &serde_json::json!({ "content": "hi" }),
        )
        .unwrap_err();
        assert!(err.starts_with("Discord webhook failed: "), "{err}");
    }
}
