// quick-room.ts — minimal Node port of Quick's `Room` class.
//
// Wraps `socket.io-client` to speak Quick's room protocol (reverse-engineered
// from https://quick.shopify.io/client/quick.js — see `bridge/echo.mjs` for the
// freestanding version that proved the protocol):
//
//   client → server
//     emit("room:join",  roomName)              // bare string!
//     emit("room:leave", roomName)
//     emit("room:emit",  { room, event, data }) // custom ephemeral events
//     emit("user:state", { room, state })       // shared per-user state
//
//   server → client
//     "room:init"   → { room: {name}, users: [...] }
//     "user:join"   → userObject
//     "user:leave"  → userObject
//     "user:state"  → { socketId, state }
//     "room:event"  → { event, data, socketId }

import { io, type Socket } from "socket.io-client";
import { EventEmitter } from "node:events";

export interface QuickUser {
  socketId: string;
  email?: string;
  name?: string;
  slackHandle?: string;
  slackId?: string;
  slackImageUrl?: string;
  title?: string;
  state?: Record<string, unknown>;
}

export interface QuickRoomOptions {
  /** e.g. "https://piparty.quick.shopify.io" */
  host: string;
  /** e.g. "/piparty" (matches the subdomain) */
  namespace: string;
  /** Room id to join. Bare string — Quick keys rooms by exact value. */
  roomName: string;
  /** Google IAP bearer token. Get via `quick auth print-identity-token`. */
  token: string;
}

export class QuickRoom extends EventEmitter {
  readonly host: string;
  readonly namespace: string;
  readonly roomName: string;
  private readonly token: string;
  readonly users: Map<string, QuickUser> = new Map();
  me: QuickUser | null = null;
  private socket: Socket | null = null;
  private initialized = false;

  constructor(opts: QuickRoomOptions) {
    super();
    this.host = opts.host;
    this.namespace = opts.namespace;
    this.roomName = opts.roomName;
    this.token = opts.token;
  }

  /** Connect + join. Resolves once `room:init` lands. */
  connect(): Promise<this> {
    return new Promise((resolve, reject) => {
      const socket = io(`${this.host}${this.namespace}`, {
        path: "/socket.io/",
        transports: ["websocket"],
        extraHeaders: { Authorization: `Bearer ${this.token}` },
        withCredentials: true,
        auth: { token: this.token },
        reconnection: true,
      });
      this.socket = socket;

      socket.on("connect", () => {
        this.emit("debug", `connected as ${socket.id}`);
        socket.emit("room:join", this.roomName);
      });

      socket.on("connect_error", (err: Error) => {
        if (!this.initialized) reject(err);
        this.emit("error", err);
      });

      socket.on("disconnect", (reason: string) => {
        this.emit("disconnect", reason);
      });

      socket.on("room:init", (data: { room?: { name?: string }; users?: QuickUser[] }) => {
        this.initialized = true;
        this.users.clear();
        for (const u of data?.users ?? []) this.users.set(u.socketId, u);
        this.me = (socket.id && this.users.get(socket.id)) || null;
        this.emit("ready", { room: data?.room?.name, users: Array.from(this.users.values()) });
        resolve(this);
      });

      socket.on("user:join", (user: QuickUser) => {
        this.users.set(user.socketId, user);
        this.emit("user:join", user);
      });

      socket.on("user:leave", (user: QuickUser) => {
        this.users.delete(user.socketId);
        this.emit("user:leave", user);
      });

      socket.on("user:state", ({ socketId, state }: { socketId: string; state: Record<string, unknown> }) => {
        const u = this.users.get(socketId);
        if (u) u.state = state;
        this.emit("user:state", { socketId, state });
      });

      socket.on(
        "room:event",
        ({ event, data, socketId }: { event: string; data: unknown; socketId: string }) => {
          const sender = this.users.get(socketId) ?? ({ socketId } as QuickUser);
          this.emit(`room:event:${event}`, data, sender);
          this.emit("room:event", { event, data, sender });
        },
      );
    });
  }

  /** Broadcast a custom event to everyone else in the room. */
  emitRoom(event: string, data: unknown): void {
    if (!this.initialized || !this.socket) throw new Error("QuickRoom: not joined yet");
    this.socket.emit("room:emit", { room: this.roomName, event, data });
  }

  /** Update this user's shared state (other clients receive `user:state`). */
  updateState(state: Record<string, unknown>): void {
    if (!this.initialized || !this.socket) throw new Error("QuickRoom: not joined yet");
    this.socket.emit("user:state", { room: this.roomName, state });
  }

  async leave(): Promise<void> {
    if (this.socket?.connected) {
      this.socket.emit("room:leave", this.roomName);
    }
    this.socket?.disconnect();
    this.socket = null;
    this.initialized = false;
  }

  get mySocketId(): string | null {
    return this.socket?.id ?? null;
  }
}
