/**
 * request-logger plugin (project-level, server part).
 *
 * Captures every model request the opencode-go provider makes from this
 * project and writes the same three files request-logger's proxy writes:
 *
 *   2026-12-13T..._opencode.request.txt   raw request body
 *   2026-12-13T..._opencode.response.txt  raw response body
 *   2026-12-13T..._opencode.md           readable render
 *
 * It uses the session `http.request` / `http.response` hooks, so it only sees
 * HTTP traffic. The project's opencode.json sets opencode-go's transport to
 * "http" for that reason; WebSocket traffic never reaches these hooks.
 */

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { Plugin } from "@opencode/plugin";
import { renderMarkdown } from "../../request-logger/render";
import { shouldLogRequest, type RendererId } from "../../request-logger/agents";

const PROVIDER_ID = "opencode-go";
const AGENT_LABEL = "OpenCode";

// This file lives at <project>/.opencode/plugins/, so two levels up is the
// project root; request-logger's logs folder sits beside it.
const HERE = path.dirname(fileURLToPath(import.meta.url));
const LOG_DIR = path.join(HERE, "..", "..", "request-logger", "logs");

interface PendingCapture {
  base: string;
  timestamp: string;
  method: string;
  path: string;
  renderer: RendererId;
  headers: Record<string, string>;
  body: Buffer;
  encoding?: string;
}

/** Same file-name shape as proxy.ts's baseName(). */
function baseName(): string {
  const iso = new Date().toISOString();
  const stamp = iso.replace(/:/g, "-").replace(".", "-").replace("Z", "");
  return `${stamp}_opencode`;
}

/**
 * Which renderer reads this wire format, from the request path. Mirrors the
 * shapes request-logger already handles; anything else falls back to raw JSON.
 */
function rendererFor(pathname: string): RendererId {
  if (/\/messages\/?$/.test(pathname)) return "anthropic";
  if (/\/(chat\/completions|responses)\/?$/.test(pathname)) return "openai";
  if (/generateContent/i.test(pathname)) return "gemini";
  return "raw";
}

/**
 * Response bodies may arrive compressed. render.ts decodes the request body
 * itself, but it expects the response as text, so decode it here.
 */
function decodeResponse(raw: Buffer, encoding: string | null): string {
  const kind = (encoding ?? "").trim().toLowerCase();
  if (kind === "" || kind === "identity") return raw.toString("utf8");
  try {
    if (kind === "gzip") return zlib.gunzipSync(raw).toString("utf8");
    if (kind === "deflate") return zlib.inflateSync(raw).toString("utf8");
    if (kind === "br") return zlib.brotliDecompressSync(raw).toString("utf8");
    const zstd = (
      zlib as typeof zlib & { zstdDecompressSync?: (b: Buffer) => Buffer }
    ).zstdDecompressSync;
    if (kind === "zstd" && zstd) return zstd(raw).toString("utf8");
  } catch {
    // Fall through: a body that will not decode is still worth writing raw.
  }
  return raw.toString("utf8");
}

export default Plugin.define({
  id: "request-logger",
  async setup(ctx) {
    // Pending requests, oldest first, keyed by session + flow + path. The
    // response hook is matched back to the request it answers.
    const queues = new Map<string, PendingCapture[]>();
    const usedBaseNames = new Set<string>();

    const queueKey = (sessionID: string, kind: string, pathname: string) =>
      `${sessionID}|${kind}|${pathname}`;

    function nextBase(): string {
      const base = baseName();
      if (!usedBaseNames.has(base)) {
        usedBaseNames.add(base);
        return base;
      }
      let n = 2;
      while (usedBaseNames.has(`${base}-${n}`)) n++;
      const unique = `${base}-${n}`;
      usedBaseNames.add(unique);
      return unique;
    }

    function take(
      sessionID: string,
      kind: string,
      pathname: string
    ): PendingCapture | undefined {
      const exact = queues.get(queueKey(sessionID, kind, pathname));
      if (exact && exact.length > 0) return exact.shift();
      // A response URL can differ from the request's (redirects, query
      // strings), so fall back to the oldest pending request in the same
      // session and flow.
      for (const [key, queue] of queues) {
        if (key.startsWith(`${sessionID}|${kind}|`) && queue.length > 0)
          return queue.shift();
      }
      return undefined;
    }

    const requestRegistration = await ctx.session.hook(
      "http.request",
      async (event) => {
        // The hook is scoped by provider below; this is a belt-and-braces
        // check in case that scoping ever changes.
        if (event.model && event.model.providerID !== PROVIDER_ID) return;

        const request = event.request;
        const url = new URL(request.url);
        const renderer = rendererFor(url.pathname);
        if (!shouldLogRequest(request.method, url.pathname, renderer)) return;

        const headers: Record<string, string> = {};
        request.headers.forEach((value, key) => {
          headers[key] = value;
        });

        const entry: PendingCapture = {
          base: nextBase(),
          timestamp: new Date().toISOString(),
          method: request.method,
          path: url.pathname + url.search,
          renderer,
          headers,
          // Clone first: reading the hook's own body would consume it.
          body: Buffer.from(await request.clone().arrayBuffer()),
          encoding: request.headers.get("content-encoding") ?? undefined,
        };

        const key = queueKey(event.sessionID, event.kind, url.pathname);
        const queue = queues.get(key) ?? [];
        queue.push(entry);
        queues.set(key, queue);
      },
      { providerID: PROVIDER_ID }
    );

    const responseRegistration = await ctx.session.hook(
      "http.response",
      (event) => {
        if (event.model && event.model.providerID !== PROVIDER_ID) return;

        const response = event.response;
        let pathname = "";
        try {
          pathname = new URL(response.url).pathname;
        } catch {
          // No usable URL: take() falls back to session + flow.
        }

        const entry = take(event.sessionID, event.kind ?? "unknown", pathname);
        if (!entry) return;

        // Deliberately not awaited: the agent's stream must not wait for the
        // capture to be written.
        void response
          .clone()
          .arrayBuffer()
          .then((raw) => {
            const responseRaw = decodeResponse(
              Buffer.from(raw),
              response.headers.get("content-encoding")
            );
            fs.mkdirSync(LOG_DIR, { recursive: true });
            fs.writeFileSync(
              path.join(LOG_DIR, `${entry.base}.request.txt`),
              entry.body
            );
            fs.writeFileSync(
              path.join(LOG_DIR, `${entry.base}.response.txt`),
              responseRaw
            );
            fs.writeFileSync(
              path.join(LOG_DIR, `${entry.base}.md`),
              renderMarkdown({
                agent: AGENT_LABEL,
                renderer: entry.renderer,
                timestamp: entry.timestamp,
                method: entry.method,
                path: entry.path,
                statusCode: response.status,
                headers: entry.headers,
                requestBody: entry.body,
                requestEncoding: entry.encoding,
                responseRaw,
              })
            );
            console.log(
              `[request-logger] ${AGENT_LABEL}  ${entry.method} ${entry.path} -> ${response.status}  logs/${entry.base}.md`
            );
          })
          .catch((err: unknown) => {
            console.error(
              `[request-logger] failed to write capture: ${(err as Error).message}`
            );
          });
      },
      { providerID: PROVIDER_ID }
    );

    return () => {
      void requestRegistration.dispose();
      void responseRegistration.dispose();
    };
  },
});
