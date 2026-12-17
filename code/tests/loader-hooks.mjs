import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

const SRC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src");

function resolveWithExtension(basePath) {
  for (const candidate of [
    basePath,
    `${basePath}.ts`,
    `${basePath}.tsx`,
    `${basePath}.js`,
    `${basePath}.mjs`,
    path.join(basePath, "index.ts"),
    path.join(basePath, "index.tsx"),
  ]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      return pathToFileURL(candidate).href;
    }
  }
  return null;
}

export async function resolve(specifier, context, nextResolve) {
  if (specifier.startsWith("@/")) {
    const resolved = resolveWithExtension(path.join(SRC_DIR, specifier.slice(2)));
    if (resolved) return { url: resolved, shortCircuit: true };
  }

  if ((specifier.startsWith("./") || specifier.startsWith("../")) && context.parentURL?.startsWith("file://")) {
    const parentDir = path.dirname(fileURLToPath(context.parentURL));
    const resolved = resolveWithExtension(path.resolve(parentDir, specifier));
    if (resolved) return { url: resolved, shortCircuit: true };
  }

  return nextResolve(specifier, context);
}

export async function load(url, context, nextLoad) {
  if (url.startsWith("file://") && url.endsWith(".tsx")) {
    const raw = readFileSync(fileURLToPath(url), "utf8").replaceAll("import.meta.env", "(import.meta.env ?? {})");
    const transpiled = ts.transpileModule(raw, {
      fileName: fileURLToPath(url),
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.ReactJSX,
      },
    });
    return {
      format: "module",
      source: transpiled.outputText,
      shortCircuit: true,
    };
  }
  if (url.startsWith("file://") && url.endsWith(".ts")) {
    const raw = readFileSync(fileURLToPath(url), "utf8");
    const patched = raw.replaceAll("import.meta.env", "(import.meta.env ?? {})");
    if (patched !== raw) {
      return {
        format: "module-typescript",
        source: patched,
        shortCircuit: true,
      };
    }
  }
  return nextLoad(url, context);
}
