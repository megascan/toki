pub mod codecs;
pub mod discord;
pub mod dns;
pub mod embedder;
pub mod export;
pub mod host;
pub mod image_cache;
pub mod player;
pub mod secrets;
pub mod server;
pub mod stream_proxy;

fn has_sensitive_uri_markers(arg: &str) -> bool {
    arg.contains("://")
        || arg.contains('#')
        || arg.contains('?')
        || arg.to_ascii_lowercase().contains("access_token=")
}

fn sanitize_arg_for_log(arg: &str) -> String {
    if !has_sensitive_uri_markers(arg) {
        return arg.to_string();
    }

    let Ok(mut parsed) = url::Url::parse(arg) else {
        return "<redacted>".to_string();
    };

    parsed.set_query(None);
    parsed.set_fragment(None);
    if (!parsed.username().is_empty() && parsed.set_username("").is_err())
        || (parsed.password().is_some() && parsed.set_password(None).is_err())
    {
        return "<redacted>".to_string();
    }

    let sanitized = parsed.to_string();
    if sanitized.to_ascii_lowercase().contains("access_token=") {
        return "<redacted>".to_string();
    }
    sanitized
}

pub fn sanitize_argv_for_log(argv: &[String]) -> Vec<String> {
    argv.iter().map(|arg| sanitize_arg_for_log(arg)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redacts_oauth_fragment_from_deep_link() {
        let argv = vec![
            "/usr/bin/toki".to_string(),
            "toki://auth/callback#access_token=SECRET&token_type=Bearer".to_string(),
        ];
        assert_eq!(
            sanitize_argv_for_log(&argv),
            vec!["/usr/bin/toki", "toki://auth/callback"]
        );
    }

    #[test]
    fn redacts_query_params_and_userinfo() {
        let argv = vec![
            "toki://auth/callback?code=SECRET_CODE&state=xyz".to_string(),
            "https://alice:s3cr3t@example.com/auth/callback?token=123#frag".to_string(),
            "toki://user:pass@auth/callback#access_token=JWT".to_string(),
        ];
        assert_eq!(
            sanitize_argv_for_log(&argv),
            vec![
                "toki://auth/callback",
                "https://example.com/auth/callback",
                "toki://auth/callback",
            ]
        );
    }

    #[test]
    fn malformed_sensitive_arguments_fail_closed() {
        let argv = vec![
            "toki://[invalid#access_token=SECRET".to_string(),
            "auth/callback#access_token=SECRET".to_string(),
            "access_token=SECRET".to_string(),
            "ACCESS_TOKEN=SECRET".to_string(),
            "relative/path?token=SECRET".to_string(),
            "toki://auth/access_token=SECRET".to_string(),
        ];
        assert_eq!(
            sanitize_argv_for_log(&argv),
            vec![
                "<redacted>",
                "<redacted>",
                "<redacted>",
                "<redacted>",
                "<redacted>",
                "<redacted>",
            ]
        );
    }

    #[test]
    fn preserves_plain_cli_flags_and_paths() {
        let argv = vec![
            "/usr/bin/toki".to_string(),
            "--minimized".to_string(),
            "--profile=default".to_string(),
            r"C:\Users\alice\AppData\Local\Toki\toki.exe".to_string(),
        ];
        assert_eq!(sanitize_argv_for_log(&argv), argv);
    }
}
