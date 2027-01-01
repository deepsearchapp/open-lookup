import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import { promisify } from "node:util";
import { PACKAGE_VERSION } from "../src/types.js";

const execFileAsync = promisify(execFile);
const CLI_PATH = resolve(process.cwd(), "dist/cli.js");

describe("CLI subprocess integration", () => {
  it("runs local phone lookup with --compact and schema inspection", async () => {
    const phoneOut = await execFileAsync(process.execPath, [CLI_PATH, "phone", "+1 415 555 0100", "--compact"]);
    const parsed = JSON.parse(phoneOut.stdout.trim());
    assert.equal(parsed.kind, "phone");
    assert.equal(parsed.data.e164, "+14155550100");
    assert.equal(parsed.data.isFictitiousNanpa, true);

    const schemaOut = await execFileAsync(process.execPath, [CLI_PATH, "schema", "company", "--compact"]);
    const schema = JSON.parse(schemaOut.stdout.trim());
    assert.equal(schema.command.command, "open-lookup company <name>");
  });
});

describe("CLI errors and evidence limits", () => {
  async function fails(...args: string[]): Promise<string> {
    try {
      await execFileAsync(process.execPath, [CLI_PATH, ...args]);
    } catch (err) {
      const { code, stderr } = err as { code: number; stderr: string };
      assert.equal(code, 2);
      return stderr;
    }
    throw new Error("Expected a usage error");
  }

  it("names an unknown command with or without input", async () => {
    assert.match(await fails("compnay"), /unknown command "compnay"/);
    assert.match(await fails("compnay", "Apple"), /unknown command "compnay"/);
    assert.match(await fails("company"), /missing input for "company"/);
  });

  it("names a flag that is missing its value", async () => {
    assert.match(await fails("company", "Apple", "--limit"), /Missing value for --limit/);
  });

  it("prints the free result and exits with 1 if DeepSearch can't answer", async () => {
    const args = [CLI_PATH, "phone", "+1 415 555 0100", "--deep", "--compact"];
    const env = { ...process.env, DEEPSEARCH_API_KEY: "" };
    const { code, stdout, stderr } = await execFileAsync(process.execPath, args, { env }).then(
      ({ stdout, stderr }) => ({ code: 0, stdout, stderr }),
      (err: { code: number; stdout: string; stderr: string }) => err,
    );
    assert.equal(code, 1);
    assert.match(stderr, /^Error: DeepSearch escalation requires DEEPSEARCH_API_KEY/);
    assert.equal(JSON.parse(stdout).data.e164, "+14155550100");
  });

  it("cites only the receipts kept by --max-evidence", async () => {
    const args = [CLI_PATH, "phone", "+1 415 555 0100", "--compact"];
    const full = JSON.parse((await execFileAsync(process.execPath, args)).stdout);
    assert.deepEqual(full.candidates[0].evidenceIds, ["ev_1"]);
    const capped = JSON.parse((await execFileAsync(process.execPath, [...args, "--max-evidence", "0"])).stdout);
    assert.deepEqual(capped.evidence, []);
    assert.deepEqual(capped.candidates[0].evidenceIds, []);
    assert.match(capped.warnings.at(-1), /omitted 1 receipt/);
  });
});

describe("Documentation", () => {
  it("installs this version's release wherever it tells people or agents to run the tool", () => {
    const read = (file: string) => readFileSync(file, "utf8");
    const skills = readdirSync("skills").map((name) => `skills/${name}/SKILL.md`);
    const callers = skills.filter((file) => /open-lookup (?:auto|company|handle|photo) /.test(read(file)));
    assert.equal(callers.length, 4);
    for (const file of ["README.md", "llms.txt", ...callers]) {
      const links = read(file).match(/releases\/download\/\S+\.tgz/g) ?? [];
      assert.ok(links.length > 0, file);
      for (const link of links) {
        assert.equal(link, `releases/download/v${PACKAGE_VERSION}/open-lookup-${PACKAGE_VERSION}.tgz`);
      }
    }
  });
});

describe("MCP stdio server integration", () => {
  it("initializes, lists all 10 tools, and executes lookup_phone over JSON-RPC stdio", async () => {
    const child = spawn(process.execPath, [CLI_PATH, "mcp"], {
      stdio: ["pipe", "pipe", "pipe"],
    });

    const responses = new Map<number, Record<string, unknown>>();
    let buffer = "";
    const waiters = new Map<number, (msg: Record<string, unknown>) => void>();

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      buffer += chunk;
      let idx: number;
      while ((idx = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line) as Record<string, unknown>;
        if (typeof msg.id === "number") {
          responses.set(msg.id, msg);
          const w = waiters.get(msg.id);
          if (w) {
            waiters.delete(msg.id);
            w(msg);
          }
        }
      }
    });

    function send(payload: Record<string, unknown>) {
      child.stdin.write(`${JSON.stringify(payload)}\n`);
    }

    function waitFor(id: number): Promise<Record<string, unknown>> {
      const existing = responses.get(id);
      if (existing) return Promise.resolve(existing);
      return new Promise((resolvePromise, rejectPromise) => {
        const timer = setTimeout(() => rejectPromise(new Error(`Timeout waiting for MCP response id=${id}`)), 5000);
        waiters.set(id, (msg) => {
          clearTimeout(timer);
          resolvePromise(msg);
        });
      });
    }

    try {
      send({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "open-lookup-test", version: "0.1.0" },
        },
      });
      const initResp = await waitFor(1);
      assert.equal((initResp.result as { serverInfo?: { name?: string } })?.serverInfo?.name, "open-lookup");

      send({ jsonrpc: "2.0", method: "notifications/initialized" });

      send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
      const listResp = await waitFor(2);
      const tools = (listResp.result as { tools?: Array<{ name: string; annotations?: { readOnlyHint?: boolean } }> })?.tools ?? [];
      assert.equal(tools.length, 10);
      const phoneTool = tools.find((t) => t.name === "lookup_phone");
      assert.ok(phoneTool);
      assert.equal(phoneTool.annotations?.readOnlyHint, true);

      send({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "lookup_phone",
          arguments: { phone: "+1 415 555 0100" },
        },
      });
      const callResp = await waitFor(3);
      const text = (callResp.result as { content?: Array<{ text?: string }> })?.content?.[0]?.text ?? "";
      const payload = JSON.parse(text);
      assert.equal(payload.kind, "phone");
      assert.equal(payload.data.e164, "+14155550100");
    } finally {
      child.kill();
    }
  });
});
