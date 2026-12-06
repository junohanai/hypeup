import { readFileSync } from "node:fs";
import ts from "typescript";

// Embed portable JavaScript in the Lens function at build time. The private
// sandbox then runs plain ESM and needs only its existing Playwright install.
export function compileDiscoveryWorkerSources() {
  return ["discovery", "discovery-page", "discovery-sandbox-runner"].map(
    (name) => {
      const source = readFileSync(
        new URL(`../src/lib/instagram/${name}.ts`, import.meta.url),
        "utf8",
      );
      const output = ts.transpileModule(source, {
        compilerOptions: {
          target: ts.ScriptTarget.ES2022,
          module: ts.ModuleKind.ESNext,
        },
      }).outputText;
      return {
        name: `${name}.mjs`,
        content: output.replace(/(from\s+["'][^"']+)\.ts(["'])/g, "$1.mjs$2"),
      };
    },
  );
}
