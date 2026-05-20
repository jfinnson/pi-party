# pi-party

A pi extension that lets you share a single pi session with anyone at Shopify, through a chat room on **[piparty.quick.shopify.io](https://piparty.quick.shopify.io)**.

```
┌─────────────────┐                                ┌─────────────────┐
│ Your pi (host)  │ ──── socket.io-client ─────▶  │ piparty.quick   │  ◀──── browser tab (Pete)
│  + extension    │                                │ .shopify.io     │  ◀──── browser tab (ZQ)
└─────────────────┘                                │   Quick room    │  ◀──── …
                                                   └─────────────────┘
                                                       any Shopifolk
```

You type in your TUI, they type in their browser. Pi sees both as user turns. Everyone sees pi's streaming response.

## Install

```bash
pi install github:shopify-playground/pi-party
```

Then in pi:

```
/piparty start
```

You'll get a notification with a shareable URL like:

```
🎉 PiParty live in room "swift-otter-203"

Share this URL with anyone at Shopify:
  https://piparty.quick.shopify.io/?room=swift-otter-203
```

Anyone with the URL can join. Messages they send arrive in your TUI tagged `[[PiParty from <name>]]`.

## Usage

| Command | What it does |
|---------|--------------|
| `/piparty start` | Join a random room and host. |
| `/piparty start <name>` | Join a specific named room (anyone you share the URL with joins the same room). |
| `/piparty stop` | Leave the room. |
| `/piparty status` | Show current room + who's connected. |

## What flows where

| Event | From | To | Cause |
|-------|------|----|----|
| `piparty:say` | browser | host pi | client typed in their tab |
| `piparty:user_local` | host pi | browsers | you typed in your TUI |
| `piparty:assistant` | host pi | browsers | pi finished a turn (polled every 500ms) |
| `piparty:tool_start` | host pi | browsers | pi started a tool call |
| `piparty:tool_end` | host pi | browsers | pi finished a tool call |
| `user:join` / `user:leave` | room | both | Quick's built-in presence |

The pi extension is just a Node socket.io-client speaking [Quick's room protocol](https://quick.shopify.io/docs.html#sec-socket). Identity for every participant comes from Quick's Google IAP layer — Slack handle, name, title, profile picture all attached automatically.

## How `pi.sendUserMessage` injection works

When a browser sends `piparty:say`, the extension calls:

```ts
pi.sendUserMessage(`[[PiParty from ${who} @ ${ts}]]\n${text}`, {
  deliverAs: "followUp",
  triggerTurn: true,
});
```

That lands as a real user turn in pi's session — same as if you'd typed it yourself in the TUI. Pi runs a turn, the assistant entry gets added to the session, and the 500ms entry-diff poller picks it up and broadcasts `piparty:assistant`.

The `[[PiParty from ...]]` marker:
- Is visible in your TUI scrollback so you know which messages came from remote clients
- Goes into pi's LLM context window so the model knows who said what

## Requirements

- pi 0.74+ (uses `pi.sendUserMessage` + `ctx.sessionManager.getEntries()`)
- Node 18+ (for `socket.io-client`)
- `quick` CLI installed and authenticated (`quick auth`) — we call `quick auth print-identity-token` to mint an IAP bearer for the socket.io upgrade.

## Configuration

Environment variables (all optional):

| Var | Default | Purpose |
|-----|---------|---------|
| `PIPARTY_QUICK_HOST` | `https://piparty.quick.shopify.io` | Override if you've forked the Quick site |
| `PIPARTY_QUICK_NS` | `/piparty` | Socket.IO namespace (matches Quick subdomain) |

## Sibling pieces

- **Quick site:** [piparty.quick.shopify.io](https://piparty.quick.shopify.io) — browser surface. Source in [`../site/`](../site/) of this repo's parent project.
- **Skill:** `devx skills add piparty` — agent-installable workflow for hosting / sharing / cleanup. Lives at [skills.quick.shopify.io/#/skills/piparty](https://skills.quick.shopify.io/#/skills/piparty).

## License

MIT — see [LICENSE](./LICENSE).
