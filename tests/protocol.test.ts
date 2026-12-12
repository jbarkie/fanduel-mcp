import { timingSafeEqual } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { describe, expect, it } from "vitest";
import { DataCache } from "../src/cache";
import worker, { buildTools, type Env } from "../src/index";
import { handleMcp, MAX_BATCH_MESSAGES, MAX_BODY_BYTES, MAX_STRING_LENGTH, validateArgs, type ToolDef } from "../src/mcp";

// Node's SubtleCrypto has no timingSafeEqual; Workers does. Install the same contract
// (equal lengths only, no early return) so the handler's comparison runs under vitest.
if (typeof crypto.subtle.timingSafeEqual !== "function") {
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    configurable: true,
    value(a: ArrayBufferView, b: ArrayBufferView) {
      const left = new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
      const right = new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
      return timingSafeEqual(left, right);
    },
  });
}

// The server's hand-rolled MCP handler is exercised with the official SDK client
// to check protocol compatibility.
const echo: ToolDef = {
  name: "echo",
  description: "Echo",
  inputSchema: { type: "object", properties: { text: { type: "string" }, n: { type: "integer", minimum: 1 } }, required: ["text"] },
  handler: async (a) => ({ said: a.text }),
};
const boom: ToolDef = { ...echo, name: "boom", handler: async () => { throw new Error("kaboom"); } };

async function connect(tools: ToolDef[]) {
  const client = new Client({ name: "test", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL("https://x.test/mcp"), {
    fetch: (url, init) => handleMcp(new Request(url, init as RequestInit), tools),
  });
  await client.connect(transport);
  return client;
}

describe("MCP protocol", () => {
  it("initializes, lists tools and calls them with the official client", async () => {
    const client = await connect([echo, boom]);
    expect(client.getServerVersion()?.name).toBe("fanduel");
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(["echo", "boom"]);
    const res: any = await client.callTool({ name: "echo", arguments: { text: "hi" } });
    expect(JSON.parse(res.content[0].text)).toEqual({ said: "hi" });
    await client.ping();
    await client.close();
  });

  it("returns tool errors and argument errors as isError results", async () => {
    const client = await connect([echo, boom]);
    const err: any = await client.callTool({ name: "boom", arguments: { text: "x" } });
    expect(err.isError).toBe(true);
    expect(err.content[0].text).toBe("kaboom");
    const bad: any = await client.callTool({ name: "echo", arguments: { n: 0 } });
    expect(bad.isError).toBe(true);
    expect(bad.content[0].text).toMatch(/missing required argument "text"/);
    await client.close();
  });

  it("rejects GET and answers notifications with 202", async () => {
    expect((await handleMcp(new Request("https://x.test/mcp"), [echo])).status).toBe(405);
    const note = new Request("https://x.test/mcp", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) });
    expect((await handleMcp(note, [echo])).status).toBe(202);
  });

  it("validates the schema subset", () => {
    const s = { type: "object" as const, properties: { xs: { type: "array", items: { type: "string" }, maxItems: 2 }, p: { type: "string", enum: ["QB"] } } };
    expect(validateArgs(s, { xs: ["a", "b"], p: "QB" })).toBeNull();
    expect(validateArgs(s, { xs: ["a", 1] })).toMatch(/xs\[1\]/);
    expect(validateArgs(s, { xs: ["a", "b", "c"] })).toMatch(/at most 2/);
    expect(validateArgs(s, { p: "RB" })).toMatch(/one of QB/);
    expect(validateArgs(s, { other: 1 })).toMatch(/unknown argument/);
    const b = { type: "object" as const, properties: { on: { type: "boolean" } } };
    expect(validateArgs(b, { on: true })).toBeNull();
    expect(validateArgs(b, { on: "yes" })).toMatch(/must be a boolean/);
    expect(validateArgs(s, { xs: ["a".repeat(MAX_STRING_LENGTH)] })).toBeNull();
    expect(validateArgs(s, { xs: ["a".repeat(MAX_STRING_LENGTH + 1)] })).toMatch(/xs\[0\].*at most 256 characters/);
    const capped = { type: "object" as const, properties: { q: { type: "string", maxLength: 4 } } };
    expect(validateArgs(capped, { q: "abcd" })).toBeNull();
    expect(validateArgs(capped, { q: "abcde" })).toMatch(/at most 4 characters/);
    const raised = { type: "object" as const, properties: { q: { type: "string", maxLength: 10_000 } } };
    expect(validateArgs(raised, { q: "a".repeat(MAX_STRING_LENGTH + 1) })).toMatch(/at most 256 characters/);
  });

  it("lists the FanDuel tools", async () => {
    const empty = { get: async () => null };
    const client = await connect(buildTools({ cache: new DataCache(empty), now: () => new Date() }));
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual([
      "get_games", "get_player_props", "get_game_props", "rank_players",
      "get_nba_games", "get_nba_player_props", "get_nba_game_props", "rank_nba_players",
    ]);
    const res: any = await client.callTool({ name: "get_games", arguments: {} });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/Refresh cache/);
    const nba: any = await client.callTool({ name: "get_nba_games", arguments: {} });
    expect(nba.isError).toBe(true);
    expect(nba.content[0].text).toMatch(/No FanDuel NBA data/);
    await client.close();
  });

  it("only serves the secret path", async () => {
    const env = { MCP_PATH_TOKEN: "secret" } as Env;
    for (const path of ["/mcp/wrong", "/mcp/secre", "/mcp/secret2", "/mcp/Secret", "/mcp/secret/extra", "/mcp/", "/"]) {
      expect((await worker.fetch(new Request(`https://x.test${path}`, { method: "POST" }), env)).status).toBe(404);
    }
    // Same length as the real token, so a prefix-sensitive compare would be the interesting case.
    expect((await worker.fetch(new Request("https://x.test/mcp/secreX", { method: "POST" }), env)).status).toBe(404);
    expect((await worker.fetch(new Request("https://x.test/mcp/secret"), env)).status).toBe(405);
    expect((await worker.fetch(new Request("https://x.test/mcp/secret?x=1"), env)).status).toBe(405);
    expect((await worker.fetch(new Request("https://x.test/mcp/secret"), { MCP_PATH_TOKEN: "" } as Env)).status).toBe(404);
  });

  it("rejects oversized bodies and overlong batches", async () => {
    const ping = { jsonrpc: "2.0", id: 1, method: "ping" };
    const post = (body: string, headers?: Record<string, string>) =>
      new Request("https://x.test/mcp", { method: "POST", body, headers });

    const exact = JSON.stringify(ping) + " ".repeat(MAX_BODY_BYTES - JSON.stringify(ping).length);
    expect(new TextEncoder().encode(exact).byteLength).toBe(MAX_BODY_BYTES);
    const ok = await handleMcp(post(exact), [echo]);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ jsonrpc: "2.0", id: 1, result: {} });

    const over = exact + " ";
    const tooBig = await handleMcp(post(over), [echo]);
    expect(tooBig.status).toBe(413);
    expect(await tooBig.json()).toEqual({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32000, message: `Payload Too Large: Request body must not exceed ${MAX_BODY_BYTES} bytes` },
    });

    // A declared length over the limit is refused even when the bytes are small.
    const declared = await handleMcp(post(JSON.stringify(ping), { "content-length": String(MAX_BODY_BYTES + 1) }), [echo]);
    expect(declared.status).toBe(413);

    // A declared length under the limit does not hide a larger body.
    const hidden = await handleMcp(post("x".repeat(MAX_BODY_BYTES + 50), { "content-length": "10" }), [echo]);
    expect(hidden.status).toBe(413);

    const bad = await handleMcp(post("{"), [echo]);
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: { code: number } }).error.code).toBe(-32700);

    let calls = 0;
    const counting: ToolDef = { ...echo, handler: async (a) => { calls += 1; return { said: a.text }; } };
    const call = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "echo", arguments: { text: "hi" } } };
    const within = await handleMcp(post(JSON.stringify(Array.from({ length: MAX_BATCH_MESSAGES }, () => call))), [counting]);
    expect(within.status).toBe(200);
    expect(await within.json()).toHaveLength(MAX_BATCH_MESSAGES);
    expect(calls).toBe(MAX_BATCH_MESSAGES);

    calls = 0;
    const beyond = await handleMcp(post(JSON.stringify(Array.from({ length: MAX_BATCH_MESSAGES + 1 }, () => call))), [counting]);
    expect(beyond.status).toBe(400);
    expect(await beyond.json()).toEqual({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32600, message: `Invalid Request: Batch must not exceed ${MAX_BATCH_MESSAGES} messages` },
    });
    expect(calls).toBe(0);

    const longArg = await handleMcp(post(JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "echo", arguments: { text: "x".repeat(MAX_STRING_LENGTH + 1) } },
    })), [echo]);
    expect(longArg.status).toBe(200);
    const longBody = await longArg.json() as { result: { isError: boolean; content: { text: string }[] } };
    expect(longBody.result.isError).toBe(true);
    expect(longBody.result.content[0].text).toMatch(/at most 256 characters/);
  });
});
