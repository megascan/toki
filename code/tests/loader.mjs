import { existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const CODE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SRC_DIR = path.join(CODE_DIR, "src");

function resolveTsPath(basePath) {
  for (const candidate of [basePath, `${basePath}.ts`, `${basePath}.tsx`, path.join(basePath, "index.ts")]) {
    if (existsSync(candidate)) {
      return pathToFileURL(candidate).href;
    }
  }
  return null;
}

export async function resolve(specifier, context, nextResolve) {
  if (specifier.startsWith("@/")) {
    const mapped = resolveTsPath(path.join(SRC_DIR, specifier.slice(2)));
    if (mapped) return { url: mapped, shortCircuit: true };
  }
  if (specifier.startsWith(".") && context.parentURL?.startsWith("file://")) {
    const parentDir = path.dirname(fileURLToPath(context.parentURL));
    const mapped = resolveTsPath(path.resolve(parentDir, specifier));
    if (mapped) return { url: mapped, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
