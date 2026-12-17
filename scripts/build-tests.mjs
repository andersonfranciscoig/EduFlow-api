// Compila apps, libs e testes para dist-test/ sem verificar tipos (segundos em vez de minutos).
// Os tipos verificam-se à parte: pnpm typecheck.
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const OUT = path.join(ROOT, "dist-test");
const { config } = ts.readConfigFile(path.join(ROOT, "tsconfig.json"), ts.sys.readFile);
const { options } = ts.convertCompilerOptionsFromJson({ ...config.compilerOptions, incremental: false, tsBuildInfoFile: undefined, sourceMap: false, inlineSourceMap: true }, ROOT);

const walk = (dir) =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (e.name === "node_modules") return [];
    const p = path.join(dir, e.name);
    return e.isDirectory() ? walk(p) : p.endsWith(".ts") && !p.endsWith(".d.ts") ? [p] : [];
  });

rmSync(OUT, { recursive: true, force: true });
let count = 0;
for (const file of ["apps", "libs", "tests"].flatMap((d) => walk(path.join(ROOT, d)))) {
  const { outputText } = ts.transpileModule(readFileSync(file, "utf8"), { compilerOptions: options, fileName: file });
  const target = path.join(OUT, path.relative(ROOT, file)).replace(/\.ts$/, ".js");
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, outputText);
  count++;
}
console.log(`✓ ${count} ficheiros prontos para os testes`);
