import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";

// Neither the Windows shell nor Node 20 expands *.test.js, so the files are listed here.
const dir = ".test-dist/tests";
const files = readdirSync(dir).filter((name) => name.endsWith(".test.js"));
const { status } = spawnSync(process.execPath, ["--test", ...files.map((name) => `${dir}/${name}`)], { stdio: "inherit" });
process.exitCode = status ?? 1;
