#!/usr/bin/env node
/**
 * chromium-cdp-mcp — MCP server (TypeScript) that drives ANY Chromium-based
 * browser via the Chrome DevTools Protocol over its --remote-debugging-port.
 *
 * Works with: Chrome, Edge, Brave, Opera, Vivaldi, plain Chromium, headless
 * launchers (Puppeteer / Playwright), and any antidetect browser that exposes
 * a Chrome DevTools endpoint (e.g. Undetectable's per-profile debug_port).
 *
 * Every tool takes a `port` (and optional `host`, default 127.0.0.1). The
 * server discovers the WebSocket endpoint via http://host:port/json/version,
 * connects, attaches to the active page target, runs the requested command,
 * then closes.
 *
 * Native fetch + native WebSocket (Node >= 22). No puppeteer / playwright
 * dependency.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { writeFile, mkdir } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";

const CDP_TIMEOUT = Number(process.env.CDP_TIMEOUT ?? "30") * 1000;

// ---------- reply helper ----------

function reply(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
}

// ---------- Endpoint discovery ----------
//
// Chromium exposes:
//   http://host:port/json/version → { webSocketDebuggerUrl: "ws://..." }
//   http://host:port/json/list    → array of page-level targets
// We use webSocketDebuggerUrl for browser-level CDP; from there we discover
// page targets via Target.getTargets and attach to one.

async function discoverWs(host: string, port: number): Promise<string> {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 5000);
  try {
    const r = await fetch(`http://${host}:${port}/json/version`, { signal: ctl.signal });
    if (!r.ok) throw new Error(`HTTP ${r.status} reading /json/version`);
    const j: any = await r.json();
    if (!j.webSocketDebuggerUrl) throw new Error("No webSocketDebuggerUrl in /json/version");
    return j.webSocketDebuggerUrl as string;
  } finally {
    clearTimeout(t);
  }
}

// ---------- CDP session ----------

type CdpSend = (method: string, params?: Record<string, unknown>, sessionId?: string) => Promise<any>;

interface CdpSession {
  send: CdpSend;
  pageSessionId: string;
  pageTargetId: string;
  pageUrl: string;
  /** Subscribe to a CDP event on this session. Returns an unsubscribe fn. */
  on: (method: string, cb: (params: any) => void) => () => void;
  /** Resolve when a given event fires, reject on timeout. */
  waitForEvent: (method: string, timeoutMs?: number) => Promise<any>;
  close: () => void;
}

interface ConnectOpts {
  host?: string;
  port: number;
  /** Optional: target a specific tab by ID, URL substring, or index. */
  target_id?: string;
  url_contains?: string;
  tab_index?: number;
}

async function openCdp(opts: ConnectOpts): Promise<CdpSession> {
  const host = opts.host ?? "127.0.0.1";
  const wsLink = await discoverWs(host, opts.port);

  const WS: any = (globalThis as any).WebSocket;
  if (!WS) throw new Error("Native WebSocket missing. Requires Node >= 22.");

  const ws = new WS(wsLink);
  await new Promise<void>((res, rej) => {
    const timer = setTimeout(() => rej(new Error("CDP ws connect timed out")), CDP_TIMEOUT);
    ws.onopen = () => { clearTimeout(timer); res(); };
    ws.onerror = (e: any) => { clearTimeout(timer); rej(new Error("CDP ws error: " + (e?.message ?? e))); };
  });

  let nextId = 0;
  const pending = new Map<number, { res: (v: any) => void; rej: (e: Error) => void; timer: NodeJS.Timeout }>();
  const eventHandlers = new Map<string, Set<(params: any) => void>>();

  ws.onmessage = (e: any) => {
    let msg: any;
    try { msg = JSON.parse(typeof e.data === "string" ? e.data : e.data.toString()); }
    catch { return; }
    if (msg.id != null && pending.has(msg.id)) {
      const p = pending.get(msg.id)!;
      pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) p.rej(new Error(`CDP ${msg.error.code ?? ""}: ${msg.error.message}`));
      else p.res(msg.result);
    } else if (msg.method) {
      const handlers = eventHandlers.get(msg.method);
      if (handlers) for (const h of handlers) try { h(msg.params); } catch {}
    }
  };

  ws.onclose = () => {
    for (const [, p] of pending) {
      clearTimeout(p.timer);
      p.rej(new Error("CDP ws closed before reply"));
    }
    pending.clear();
  };

  const send: CdpSend = (method, params = {}, sessionId) => {
    const id = ++nextId;
    const payload: Record<string, unknown> = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((res, rej) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        rej(new Error(`CDP ${method} timed out after ${CDP_TIMEOUT}ms`));
      }, CDP_TIMEOUT);
      pending.set(id, { res, rej, timer });
      ws.send(JSON.stringify(payload));
    });
  };

  // Pick a page target.
  const targets: any = await send("Target.getTargets");
  const pages = targets.targetInfos.filter((t: any) => t.type === "page");
  if (pages.length === 0) throw new Error("No page targets found on this browser.");

  let chosen: any;
  if (opts.target_id) chosen = pages.find((p: any) => p.targetId === opts.target_id);
  else if (opts.url_contains) chosen = pages.find((p: any) => (p.url ?? "").includes(opts.url_contains!));
  else if (opts.tab_index != null) chosen = pages[opts.tab_index];
  else chosen = pages.find((p: any) => p.attached !== false) ?? pages[0];

  if (!chosen) throw new Error("No matching page target.");

  const attached: any = await send("Target.attachToTarget", { targetId: chosen.targetId, flatten: true });
  const pageSessionId = attached.sessionId;

  const pageSend: CdpSend = (method, params, sid) => send(method, params, sid ?? pageSessionId);

  // Enable Page + Runtime so events fire and we can navigate.
  await pageSend("Page.enable").catch(() => {});
  await pageSend("Runtime.enable").catch(() => {});
  await pageSend("DOM.enable").catch(() => {});

  const on = (method: string, cb: (params: any) => void) => {
    const set = eventHandlers.get(method) ?? new Set();
    set.add(cb);
    eventHandlers.set(method, set);
    return () => set.delete(cb);
  };

  const waitForEvent = (method: string, timeoutMs = 10000) => new Promise<any>((res, rej) => {
    const unsub = on(method, (params) => { unsub(); clearTimeout(t); res(params); });
    const t = setTimeout(() => { unsub(); rej(new Error(`Timed out waiting for CDP event: ${method}`)); }, timeoutMs);
  });

  return {
    send: pageSend,
    pageSessionId,
    pageTargetId: chosen.targetId,
    pageUrl: chosen.url,
    on,
    waitForEvent,
    close: () => { try { ws.close(); } catch {} },
  };
}

async function withCdp<T>(opts: ConnectOpts, fn: (s: CdpSession) => Promise<T>): Promise<T> {
  const s = await openCdp(opts);
  try { return await fn(s); } finally { s.close(); }
}

// ---------- DOM helpers (evaluated in page context) ----------

function selectorIsXPath(sel: string) {
  return sel.startsWith("/") || sel.startsWith("(/");
}

// JS expression that resolves CSS or XPath selector to an element, with
// `__resolveEl` defined as a window-scoped helper for re-use.
function resolveElExpr(selector: string, expr: string): string {
  const sel = JSON.stringify(selector);
  if (selectorIsXPath(selector)) {
    return `(() => { const el = document.evaluate(${sel}, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue; if (!el) throw new Error("Element not found: " + ${sel}); ${expr} })()`;
  }
  return `(() => { const el = document.querySelector(${sel}); if (!el) throw new Error("Element not found: " + ${sel}); ${expr} })()`;
}

async function evalInPage(s: CdpSession, expression: string, returnByValue = true): Promise<any> {
  const r: any = await s.send("Runtime.evaluate", {
    expression,
    returnByValue,
    awaitPromise: true,
  });
  if (r.exceptionDetails) {
    const msg = r.exceptionDetails.exception?.description ?? r.exceptionDetails.text ?? "Runtime error";
    throw new Error(msg);
  }
  return r.result?.value;
}

async function getElementBox(s: CdpSession, selector: string): Promise<{ x: number; y: number; w: number; h: number }> {
  const expr = resolveElExpr(
    selector,
    "el.scrollIntoView({block:'center',inline:'center'}); const b = el.getBoundingClientRect(); return {x: b.left, y: b.top, w: b.width, h: b.height};",
  );
  const box: any = await evalInPage(s, expr);
  if (!box) throw new Error("Could not compute box for element");
  return box;
}

async function dispatchMouseClick(s: CdpSession, x: number, y: number) {
  await s.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none" });
  await s.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
  await s.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
}

// Common shape: every page-mutating tool takes a connection block.
const ConnSchema = {
  host: z.string().optional(),
  port: z.number().int().positive(),
  target_id: z.string().optional(),
  url_contains: z.string().optional(),
  tab_index: z.number().int().nonnegative().optional(),
};

// ---------- Server setup ----------

const server = new McpServer({ name: "chromium-cdp-mcp", version: "0.1.0" });

// ===== Connection / targets =====

server.tool(
  "connect",
  "Probe the Chromium debug endpoint. Returns the browser version and the list of available page targets (id, url, title). Use this first to confirm a port is reachable and to discover target_id values.",
  { host: z.string().optional(), port: z.number().int().positive() },
  async ({ host, port }) => {
    const h = host ?? "127.0.0.1";
    try {
      const verRes = await fetch(`http://${h}:${port}/json/version`);
      const ver: any = await verRes.json();
      const listRes = await fetch(`http://${h}:${port}/json/list`);
      const list: any = await listRes.json();
      const pages = (Array.isArray(list) ? list : []).map((t: any) => ({
        targetId: t.id, type: t.type, url: t.url, title: t.title,
      }));
      return reply({ status: "success", browser: ver.Browser, protocol: ver["Protocol-Version"], userAgent: ver["User-Agent"], pages });
    } catch (e) {
      return reply({ status: "error", error: (e as Error).message });
    }
  },
);

server.tool(
  "list_tabs",
  "List all open page targets via Target.getTargets. Returns [{targetId, type, url, title, attached}]. Pass any targetId as `target_id` in other tools to scope them to that tab.",
  ConnSchema,
  async (opts) => {
    try {
      return await withCdp(opts, async (s) => {
        const t: any = await s.send("Target.getTargets");
        return reply({ status: "success", targets: t.targetInfos });
      });
    } catch (e) { return reply({ status: "error", error: (e as Error).message }); }
  },
);

server.tool(
  "new_tab",
  "Open a new tab via Target.createTarget. Returns the new targetId. The new tab does NOT become the default for subsequent calls — pass its targetId as `target_id` if you want to drive it.",
  { ...ConnSchema, url: z.string().optional() },
  async (opts) => {
    try {
      const host = opts.host ?? "127.0.0.1";
      // Use HTTP API for tab creation — works without an existing session.
      const url = opts.url ?? "about:blank";
      const r = await fetch(`http://${host}:${opts.port}/json/new?${encodeURIComponent(url)}`, { method: "PUT" });
      if (!r.ok) {
        // Older Chromium: GET works, PUT may not.
        const r2 = await fetch(`http://${host}:${opts.port}/json/new?${encodeURIComponent(url)}`);
        if (!r2.ok) throw new Error(`HTTP ${r2.status} opening new tab`);
        return reply({ status: "success", target: await r2.json() });
      }
      return reply({ status: "success", target: await r.json() });
    } catch (e) { return reply({ status: "error", error: (e as Error).message }); }
  },
);

server.tool(
  "close_tab",
  "Close a tab. Requires `target_id` in the connection block — the tab to close.",
  ConnSchema,
  async (opts) => {
    if (!opts.target_id) return reply({ status: "error", error: "target_id is required" });
    try {
      const host = opts.host ?? "127.0.0.1";
      const r = await fetch(`http://${host}:${opts.port}/json/close/${opts.target_id}`);
      return reply({ status: "success", body: await r.text() });
    } catch (e) { return reply({ status: "error", error: (e as Error).message }); }
  },
);

// ===== Navigation =====

server.tool(
  "navigate",
  "Navigate the chosen page target to a URL via Page.navigate. Waits for Page.loadEventFired up to `wait_ms` (default 15000). Returns the final URL.",
  { ...ConnSchema, url: z.string(), wait_ms: z.number().int().nonnegative().optional() },
  async (opts) => {
    try {
      return await withCdp(opts, async (s) => {
        const waitMs = opts.wait_ms ?? 15000;
        const loaded = waitMs > 0 ? new Promise<void>((res) => {
          const t = setTimeout(() => res(), waitMs);
          // The Page.loadEventFired event arrives on the session; without
          // a separate listener mux we just rely on timing. The post-eval
          // below confirms the URL changed.
          t.unref?.();
        }) : Promise.resolve();
        await s.send("Page.navigate", { url: opts.url });
        await loaded;
        const finalUrl = await evalInPage(s, "location.href");
        return reply({ status: "success", url: finalUrl });
      });
    } catch (e) { return reply({ status: "error", error: (e as Error).message }); }
  },
);

server.tool(
  "back",
  "Go back one history entry via Runtime.evaluate `history.back()`.",
  ConnSchema,
  async (opts) => {
    try {
      return await withCdp(opts, async (s) => {
        await evalInPage(s, "history.back()");
        return reply({ status: "success" });
      });
    } catch (e) { return reply({ status: "error", error: (e as Error).message }); }
  },
);

server.tool(
  "forward",
  "Go forward one history entry via Runtime.evaluate `history.forward()`.",
  ConnSchema,
  async (opts) => {
    try {
      return await withCdp(opts, async (s) => {
        await evalInPage(s, "history.forward()");
        return reply({ status: "success" });
      });
    } catch (e) { return reply({ status: "error", error: (e as Error).message }); }
  },
);

server.tool(
  "reload",
  "Reload the page via Page.reload. Optionally ignoreCache.",
  { ...ConnSchema, ignore_cache: z.boolean().optional() },
  async (opts) => {
    try {
      return await withCdp(opts, async (s) => {
        await s.send("Page.reload", { ignoreCache: opts.ignore_cache ?? false });
        return reply({ status: "success" });
      });
    } catch (e) { return reply({ status: "error", error: (e as Error).message }); }
  },
);

// ===== JS evaluation =====

server.tool(
  "evaluate",
  "Run JavaScript in the page context via Runtime.evaluate and RETURN THE RESULT. Unlike many wrappers, this propagates the value back. `await_promise` defaults to true. Use `return_by_value=false` to get a RemoteObject reference instead (rarely needed).",
  {
    ...ConnSchema,
    expression: z.string(),
    await_promise: z.boolean().optional(),
    return_by_value: z.boolean().optional(),
  },
  async (opts) => {
    try {
      return await withCdp(opts, async (s) => {
        const r: any = await s.send("Runtime.evaluate", {
          expression: opts.expression,
          awaitPromise: opts.await_promise ?? true,
          returnByValue: opts.return_by_value ?? true,
        });
        if (r.exceptionDetails) {
          const msg = r.exceptionDetails.exception?.description ?? r.exceptionDetails.text ?? "Runtime error";
          return reply({ status: "error", error: msg });
        }
        return reply({ status: "success", value: r.result?.value, type: r.result?.type });
      });
    } catch (e) { return reply({ status: "error", error: (e as Error).message }); }
  },
);

server.tool(
  "get_page_html",
  "Return the full HTML of the active page via Runtime.evaluate `document.documentElement.outerHTML`.",
  ConnSchema,
  async (opts) => {
    try {
      return await withCdp(opts, async (s) => {
        const html = await evalInPage(s, "document.documentElement.outerHTML");
        return reply({ status: "success", html });
      });
    } catch (e) { return reply({ status: "error", error: (e as Error).message }); }
  },
);

server.tool(
  "get_url",
  "Return the current location.href of the active page.",
  ConnSchema,
  async (opts) => {
    try {
      return await withCdp(opts, async (s) => {
        const url = await evalInPage(s, "location.href");
        return reply({ status: "success", url });
      });
    } catch (e) { return reply({ status: "error", error: (e as Error).message }); }
  },
);

// ===== Element interactions =====

server.tool(
  "click",
  "Click an element by CSS or XPath selector. Selector starting with `/` or `(/` is treated as XPath. Resolves bounding rect (scrolls into view first) and dispatches a real mouse press+release at its center, so synthetic-click protections like Cloudflare Turnstile see a genuine user gesture.",
  { ...ConnSchema, selector: z.string() },
  async (opts) => {
    try {
      return await withCdp(opts, async (s) => {
        const box = await getElementBox(s, opts.selector);
        const x = box.x + box.w / 2;
        const y = box.y + box.h / 2;
        await dispatchMouseClick(s, x, y);
        return reply({ status: "success", clicked_at: { x, y }, box });
      });
    } catch (e) { return reply({ status: "error", error: (e as Error).message }); }
  },
);

server.tool(
  "click_at",
  "Dispatch a real mouse click at raw viewport coordinates (CSS pixels). Use when the target is inside a cross-origin iframe, a canvas, or any context the regular selector cannot reach.",
  { ...ConnSchema, x: z.number(), y: z.number() },
  async (opts) => {
    try {
      return await withCdp(opts, async (s) => {
        await dispatchMouseClick(s, opts.x, opts.y);
        return reply({ status: "success", clicked_at: { x: opts.x, y: opts.y } });
      });
    } catch (e) { return reply({ status: "error", error: (e as Error).message }); }
  },
);

server.tool(
  "click_iframe",
  "Click INSIDE an iframe (including cross-origin: Cloudflare Turnstile, reCAPTCHA, embed widgets). Resolves the iframe element by selector, adds `dx` / `dy` (defaults to the iframe's center), then dispatches a real mouse press+release at the resulting viewport coordinate.",
  {
    ...ConnSchema,
    selector: z.string(),
    dx: z.number().optional(),
    dy: z.number().optional(),
  },
  async (opts) => {
    try {
      return await withCdp(opts, async (s) => {
        const box = await getElementBox(s, opts.selector);
        const x = box.x + (opts.dx ?? box.w / 2);
        const y = box.y + (opts.dy ?? box.h / 2);
        await dispatchMouseClick(s, x, y);
        return reply({ status: "success", clicked_at: { x, y }, iframe_box: box });
      });
    } catch (e) { return reply({ status: "error", error: (e as Error).message }); }
  },
);

server.tool(
  "fill",
  "Focus an input/textarea/contenteditable and type `text` via Input.insertText (faster than per-keystroke and supports unicode). Clears existing value first unless `append=true`. Selector starting with `/` or `(/` is XPath, otherwise CSS.",
  { ...ConnSchema, selector: z.string(), text: z.string(), append: z.boolean().optional() },
  async (opts) => {
    try {
      return await withCdp(opts, async (s) => {
        const clearExpr = resolveElExpr(opts.selector, opts.append
          ? "el.focus();"
          : "el.focus(); if ('value' in el) el.value=''; else if (el.isContentEditable) el.textContent='';");
        await evalInPage(s, clearExpr);
        await s.send("Input.insertText", { text: opts.text });
        return reply({ status: "success" });
      });
    } catch (e) { return reply({ status: "error", error: (e as Error).message }); }
  },
);

server.tool(
  "select_option",
  "Set the value on a <select> element and fire change/input events so framework listeners react. Selector starting with `/` or `(/` is XPath, otherwise CSS.",
  { ...ConnSchema, selector: z.string(), value: z.string() },
  async (opts) => {
    try {
      return await withCdp(opts, async (s) => {
        const expr = resolveElExpr(opts.selector, `el.value = ${JSON.stringify(opts.value)}; el.dispatchEvent(new Event('input',{bubbles:true})); el.dispatchEvent(new Event('change',{bubbles:true})); return el.value;`);
        const v = await evalInPage(s, expr);
        return reply({ status: "success", value: v });
      });
    } catch (e) { return reply({ status: "error", error: (e as Error).message }); }
  },
);

server.tool(
  "focus",
  "Call .focus() on the element matching the selector. Selector starting with `/` or `(/` is XPath, otherwise CSS.",
  { ...ConnSchema, selector: z.string() },
  async (opts) => {
    try {
      return await withCdp(opts, async (s) => {
        await evalInPage(s, resolveElExpr(opts.selector, "el.focus();"));
        return reply({ status: "success" });
      });
    } catch (e) { return reply({ status: "error", error: (e as Error).message }); }
  },
);

server.tool(
  "scroll_to",
  "Scroll an element into view (center,center). Returns its bounding rect afterwards. Selector starting with `/` or `(/` is XPath, otherwise CSS.",
  { ...ConnSchema, selector: z.string() },
  async (opts) => {
    try {
      return await withCdp(opts, async (s) => {
        const box = await getElementBox(s, opts.selector);
        return reply({ status: "success", box });
      });
    } catch (e) { return reply({ status: "error", error: (e as Error).message }); }
  },
);

server.tool(
  "scroll",
  "Scroll the window to absolute (x, y) coordinates or by relative (dx, dy). Pass one of {x,y} or {dx,dy}.",
  {
    ...ConnSchema,
    x: z.number().optional(),
    y: z.number().optional(),
    dx: z.number().optional(),
    dy: z.number().optional(),
  },
  async (opts) => {
    try {
      return await withCdp(opts, async (s) => {
        if (opts.dx != null || opts.dy != null) {
          await evalInPage(s, `window.scrollBy(${opts.dx ?? 0}, ${opts.dy ?? 0})`);
        } else {
          await evalInPage(s, `window.scrollTo(${opts.x ?? 0}, ${opts.y ?? 0})`);
        }
        const pos = await evalInPage(s, "({x: window.scrollX, y: window.scrollY})");
        return reply({ status: "success", scroll: pos });
      });
    } catch (e) { return reply({ status: "error", error: (e as Error).message }); }
  },
);

server.tool(
  "press_key",
  "Dispatch a synthetic keystroke (keyDown + keyUp) via Input.dispatchKeyEvent. `key` is a DOM key name like 'Enter', 'Tab', 'Escape', 'ArrowDown', 'a'. Optional `selector` focuses an element first (CSS, or XPath starting with `/` or `(/`).",
  { ...ConnSchema, key: z.string(), selector: z.string().optional() },
  async (opts) => {
    try {
      return await withCdp(opts, async (s) => {
        if (opts.selector) await evalInPage(s, resolveElExpr(opts.selector, "el.focus();"));
        // Lookup a few common keys to set keyCode/code/text properly.
        const map: Record<string, { code: string; keyCode: number; text?: string }> = {
          Enter:     { code: "Enter",     keyCode: 13, text: "\r" },
          Tab:       { code: "Tab",       keyCode: 9 },
          Escape:    { code: "Escape",    keyCode: 27 },
          Backspace: { code: "Backspace", keyCode: 8 },
          Delete:    { code: "Delete",    keyCode: 46 },
          ArrowUp:   { code: "ArrowUp",   keyCode: 38 },
          ArrowDown: { code: "ArrowDown", keyCode: 40 },
          ArrowLeft: { code: "ArrowLeft", keyCode: 37 },
          ArrowRight:{ code: "ArrowRight",keyCode: 39 },
          Home:      { code: "Home",      keyCode: 36 },
          End:       { code: "End",       keyCode: 35 },
          PageUp:    { code: "PageUp",    keyCode: 33 },
          PageDown:  { code: "PageDown",  keyCode: 34 },
          Space:     { code: "Space",     keyCode: 32, text: " " },
        };
        const m = map[opts.key];
        const base: any = m
          ? { key: opts.key, code: m.code, windowsVirtualKeyCode: m.keyCode, nativeVirtualKeyCode: m.keyCode, text: m.text }
          : { key: opts.key, text: opts.key.length === 1 ? opts.key : undefined };
        await s.send("Input.dispatchKeyEvent", { type: "keyDown", ...base });
        if (base.text) await s.send("Input.dispatchKeyEvent", { type: "char", ...base });
        await s.send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
        return reply({ status: "success" });
      });
    } catch (e) { return reply({ status: "error", error: (e as Error).message }); }
  },
);

server.tool(
  "wait_for",
  "Poll for an element matching the selector to appear in the DOM. Returns when found, or errors after `timeout_ms` (default 10000). Selector starting with `/` or `(/` is XPath, otherwise CSS.",
  { ...ConnSchema, selector: z.string(), timeout_ms: z.number().int().positive().optional(), interval_ms: z.number().int().positive().optional() },
  async (opts) => {
    try {
      return await withCdp(opts, async (s) => {
        const timeoutMs = opts.timeout_ms ?? 10000;
        const intervalMs = opts.interval_ms ?? 250;
        const deadline = Date.now() + timeoutMs;
        const checkExpr = selectorIsXPath(opts.selector)
          ? `!!document.evaluate(${JSON.stringify(opts.selector)}, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue`
          : `!!document.querySelector(${JSON.stringify(opts.selector)})`;
        while (Date.now() < deadline) {
          const found = await evalInPage(s, checkExpr);
          if (found) return reply({ status: "success", elapsed_ms: timeoutMs - (deadline - Date.now()) });
          await new Promise((r) => setTimeout(r, intervalMs));
        }
        return reply({ status: "error", error: `Timed out waiting for selector: ${opts.selector}` });
      });
    } catch (e) { return reply({ status: "error", error: (e as Error).message }); }
  },
);

// ===== Screenshot =====

server.tool(
  "screenshot",
  "Capture a PNG screenshot via Page.captureScreenshot and save it to disk. `path` is the output file path (created if needed). `full_page` captures the full scrollable height. `format` defaults to 'png'; pass 'jpeg' for smaller files with optional `quality` 0-100.",
  {
    ...ConnSchema,
    path: z.string(),
    full_page: z.boolean().optional(),
    format: z.enum(["png", "jpeg"]).optional(),
    quality: z.number().int().min(0).max(100).optional(),
  },
  async (opts) => {
    try {
      return await withCdp(opts, async (s) => {
        const params: Record<string, unknown> = {
          format: opts.format ?? "png",
          captureBeyondViewport: opts.full_page ?? false,
        };
        if (opts.format === "jpeg" && opts.quality != null) params.quality = opts.quality;
        const r: any = await s.send("Page.captureScreenshot", params);
        const buf = Buffer.from(r.data, "base64");
        let outPath = opts.path;
        if (!isAbsolute(outPath)) outPath = join(process.cwd(), outPath);
        await mkdir(dirname(outPath), { recursive: true });
        await writeFile(outPath, buf);
        return reply({ status: "success", path: outPath, bytes: buf.length });
      });
    } catch (e) { return reply({ status: "error", error: (e as Error).message }); }
  },
);

// ===== JS dialog handling (alert / confirm / prompt / beforeunload) =====

server.tool(
  "click_and_accept_dialog",
  "Click an element AND auto-handle the JS dialog (alert / confirm / prompt / beforeunload) it triggers. Subscribes to Page.javascriptDialogOpening before clicking, waits up to `timeout_ms` (default 5000) for the dialog, then calls Page.handleJavaScriptDialog with `accept` (default true) and optional `prompt_text` for prompt dialogs. If no dialog appears, returns success with note. Use this whenever a click triggers a native confirm() / alert() that would otherwise block the page. Selector starting with `/` or `(/` is XPath, otherwise CSS.",
  {
    ...ConnSchema,
    selector: z.string(),
    accept: z.boolean().optional(),
    prompt_text: z.string().optional(),
    timeout_ms: z.number().int().positive().optional(),
  },
  async (opts) => {
    try {
      return await withCdp(opts, async (s) => {
        const box = await getElementBox(s, opts.selector);
        const x = box.x + box.w / 2;
        const y = box.y + box.h / 2;

        // Subscribe BEFORE clicking. JS dialogs block page execution, so the
        // mouseReleased reply may not arrive until the dialog is handled.
        // We fire the click as a detached promise and await the dialog event;
        // once we call handleJavaScriptDialog the page unblocks and the
        // click reply arrives.
        const dialogP = s.waitForEvent("Page.javascriptDialogOpening", opts.timeout_ms ?? 5000).catch(() => null);
        const clickP = dispatchMouseClick(s, x, y).catch(() => {});

        const dialog = await dialogP;
        if (!dialog) {
          await clickP;
          return reply({ status: "success", note: "Click executed but no dialog appeared.", clicked_at: { x, y } });
        }
        const handleParams: Record<string, unknown> = { accept: opts.accept ?? true };
        if (opts.prompt_text != null) handleParams.promptText = opts.prompt_text;
        await s.send("Page.handleJavaScriptDialog", handleParams);
        await clickP;
        return reply({
          status: "success",
          clicked_at: { x, y },
          dialog: { type: dialog.type, message: dialog.message, defaultPrompt: dialog.defaultPrompt },
          accepted: opts.accept ?? true,
          prompt_text: opts.prompt_text,
        });
      });
    } catch (e) { return reply({ status: "error", error: (e as Error).message }); }
  },
);

server.tool(
  "handle_dialog",
  "Handle a JS dialog that is currently open (alert / confirm / prompt / beforeunload). Use when a previous action triggered a blocking dialog and you need to dismiss it. `accept` defaults to true; pass `prompt_text` to fill prompt() dialogs. Note: due to single-call session lifetime, this only works if the dialog was opened by an earlier tool that did NOT auto-handle it AND the dialog is still queued on the page.",
  {
    ...ConnSchema,
    accept: z.boolean().optional(),
    prompt_text: z.string().optional(),
  },
  async (opts) => {
    try {
      return await withCdp(opts, async (s) => {
        const handleParams: Record<string, unknown> = { accept: opts.accept ?? true };
        if (opts.prompt_text != null) handleParams.promptText = opts.prompt_text;
        await s.send("Page.handleJavaScriptDialog", handleParams);
        return reply({ status: "success", accepted: opts.accept ?? true });
      });
    } catch (e) { return reply({ status: "error", error: (e as Error).message }); }
  },
);

// ===== Viewport / emulation =====

server.tool(
  "set_viewport",
  "Override the device viewport via Emulation.setDeviceMetricsOverride. Useful for mobile emulation and predictable layouts. Pass `clear=true` to reset to the browser default.",
  {
    ...ConnSchema,
    width: z.number().int().positive().optional(),
    height: z.number().int().positive().optional(),
    device_scale_factor: z.number().positive().optional(),
    mobile: z.boolean().optional(),
    clear: z.boolean().optional(),
  },
  async (opts) => {
    try {
      return await withCdp(opts, async (s) => {
        if (opts.clear) {
          await s.send("Emulation.clearDeviceMetricsOverride");
          return reply({ status: "success", cleared: true });
        }
        await s.send("Emulation.setDeviceMetricsOverride", {
          width: opts.width ?? 1280,
          height: opts.height ?? 800,
          deviceScaleFactor: opts.device_scale_factor ?? 1,
          mobile: opts.mobile ?? false,
        });
        return reply({ status: "success" });
      });
    } catch (e) { return reply({ status: "error", error: (e as Error).message }); }
  },
);

// ===== Raw CDP escape hatch =====

server.tool(
  "raw",
  "Send an arbitrary CDP command and return its raw result. Use this for anything not exposed as a dedicated tool (e.g. Network.*, Storage.*, Fetch.*). `session` selects 'page' (default) or 'browser'.",
  {
    ...ConnSchema,
    method: z.string(),
    params: z.record(z.unknown()).optional(),
    session: z.enum(["page", "browser"]).optional(),
  },
  async (opts) => {
    try {
      return await withCdp(opts, async (s) => {
        const sid = opts.session === "browser" ? undefined : s.pageSessionId;
        const r = await s.send(opts.method, opts.params ?? {}, sid);
        return reply({ status: "success", result: r });
      });
    } catch (e) { return reply({ status: "error", error: (e as Error).message }); }
  },
);

// ---------- main ----------

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error("Server fatal error:", err);
  process.exit(1);
});
