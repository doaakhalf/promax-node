import { checkIsolation } from "./isolation.mjs";

const results = await checkIsolation();
for (const { layer, name, ok } of results) {
  console.log(`${ok ? "BLOCKED ✔" : "NOT BLOCKED ✘"}  [${layer}] ${name}`);
}
process.exit(results.every((result) => result.ok) ? 0 : 1);
