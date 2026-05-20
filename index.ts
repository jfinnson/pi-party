// piparty — share a single pi session with N humans, in a shared chat room.
//
// Transport: Quick socket (https://piparty.quick.shopify.io). The pi extension
// joins the same `quick.socket.room("piparty-<name>")` that browsers join,
// via a Node socket.io-client port of Quick's Room protocol (quick-room.ts).
//
// Browsers in the room can send "piparty:say" events → injected as user turns
// via `pi.sendUserMessage`. Pi's responses + tool calls are broadcast back as
// "piparty:assistant" / "piparty:tool_start" / "piparty:tool_end" / etc.
//
// Identity: Quick's Google IAP gives every connected user a Slack-linked
// profile for free. We use that as the visible "from" name in pi's TUI and
// in the broadcast frames.

import type { ExtensionAPI, ExtensionContext } from "@mariozechner/pi-coding-agent";
import { execFileSync } from "node:child_process";
import { QuickRoom, type QuickUser } from "./quick-room.js";

// ── config ────────────────────────────────────────────────────────────────

const QUICK_HOST = process.env.PIPARTY_QUICK_HOST || "https://piparty.quick.shopify.io";
const QUICK_NAMESPACE = process.env.PIPARTY_QUICK_NS || "/piparty";
const ROOM_PREFIX = "piparty-";

// ── shared state ──────────────────────────────────────────────────────────

interface RuntimeState {
  room: QuickRoom | null;
  ctx: ExtensionContext | null;
  pi: ExtensionAPI | null;
  roomName: string | null;
  // The full join URL we print + tell other clients to use.
  shareUrl: string | null;
  // Diff against this when the poller fires.
  lastBroadcastEntryCount: number;
  // Every 500ms while the room is alive: scan sessionManager.getEntries()
  // for new assistant entries and broadcast them.
  pollTimer: NodeJS.Timeout | null;
  log: (line: string) => void;
}

const state: RuntimeState = {
  room: null,
  ctx: null,
  pi: null,
  roomName: null,
  shareUrl: null,
  lastBroadcastEntryCount: 0,
  pollTimer: null,
  log: () => {},
};

// ── helpers ───────────────────────────────────────────────────────────────

function defaultRoomName(): string {
  const adjs = ["bright", "quiet", "swift", "lucky", "mellow", "merry", "spicy", "calm", "rosy", "neat"];
  const nouns = ["otter", "kestrel", "comet", "robin", "mango", "cedar", "pebble", "nimbus", "moth", "spark"];
  const a = adjs[Math.floor(Math.random() * adjs.length)];
  const b = nouns[Math.floor(Math.random() * nouns.length)];
  const n = Math.floor(Math.random() * 900) + 100;
  return `${a}-${b}-${n}`;
}

function getIapToken(): string {
  // `quick auth print-identity-token` mints a Google IAP id_token using the
  // user's stored quick credentials. Same path quick.js uses in the browser
  // (via the IAP cookie); we just call the CLI in Node.
  try {
    return execFileSync("quick", ["auth", "print-identity-token"], { encoding: "utf-8" }).trim();
  } catch (e) {
    throw new Error(
      `couldn't get IAP token via 'quick auth print-identity-token' (${e}). ` +
      "Run 'quick auth' once and try again.",
    );
  }
}

function extractText(content: unknown): string | null {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return null;
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block === "object" && block !== null) {
      const b = block as Record<string, unknown>;
      if (b.type === "text" && typeof b.text === "string") parts.push(b.text);
    }
  }
  return parts.length ? parts.join("") : null;
}

// ── pi events → room broadcasts ────────────────────────────────────────────

/**
 * Diff session entries against lastBroadcastEntryCount and emit any new
 * assistant messages. Idempotent — safe to call from both event handlers and
 * the polling timer (whichever sees the change first wins).
 */
function broadcastNewAssistantEntries(): void {
  if (!state.room || !state.ctx) return;
  try {
    const sm = state.ctx.sessionManager as unknown as { getEntries?: () => unknown[] };
    if (typeof sm.getEntries !== "function") return;
    const entries = sm.getEntries();
    const total = entries.length;
    if (total <= state.lastBroadcastEntryCount) return;
    for (let i = state.lastBroadcastEntryCount; i < total; i++) {
      const entry = entries[i] as {
        type?: string;
        message?: { role?: string; content?: unknown[] };
      };
      if (entry.type !== "message" || entry.message?.role !== "assistant") continue;
      const text = extractText(entry.message.content);
      if (!text) continue;
      state.room.emitRoom("piparty:assistant", { text, at: new Date().toISOString() });
    }
    state.lastBroadcastEntryCount = total;
  } catch (e) {
    state.log(`[poll] scan failed: ${e}`);
  }
}

// ── room → pi (inbound messages from browser clients) ─────────────────────

function onSayFromRoom(data: unknown, sender: QuickUser): void {
  if (!state.pi || !state.room) return;
  // Skip our own emits (we wouldn't normally hear them — Quick doesn't echo to
  // sender — but be defensive).
  if (sender.socketId && state.room.mySocketId && sender.socketId === state.room.mySocketId) return;

  const text = (data as { text?: string })?.text?.trim();
  if (!text) return;

  const who = sender.name || sender.slackHandle || sender.email || "anon";
  const ts = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  const prefixed = `[[PiParty from ${who} @ ${ts}]]\n${text}`;

  try {
    state.pi.sendUserMessage(prefixed, { deliverAs: "followUp", triggerTurn: true });
    state.log(`[say] injected from ${who} (${text.length}ch)`);
  } catch (e) {
    state.log(`[say] sendUserMessage threw: ${e}`);
    state.ctx?.ui.notify(`piparty: failed to inject message from ${who}: ${e}`, "error");
  }
}

// ── /piparty command handlers ─────────────────────────────────────────────

async function start(ctx: ExtensionContext, requestedRoom: string | null): Promise<void> {
  if (state.room) {
    ctx.ui.notify(`PiParty already running in room "${state.roomName}"`, "info");
    return;
  }
  state.ctx = ctx;
  state.log = (line) => ctx.ui.setStatus?.("piparty", line.slice(0, 80));

  const roomName = (requestedRoom || defaultRoomName()).toLowerCase().replace(/[^a-z0-9-_]+/g, "-");

  ctx.ui.notify(`PiParty: connecting to Quick room "${roomName}"…`, "info");

  let token: string;
  try {
    token = getIapToken();
  } catch (e) {
    ctx.ui.notify(`PiParty: ${e}`, "error");
    return;
  }

  const room = new QuickRoom({
    host: QUICK_HOST,
    namespace: QUICK_NAMESPACE,
    roomName: `${ROOM_PREFIX}${roomName}`,
    token,
  });

  room.on("debug", (line: string) => state.log(`[ws] ${line}`));
  room.on("disconnect", (reason: string) => state.log(`[ws] disconnected: ${reason}`));
  room.on("user:join", (user: QuickUser) => {
    state.log(`+ ${user.name ?? user.email ?? "?"} joined`);
    state.room?.emitRoom("piparty:sys", { text: `${user.name ?? user.email} joined`, at: new Date().toISOString() });
  });
  room.on("user:leave", (user: QuickUser) => {
    state.log(`- ${user.name ?? "?"} left`);
  });
  room.on("room:event:piparty:say", (data: unknown, sender: QuickUser) => onSayFromRoom(data, sender));

  try {
    await room.connect();
  } catch (e) {
    ctx.ui.notify(`PiParty: failed to join Quick room: ${e}`, "error");
    return;
  }

  state.room = room;
  state.roomName = roomName;
  state.shareUrl = `${QUICK_HOST}/?room=${encodeURIComponent(roomName)}`;
  state.lastBroadcastEntryCount =
    (ctx.sessionManager as unknown as { getEntries?: () => unknown[] }).getEntries?.().length ?? 0;

  if (state.pollTimer) clearInterval(state.pollTimer);
  state.pollTimer = setInterval(broadcastNewAssistantEntries, 500);

  ctx.ui.setStatus?.("piparty", `live in "${roomName}"`);
  ctx.ui.notify(
    [
      `🎉 PiParty live in room "${roomName}"`,
      "",
      `Share this URL with anyone at Shopify:`,
      `  ${state.shareUrl}`,
      "",
      `Currently in the room: ${Array.from(room.users.values()).map((u) => u.name ?? u.email).join(", ")}`,
      "",
      "Messages they send in the browser will arrive in this session as user turns,",
      "tagged [[PiParty from <name>]]. My responses + tool calls stream back to them.",
      "",
      "/piparty stop  to leave.",
    ].join("\n"),
    "success",
  );
}

async function stop(ctx: ExtensionContext): Promise<void> {
  if (!state.room) {
    ctx.ui.notify("PiParty: not running", "info");
    return;
  }
  ctx.ui.notify("PiParty: leaving room…", "info");
  if (state.pollTimer) {
    clearInterval(state.pollTimer);
    state.pollTimer = null;
  }
  try { await state.room.leave(); } catch (e) { state.log(`[stop] leave threw: ${e}`); }
  state.room = null;
  state.roomName = null;
  state.shareUrl = null;
  state.lastBroadcastEntryCount = 0;
  state.ctx = null;
  ctx.ui.setStatus?.("piparty", "");
  ctx.ui.notify("PiParty: stopped", "info");
}

function status(ctx: ExtensionContext): void {
  if (!state.room) {
    ctx.ui.notify("PiParty: not running. Run /piparty start to host a party.", "info");
    return;
  }
  const roster = Array.from(state.room.users.values()).map((u) => u.name ?? u.email ?? "?").join(", ");
  ctx.ui.notify(
    [
      `PiParty: live in "${state.roomName}"`,
      `URL: ${state.shareUrl}`,
      `In the room: ${roster}`,
    ].join("\n"),
    "info",
  );
}

// ── default export — register everything ──────────────────────────────────

export default function (pi: ExtensionAPI) {
  // Capture pi at extension-load time so the WS event handler can call
  // pi.sendUserMessage. (sendUserMessage is on the ExtensionAPI — not ctx.)
  state.pi = pi;

  pi.registerCommand("piparty", {
    description:
      "Host a shared pi session through https://piparty.quick.shopify.io. " +
      "Usage: /piparty [start [room-name] | stop | status]. Default room = random.",
    getArgumentCompletions: (prefix: string) => {
      const cmds = ["start", "stop", "status"];
      return cmds.filter((c) => c.startsWith(prefix));
    },
    handler: async (args: string, ctx: ExtensionContext) => {
      const parts = (args || "start").trim().split(/\s+/);
      const cmd = parts[0];
      const sub = parts.slice(1).join(" ").trim() || null;
      switch (cmd) {
        case "start": return start(ctx, sub);
        case "stop": return stop(ctx);
        case "status": return status(ctx);
        default:
          ctx.ui.notify(`PiParty: unknown subcommand '${cmd}' (try start|stop|status)`, "warn");
      }
    },
  });

  // Mirror the host's TUI input back to the room so browsers see what the
  // host typed. Filter out our own injections (source === "extension"), which
  // are remote messages we already broadcast.
  pi.on("input", async (event: unknown) => {
    if (!state.room) return;
    const ev = event as { text?: string; source?: string };
    if (ev.source === "extension") return;
    if (typeof ev.text !== "string" || !ev.text.trim()) return;
    state.room.emitRoom("piparty:user_local", { text: ev.text, at: new Date().toISOString() });
  });

  // Tool calls flow as events. Forward start + end so browser participants
  // can see what the agent is doing in real-time.
  pi.on("tool_execution_start", async (event: unknown) => {
    if (!state.room) return;
    const ev = event as { id?: string; toolCallId?: string; name?: string; toolName?: string; input?: unknown };
    const id = ev.id || ev.toolCallId;
    if (!id) return;
    state.room.emitRoom("piparty:tool_start", {
      id, name: ev.name || ev.toolName, input: ev.input ?? {},
    });
  });

  pi.on("tool_execution_end", async (event: unknown) => {
    if (!state.room) return;
    const ev = event as { id?: string; toolCallId?: string; name?: string; toolName?: string; result?: unknown };
    const id = ev.id || ev.toolCallId;
    if (!id) return;
    const text = extractText(ev.result) ?? JSON.stringify(ev.result ?? {}).slice(0, 1000);
    state.room.emitRoom("piparty:tool_end", { id, name: ev.name || ev.toolName, text });
  });

  // Assistant entries: belt-and-suspenders. Both event hooks + the polling
  // timer call the same idempotent diff helper. broadcastNewAssistantEntries()
  // is safe to call N times for the same entry — it tracks lastBroadcastEntryCount.
  pi.on("agent_end", async () => broadcastNewAssistantEntries());
  pi.on("turn_end", async () => broadcastNewAssistantEntries());

  pi.on("session_shutdown", async () => {
    if (!state.room) return;
    if (state.pollTimer) clearInterval(state.pollTimer);
    state.pollTimer = null;
    try { await state.room.leave(); } catch { /* swallow */ }
    state.room = null;
  });
}
