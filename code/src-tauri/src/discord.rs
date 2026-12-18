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

pub struct DiscordClient {
    agent: ureq::Agent,
    #[cfg(test)]
    allow_test_hosts: Vec<String>,
    #[cfg(test)]
    allow_http: bool,
}

impl Default for DiscordClient {
    fn default() -> Self {
        Self::new(ureq::AgentBuilder::new().timeout(Duration::from_secs(15)).build())
    }
}

impl DiscordClient {
    pub fn new(agent: ureq::Agent) -> Self {
        Self {
            agent,
            #[cfg(test)]
            allow_test_hosts: Vec::new(),
            #[cfg(test)]
            allow_http: false,
        }
    }

    #[cfg(test)]
    fn with_test_hosts(agent: ureq::Agent, hosts: Vec<String>, allow_http: bool) -> Self {
        Self {
            agent,
            allow_test_hosts: hosts,
            allow_http,
        }
    }

    fn validate_webhook(&self, raw: &str) -> Result<Url, String> {
        let url = Url::parse(raw.trim()).map_err(|_| "Not a valid URL".to_string())?;
        #[cfg(test)]
        let scheme_ok = url.scheme() == "https" || (self.allow_http && url.scheme() == "http");
        #[cfg(not(test))]
        let scheme_ok = url.scheme() == "https";
        if !scheme_ok {
            return Err("Discord webhooks must use https".into());
        }
        let host = url.host_str().unwrap_or_default();
        #[cfg(test)]
        let host_ok = ALLOWED_HOSTS.contains(&host) || self.allow_test_hosts.iter().any(|h| h == host);
        #[cfg(not(test))]
        let host_ok = ALLOWED_HOSTS.contains(&host);
        if !host_ok {
            return Err("Not a Discord webhook URL".into());
        }
        if !url.path().starts_with("/api/webhooks/") {
            return Err("Not a Discord webhook URL (expected /api/webhooks/…)".into());
        }
        Ok(url)
    }

    pub fn post(&self, url: &str, payload: &serde_json::Value) -> Result<(), String> {
        let url = self.validate_webhook(url)?;
        let body = serde_json::to_string(payload).map_err(|e| format!("payload: {e}"))?;
        match self
            .agent
            .post(url.as_str())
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
}

#[tauri::command(async)]
pub fn discord_post(url: String, payload: serde_json::Value) -> Result<(), String> {
    DiscordClient::default().post(&url, &payload)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};
    use std::thread;
    use tiny_http::{Response, Server, StatusCode};

    #[test]
    fn accepts_real_webhooks() {
        let client = DiscordClient::default();
        assert!(client.validate_webhook("https://discord.com/api/webhooks/123/abc").is_ok());
        assert!(client.validate_webhook("https://discordapp.com/api/webhooks/1/x").is_ok());
        assert!(client.validate_webhook("https://canary.discord.com/api/webhooks/1/x").is_ok());
    }

    #[test]
    fn rejects_everything_else() {
        let client = DiscordClient::default();
        for bad in [
            "http://discord.com/api/webhooks/1/x",
            "https://evil.com/api/webhooks/1/x",
            "https://discord.com.evil.com/api/webhooks/1/x",
            "https://discord.com/api/users/@me",
            "https://127.0.0.1/api/webhooks/1/x",
            "not a url",
        ] {
            assert!(client.validate_webhook(bad).is_err(), "should reject {bad}");
        }
    }

    #[test]
    fn posts_payload_to_mock_webhook_and_surfaces_errors() {
        let server = Arc::new(Server::http("127.0.0.1:0").unwrap());
        let port = server.server_addr().to_ip().unwrap().port();
        let captured = Arc::new(Mutex::new(Vec::<(String, String)>::new()));
        let captured_t = Arc::clone(&captured);
        let srv = Arc::clone(&server);
        let handle = thread::spawn(move || {
            for mut req in srv.incoming_requests() {
                let path = req.url().to_string();
                let mut body = String::new();
                let _ = req.as_reader().read_to_string(&mut body);
                captured_t.lock().unwrap().push((path.clone(), body));
                if path.ends_with("/ok") {
                    let _ = req.respond(Response::empty(StatusCode(204)));
                } else {
                    let _ = req.respond(Response::from_string("bad payload").with_status_code(StatusCode(400)));
                }
            }
        });

        let client = DiscordClient::with_test_hosts(
            ureq::AgentBuilder::new().timeout(Duration::from_secs(5)).build(),
            vec!["127.0.0.1".into()],
            true,
        );
        let payload = serde_json::json!({ "content": "hello toki" });
        client
            .post(&format!("http://127.0.0.1:{port}/api/webhooks/1/ok"), &payload)
            .expect("webhook ok");

        let err = client
            .post(&format!("http://127.0.0.1:{port}/api/webhooks/1/fail"), &payload)
            .unwrap_err();
        assert!(err.contains("400") && err.contains("bad payload"), "{err}");

        let seen = captured.lock().unwrap();
        assert_eq!(seen.len(), 2);
        assert_eq!(serde_json::from_str::<serde_json::Value>(&seen[0].1).unwrap(), payload);

        server.unblock();
        let _ = handle.join();
    }
}
