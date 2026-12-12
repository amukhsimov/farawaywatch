/** Room WebSocket with automatic reconnect and server clock estimation. */

// Messages are plain JSON objects; their fields depend on `type`.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type ServerMessage = { type: string; [key: string]: any };
type Listener = (msg: ServerMessage) => void;

interface ClockSample {
  rtt: number;
  offset: number;
}

export class RoomSocket {
  private ws: WebSocket | null = null;
  private listeners = new Set<Listener>();
  private closed = false;
  private reconnectTimer: number | undefined;
  private pingTimer: number | undefined;
  private samples: ClockSample[] = [];
  /** server_time - local_time, in seconds. */
  offset = 0;

  constructor(
    private readonly roomId: string,
    private readonly clientId: string,
    private name: string,
  ) {}

  connect(): void {
    this.closed = false;
    const proto = location.protocol === "https:" ? "wss" : "ws";
    const params = new URLSearchParams({ client_id: this.clientId, name: this.name });
    const ws = new WebSocket(`${proto}://${location.host}/ws/rooms/${encodeURIComponent(this.roomId)}?${params}`);
    this.ws = ws;

    ws.onopen = () => {
      this.samples = [];
      for (let i = 0; i < 6; i++) window.setTimeout(() => this.ping(), i * 150);
      window.clearInterval(this.pingTimer);
      this.pingTimer = window.setInterval(() => this.ping(), 10_000);
      this.emit({ type: "open" });
    };
    ws.onmessage = (event) => {
      let msg: ServerMessage;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      if (msg.type === "pong") {
        this.onPong(msg);
        return;
      }
      if (msg.type === "welcome" && this.samples.length === 0) {
        this.offset = msg.server - Date.now() / 1000;
      }
      this.emit(msg);
    };
    ws.onclose = (event) => {
      window.clearInterval(this.pingTimer);
      if (this.ws !== ws) return;
      this.ws = null;
      if (event.code === 4404) {
        this.emit({ type: "not_found" });
        return;
      }
      this.emit({ type: "close" });
      if (!this.closed) {
        this.reconnectTimer = window.setTimeout(() => this.connect(), 1500);
      }
    };
  }

  close(): void {
    this.closed = true;
    window.clearTimeout(this.reconnectTimer);
    window.clearInterval(this.pingTimer);
    this.ws?.close();
    this.ws = null;
  }

  get connected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  on(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  send(msg: object): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }

  setName(name: string): void {
    this.name = name;
    this.send({ type: "name", name });
  }

  /** Current server time in seconds (Unix epoch). */
  serverNow(): number {
    return Date.now() / 1000 + this.offset;
  }

  private ping(): void {
    this.send({ type: "ping", t0: Date.now() / 1000 });
  }

  private onPong(msg: ServerMessage): void {
    const t1 = Date.now() / 1000;
    const rtt = t1 - msg.t0;
    // NTP-style estimate: the server stamped its clock roughly half way through the round trip.
    this.samples.push({ rtt, offset: msg.server - (msg.t0 + t1) / 2 });
    if (this.samples.length > 12) this.samples.shift();
    const best = this.samples.reduce((a, b) => (b.rtt < a.rtt ? b : a));
    this.offset = best.offset;
  }

  private emit(msg: ServerMessage): void {
    for (const listener of this.listeners) listener(msg);
  }
}
