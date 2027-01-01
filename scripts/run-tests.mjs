import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";

// Neither the Windows shell nor Node 20 expands *.test.js, so the files are listed here.
const dir = ".test-dist/tests";
const files = readdirSync(dir).filter((name) => name.endsWith(".test.js"));
// The tests bring their own proxy, so one on this computer must not get in their way.
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/_proxy$/i.test(name)));
const { status } = spawnSync(process.execPath, ["--test", ...files.map((name) => `${dir}/${name}`)], { stdio: "inherit", env });
process.exitCode = status ?? 1;
