# Agent Guidelines (`toki`)

## Frontend testing and typechecking (`code/`)

Run the frontend checks from `code/`:

```bash
bunx tsc --noEmit
bun run test
```

Run a production build only when requested.

### Frontend test conventions

- Place new frontend unit tests under `code/src/**/*.test.ts` or `code/tests/**/*.test.ts` using `node:test` and `node:assert/strict`.
- All frontend unit tests share the single custom Node ESM loader (`code/tests/register-loader.mjs` + `code/tests/ts-loader.mjs`), which resolves `@/` path aliases and guards `import.meta.env`. Do not add duplicate custom Node loaders.
- Keep `code/tsconfig.json` strict flags intact and ensure both `code/src/` and `code/tests/` pass `bunx tsc --noEmit` before pushing.

## Rust Backend (`code/src-tauri/`)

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
