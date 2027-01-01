import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { pathToFileURL } from "node:url";

describe("The installed package", () => {
  let root: string;

  // No other package can be found from here.
  before(() => {
    root = mkdtempSync(join(tmpdir(), "open-lookup-package-"));
    cpSync("dist", join(root, "dist"), { recursive: true });
    cpSync("package.json", join(root, "package.json"));
  });
  after(() => rmSync(root, { recursive: true, force: true }));

  function run(args: string[], input = ""): string {
    const { status, stdout, stderr } = spawnSync(process.execPath, [join(root, "dist/cli.js"), ...args], {
      input,
      encoding: "utf8",
      timeout: 20_000,
    });
    assert.deepEqual({ status, stderr }, { status: 0, stderr: "" });
    return stdout;
  }

  it("needs no other package for a phone number, a photo or the MCP server", () => {
    const { dependencies, optionalDependencies, peerDependencies } = JSON.parse(readFileSync("package.json", "utf8"));
    assert.deepEqual({ dependencies, optionalDependencies, peerDependencies }, {
      dependencies: undefined,
      optionalDependencies: undefined,
      peerDependencies: undefined,
    });

    assert.equal(JSON.parse(run(["phone", "+1 415 555 0100", "--json"])).data.e164, "+14155550100");

    const camera = Buffer.from("45786966000049492a000800000001000f0102000400000041636d0000000000", "hex");
    const photo = join(root, "photo.jpg");
    writeFileSync(photo, Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0, camera.length + 2]), camera, Buffer.from([0xff, 0xd9])]));
    assert.equal(JSON.parse(run(["photo", photo, "--json"])).data.exif.make, "Acm");

    const clientInfo = { name: "package-test", version: "1.0.0" };
    const messages = [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo } },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
    ];
    const replies = run(["mcp"], messages.map((message) => `${JSON.stringify(message)}\n`).join(""));
    assert.equal(JSON.parse(replies.trim().split("\n").at(-1)!).result.tools.length, 10);
  });

  it("exports the same library as the source", async () => {
    const load = (file: string) => import(pathToFileURL(join(root, file)).href);
    assert.deepEqual(Object.keys(await load("dist/index.js")).sort(), Object.keys(await import("../src/index.js")).sort());
    assert.deepEqual(Object.keys(await load("dist/mcp/server.js")).sort(), Object.keys(await import("../src/mcp/server.js")).sort());
  });

  it("comes with the license of every package in it", () => {
    const code = readdirSync("dist").filter((name) => name.endsWith(".js")).map((name) => readFileSync(join("dist", name), "utf8"));
    const names = new Set(Array.from(code.join("").matchAll(/^\/\/ .*node_modules\/((?:@[^/]+\/)?[^/]+)\//gm), (match) => match[1]!));
    assert.ok(names.has("zod") && names.has("@modelcontextprotocol/sdk"));
    const licenses = readFileSync("dist/THIRD_PARTY_LICENSES.txt", "utf8");
    for (const name of names) assert.match(licenses, new RegExp(`^${name} \\d+\\.\\d+\\.\\d+ \\(`, "m"));
  });
});
