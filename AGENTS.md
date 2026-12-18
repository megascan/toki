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

## Rust tests (`code/src-tauri/`)

```bash
cd code/src-tauri
cargo test
```
