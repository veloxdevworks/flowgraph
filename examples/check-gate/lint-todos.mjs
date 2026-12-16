// A stand-in linter: reports every TODO under ./src as a json-lines finding and exits 1 when
// there are any, the way real linters do. Swap it for biome, eslint or vitest in a real graph.
import { readdirSync, readFileSync } from "node:fs";

const findings = [];
for (const file of readdirSync("src").sort()) {
  readFileSync(`src/${file}`, "utf8").split("\n").forEach((text, i) => {
    if (text.includes("TODO")) {
      findings.push({ ruleId: "no-todo", severity: "warning", path: `src/${file}`, line: i + 1, message: text.trim() });
    }
  });
}
for (const finding of findings) console.log(JSON.stringify(finding));
process.exit(findings.length > 0 ? 1 : 0);
