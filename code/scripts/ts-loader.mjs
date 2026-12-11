import { existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, resolve as resolvePath } from "node:path";

const SRC_ROOT = fileURLToPath(new URL("../src/", import.meta.url));
const EXTS = [".ts", ".tsx", ".js", ".mjs"];

function resolveWithExtensions(basePath) {
  if (existsSync(basePath) && !basePath.endsWith("/")) {
    return pathToFileURL(basePath).href;
  }
  for (const ext of EXTS) {
    if (existsSync(basePath + ext)) {
      return pathToFileURL(basePath + ext).href;
    }
  }
  for (const ext of EXTS) {
    const idx = resolvePath(basePath, "index" + ext);
    if (existsSync(idx)) {
      return pathToFileURL(idx).href;
    }
  }
  return null;
}

export async function resolve(specifier, context, nextResolve) {
  if (specifier.startsWith("@/")) {
    const target = resolveWithExtensions(resolvePath(SRC_ROOT, specifier.slice(2)));
    if (target) return { url: target, shortCircuit: true };
  }
  if ((specifier.startsWith("./") || specifier.startsWith("../")) && context.parentURL?.startsWith("file://")) {
    const parentDir = dirname(fileURLToPath(context.parentURL));
    const target = resolveWithExtensions(resolvePath(parentDir, specifier));
    if (target) return { url: target, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}

export async function load(url, context, nextLoad) {
  if (url.endsWith(".ts") || url.endsWith(".tsx")) {
    const format = "module-typescript";
    const result = await nextLoad(url, { ...context, format });
    if (typeof result.source === "string" || result.source instanceof Uint8Array) {
      const text = typeof result.source === "string" ? result.source : Buffer.from(result.source).toString("utf8");
      if (text.includes("import.meta.env")) {
        return {
          ...result,
          format,
          source: text.replaceAll("import.meta.env", "(import.meta.env ?? {})"),
        };
      }
    }
    return { ...result, format };
  }
  return nextLoad(url, context);
}
