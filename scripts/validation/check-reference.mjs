// The docs build's reference check, alone, for the root `npm run check`: each member in types/nadi.d.ts and its
// reference page must give the same Since line. It uses the root TypeScript dependency, so it runs without the
// site's dependencies.
import { fileURLToPath } from "node:url";
import { checkReference } from "./reference-check.mjs";

const errors = checkReference(fileURLToPath(new URL("../..", import.meta.url)));

if (errors.length > 0) {
    process.stderr.write(`The reference and types/nadi.d.ts differ:\n${errors.join("\n")}\n`);
    process.exitCode = 1;
}
