# Repository Guidelines

## Rust Backend (`code/src-tauri`)

Before committing or pushing Rust changes in `code/src-tauri`, run the following checks locally from `code/src-tauri`:

```bash
cargo fmt --check
cargo clippy --all-targets -- -D warnings
cargo test --lib
```

You can also format and lint the Rust crate from `code/` using the npm scripts:

```bash
npm run fmt:rust
npm run fmt:rust:check
npm run lint:rust
```

Do not suppress Clippy warnings with `#[allow(...)]` attributes; fix the underlying lint instead.
