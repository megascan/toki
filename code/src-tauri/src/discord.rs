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

#[tauri::command(async)]
pub fn discord_post(url: String, payload: serde_json::Value) -> Result<(), String> {
    let url = validate_webhook(&url)?;
    let body = serde_json::to_string(&payload).map_err(|e| format!("payload: {e}"))?;
    match ureq::post(url.as_str())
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

#[cfg(test)]
mod tests {
    use super::*;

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
}
