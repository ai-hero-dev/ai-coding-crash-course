/**
 * The two test-only overrides, driven through the real proxy.ts process with
 * no agent at all: fetch() plays the agent. Fast enough for the unit suite,
 * and the proof that the e2e driver's seams work before any recipe runs.
 */

import fs from "node:fs";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import { connect, type AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DUMMY_KEY, freePort, startProxy, type StartedProxy } from "./driver";
import {
  CANNED_REPLY,
  startFakeUpstream,
  type FakeUpstream,
} from "./fake-upstream";

let proxy: StartedProxy | undefined;
let upstream: FakeUpstream | undefined;
const nonLoopbackIPv4 = Object.values(os.networkInterfaces())
  .flatMap((addresses) => addresses ?? [])
  .find(({ family, internal }) => family === "IPv4" && !internal)?.address;
afterEach(async () => {
  proxy?.stop();
  await upstream?.close();
  proxy = upstream = undefined;
});

async function waitForCapture(logs: string): Promise<string> {
  for (let i = 0; i < 50; i++) {
    const md = fs.existsSync(logs)
      ? fs.readdirSync(logs).filter((f) => f.endsWith(".md"))
      : [];
    if (md.length > 0) return fs.readFileSync(path.join(logs, md[0]), "utf8");
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`no capture in ${logs}`);
}

describe("the test-only overrides, through the real proxy", () => {
  it.skipIf(!nonLoopbackIPv4)(
    "does not listen on non-loopback IPv4 for OpenCode subscriptions",
    async () => {
      const stateDir = fs.mkdtempSync(
        path.join(os.tmpdir(), "request-logger-loopback-")
      );
      try {
        upstream = await startFakeUpstream();
        const port = await freePort();
        proxy = await startProxy({
          stateDir,
          upstream: upstream.origin,
          port,
          choice: { agent: "opencode", provider: "chatgpt" },
        });
        const local = connect({ host: "127.0.0.1", port });
        try {
          await once(local, "connect");
        } finally {
          local.destroy();
        }
        const external = connect({ host: nonLoopbackIPv4, port });
        try {
          await expect(
            once(external, "connect", { signal: AbortSignal.timeout(1000) })
          ).rejects.toMatchObject({ code: "ECONNREFUSED" });
        } finally {
          external.destroy();
        }
      } finally {
        fs.rmSync(stateDir, { recursive: true, force: true });
      }
    }
  );

  it("streams OpenCode's reply and keeps the failed title and retry even at the same timestamp", async () => {
    const stateDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "request-logger-chatgpt-")
    );
    const delta = `data: ${JSON.stringify({ type: "response.output_text.delta", delta: CANNED_REPLY })}\n\n`;
    const rejected = JSON.stringify({ error: { code: "model_not_found" } });
    const seen: {
      path: string | undefined;
      authorization: string | undefined;
      account: string | string[] | undefined;
    }[] = [];
    let mainReply: ServerResponse | undefined;
    const server = createServer(async (req, res) => {
      req.setEncoding("utf8");
      let raw = "";
      for await (const chunk of req) raw += chunk;
      seen.push({
        path: req.url,
        authorization: req.headers.authorization,
        account: req.headers["chatgpt-account-id"],
      });
      const { instructions, model } = JSON.parse(raw);
      if (model === "unavailable") {
        res
          .writeHead(400, { "content-type": "application/json" })
          .end(rejected);
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(delta);
      if (instructions === "Answer the user") mainReply = res;
      else res.end();
    });
    try {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const clock = path.join(stateDir, "clock.cjs");
      // Freeze new Date() in the child, without changing the retry timer.
      fs.writeFileSync(
        clock,
        `global.Date = class extends Date {
        constructor(...args) { super(...(args.length ? args : ['2026-01-01T00:00:00.000Z'])); }
      };`
      );
      const port = await freePort();
      proxy = await startProxy({
        stateDir,
        upstream: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        port,
        choice: { agent: "opencode", provider: "chatgpt" },
        nodeOptions: `--require "${clock}"`,
      });
      const endpoint = "/backend-api/codex/responses";
      const logs = path.join(stateDir, "logs");
      const send = (instructions: string, model = "available") => {
        const body = JSON.stringify({
          model,
          stream: true,
          instructions,
          input: [{ role: "user", content: "seam-prompt" }],
        });
        const response = fetch(`http://127.0.0.1:${port}${endpoint}`, {
          method: "POST",
          body,
          signal: AbortSignal.timeout(3000),
          headers: {
            authorization: `Bearer ${DUMMY_KEY}`,
            "chatgpt-account-id": "sample-account",
            cookie: "sample-cookie",
          },
        });
        return { body, response };
      };
      const main = send("Answer the user");
      const reply = await main.response;
      const reader = reply.body!.getReader();
      // The fake upstream cannot finish until we release it below.
      const decoder = new TextDecoder();
      let streamed = "";
      while (!streamed.includes("\n\n")) {
        const chunk = await reader.read();
        expect(chunk.done).toBe(false);
        streamed += decoder.decode(chunk.value, { stream: true });
      }
      expect(streamed).toBe(delta);
      const failed = send("Generate a title", "unavailable");
      const failure = await failed.response;
      expect(failure.status).toBe(400);
      expect(await failure.text()).toBe(rejected);
      const title = send("Generate a title");
      const retry = await title.response;
      expect(retry.status).toBe(200);
      expect(await retry.text()).toBe(delta);
      mainReply!.end();
      expect((await reader.read()).done).toBe(true);

      const expected = new Map([
        [main.body, [200, delta]],
        [failed.body, [400, rejected]],
        [title.body, [200, delta]],
      ] as const);
      const names = await vi.waitFor(() => {
        const files = fs.readdirSync(logs);
        expect(files).toHaveLength(9);
        return files.filter((name) => name.endsWith(".md"));
      });
      expect(names).toHaveLength(3);
      for (const name of names) {
        const base = path.join(logs, name.slice(0, -3));
        const body = fs.readFileSync(`${base}.request.txt`, "utf8");
        const fixture = expected.get(body);
        if (!fixture)
          throw new Error(`Unexpected or duplicate capture: ${name}`);
        expected.delete(body);
        const [status, rawResponse] = fixture;
        const capture = fs.readFileSync(`${base}.md`, "utf8");
        expect(capture).toContain(`**upstream status**: ${status}`);
        expect(capture).toContain(
          status === 200
            ? `<assistant-text>\n\n${CANNED_REPLY}`
            : "model_not_found"
        );
        expect(capture).toContain("chatgpt-account-id: [REDACTED]");
        expect(capture).toContain("cookie: [REDACTED]");
        expect(capture).not.toMatch(
          new RegExp(`${DUMMY_KEY}|sample-account|sample-cookie`)
        );
        expect(fs.readFileSync(`${base}.response.txt`, "utf8")).toBe(
          rawResponse
        );
      }
      expect(expected.size).toBe(0);
      expect(seen).toEqual(
        Array.from({ length: 3 }, () => ({
          path: endpoint,
          authorization: `Bearer ${DUMMY_KEY}`,
          account: "sample-account",
        }))
      );
    } finally {
      server.close();
      server.closeAllConnections();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it.each([
    {
      name: "a catalogue target's fixed host (Anthropic, streamed)",
      choice: { agent: "claude-code", provider: "anthropic" },
      path: "/v1/messages",
      headers: { "x-api-key": DUMMY_KEY } as Record<string, string>,
      body: {
        model: "m",
        stream: true,
        messages: [{ role: "user", content: "seam-prompt" }],
      },
    },
    {
      name: "a catalogue target's fixed host (OpenAI chat, streamed)",
      choice: { agent: "opencode", provider: "openai" },
      path: "/v1/chat/completions",
      headers: { authorization: `Bearer ${DUMMY_KEY}` } as Record<
        string,
        string
      >,
      body: {
        model: "m",
        stream: true,
        messages: [{ role: "user", content: "seam-prompt" }],
      },
    },
    {
      name: "a custom target, keeping its path prefix",
      choice: {
        agent: "opencode",
        provider: "custom",
        customBaseUrl: "https://example.invalid/zen/go",
        customRenderer: "openai" as const,
        customModel: "m",
      },
      path: "/v1/chat/completions",
      upstreamPath: "/zen/go/v1/chat/completions",
      headers: { authorization: `Bearer ${DUMMY_KEY}` } as Record<
        string,
        string
      >,
      body: {
        model: "m",
        stream: true,
        messages: [{ role: "user", content: "seam-prompt" }],
      },
    },
  ])(
    "redirects $name and logs into the test dir",
    async (c) => {
      const stateDir = fs.mkdtempSync(
        path.join(os.tmpdir(), "request-logger-seams-")
      );
      upstream = await startFakeUpstream();
      const port = await freePort();
      proxy = await startProxy({
        stateDir,
        upstream: upstream.origin,
        port,
        choice: c.choice,
      });
      expect(proxy.banner).toContain("REQUEST_LOGGER_TEST_UPSTREAM is set");

      const res = await fetch(`http://127.0.0.1:${port}${c.path}`, {
        method: "POST",
        headers: { "content-type": "application/json", ...c.headers },
        body: JSON.stringify(c.body),
      });
      expect(res.status).toBe(200);
      expect(await res.text()).toContain(CANNED_REPLY);

      expect(upstream.seen.map((r) => r.url)).toEqual([
        c.upstreamPath ?? c.path,
      ]);
      const capture = await waitForCapture(path.join(stateDir, "logs"));
      expect(capture).toContain("seam-prompt");
      expect(capture).toContain(`<assistant-text>\n\n${CANNED_REPLY}`);
      expect(capture).toContain("[REDACTED]");
      expect(capture).not.toContain(DUMMY_KEY);
      fs.rmSync(stateDir, { recursive: true, force: true });
    },
    30_000
  );
});
