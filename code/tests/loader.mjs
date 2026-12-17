import { register } from "node:module";

register(
  "data:text/javascript," +
    encodeURIComponent(`
import { access } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const srcRoot = ${JSON.stringify(new URL("../src/", import.meta.url).href)};

async function tryExtensions(baseUrl) {
  const filePath = fileURLToPath(baseUrl);
  for (const ext of ["", ".ts", ".tsx", ".js", ".mjs", "/index.ts", "/index.tsx"]) {
    try {
      await access(filePath + ext);
      return pathToFileURL(filePath + ext).href;
    } catch {}
  }
  return null;
}

export async function resolve(specifier, context, nextResolve) {
  if (specifier.startsWith("@/")) {
    const candidate = new URL(specifier.slice(2), srcRoot).href;
    const found = await tryExtensions(candidate);
    if (found) return { url: found, shortCircuit: true };
  }
  if ((specifier.startsWith("./") || specifier.startsWith("../")) && context.parentURL?.startsWith("file:")) {
    const candidate = new URL(specifier, context.parentURL).href;
    const found = await tryExtensions(candidate);
    if (found) return { url: found, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}

export async function load(url, context, nextLoad) {
  const result = await nextLoad(url, context);
  if (url.startsWith(srcRoot) && typeof result.source === "string" && result.source.includes("import.meta.env")) {
    return {
      ...result,
      source: result.source.replaceAll("import.meta.env", "(import.meta.env ?? {})"),
    };
  }
  return result;
}
`),
);
