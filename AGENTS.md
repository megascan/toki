# Toki — Developer & Agent Guidelines

This document lists the local verification commands, test conventions, and repository guardrails for contributors and coding agents.

## Frontend Checks (`code/`)

Run all frontend checks from the `code/` directory:

```bash
cd code

# Lint all frontend source and configuration files (Biome, strict)
npm run lint

# Verify formatting without modifying files (Biome)
npm run format:check

# Auto-format frontend files in place (Biome)
npm run format

# Strict TypeScript type checking (app + tests + Vite config)
npm run typecheck

# Frontend unit tests (Node test runner with shared ESM loader)
npm test

# Production build (tsc && vite build) — run when needed or requested
npm run build
```

All check commands (`npm run lint`, `npm run format:check`, `npm run typecheck`, `npm test`) run in strict mode and exit non-zero on any error. Run them before opening a pull request. (When using Bun, `bunx tsc --noEmit` and `bun run test` are equivalent to typechecking `code/tsconfig.json` and running `npm test`.)

### Frontend Test Conventions

- Place new frontend unit tests under `code/src/**/*.test.ts` or `code/tests/**/*.test.ts` using `node:test` and `node:assert/strict`.
- All frontend unit tests share the single custom Node ESM loader (`code/tests/register-loader.mjs` + `code/tests/ts-loader.mjs`), which resolves `@/` path aliases and guards `import.meta.env`. Do not add duplicate custom Node loaders.
- Keep `code/tsconfig.json` strict flags intact and ensure both `code/src/` and `code/tests/` pass `npm run typecheck` (`tsc --noEmit`) before pushing.

## Pre-Commit Hooks (Lefthook)

Pre-commit hooks are configured in `lefthook.yml` at the repository root and run Biome (`npx biome check --no-errors-on-unmatched --files-ignore-unknown=true {staged_files}`) on staged frontend files under `code/`.

Hooks install automatically into `.git/hooks/` when running `npm install` inside `code/` via the `prepare` script:

```bash
cd code
npm install
```

To reinstall the hooks manually at any time from inside `code/`:

```bash
cd code
npm run prepare
```

(The `prepare` script safely skips installation when `.git` is not present, such as in release packaging archives.)

## Rust Tests (`code/src-tauri/`)

```bash
cd code/src-tauri
cargo test
```

## Scope & Guardrails

- **`code/src/`, `code/tests/`, and `code/vite.config.ts`**: Linted, formatted, and strictly type-checked with Biome and TypeScript. Do not weaken `code/tsconfig.json`, `code/tsconfig.node.json`, or `code/biome.json` rules, and do not bypass pre-commit hooks.
- **`code/src-tauri/`**: Rust/Tauri backend code; excluded from Biome and checked with Rust tooling (`cargo check`, `cargo test`).
- **`interface-sample/`**: Visual reference only (not application code). Do not lint, reformat, or expand it.
