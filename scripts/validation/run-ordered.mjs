// The Node 26 CLI sorts even explicit file arguments as globs. run({files}) preserves
// the scheduler's order and still runs each file in its own process.
import { run } from "node:test";
import { spec } from "node:test/reporters";

const [, , workers, ...files] = process.argv;
const pending = new Set(files);
const stream = run({ files, concurrency: Number(workers), timeout: 120000 });

// A child can crash without emitting a per-file summary. Require both the aggregate
// verdict and a completed job for every file we handed the runner.
process.exitCode = 1;
stream.on("test:complete", ({ name, details, nesting }) => {
    if (nesting === 0 && pending.delete(name)) {
        const status = details.passed ? "finished" : "failed";

        console.error(`[test-file] ${status} ${Math.round(details.duration_ms)}ms ${name}`);
    }
});
stream.on("test:summary", ({ file, success }) => {
    if (!file && success && !pending.size) {
        process.exitCode = 0;
    }
});
stream.compose(spec).pipe(process.stdout);
