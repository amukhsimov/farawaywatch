import { FragIndex } from "./fragindex";
import type { FragMeta, RunMeta } from "./types";

/** Where a player gets its fragments from. */
export interface FragSource {
  readonly index: FragIndex;
  init(run: number): Promise<Uint8Array>;
  data(frag: FragMeta): Promise<Uint8Array>;
  /** The player has nothing at movie time `t` and would like to continue there. */
  want(t: number): void;
}

/** Run as sent by the server: metadata plus [seq, start, end, size] per fragment. */
export interface RunPublic extends RunMeta {
  frags: [number, number, number, number][];
}

const fragKey = (run: number, seq: number) => `${run}:${seq}`;

/** Fragment bytes kept in memory, with a running total. */
export class ByteCache {
  private readonly items = new Map<string, Uint8Array>();
  bytes = 0;

  get(run: number, seq: number): Uint8Array | undefined {
    return this.items.get(fragKey(run, seq));
  }

  has(run: number, seq: number): boolean {
    return this.items.has(fragKey(run, seq));
  }

  put(run: number, seq: number, data: Uint8Array): void {
    this.delete(run, seq);
    this.items.set(fragKey(run, seq), data);
    this.bytes += data.length;
  }

  delete(run: number, seq: number): void {
    const key = fragKey(run, seq);
    const data = this.items.get(key);
    if (data) {
      this.bytes -= data.length;
      this.items.delete(key);
    }
  }

  clear(): void {
    this.items.clear();
    this.bytes = 0;
  }
}

async function fetchBytes(url: string): Promise<Uint8Array> {
  const resp = await fetch(url);
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  return new Uint8Array(await resp.arrayBuffer());
}

export function initUrl(mediaId: string, run: number): string {
  return `/api/media/${encodeURIComponent(mediaId)}/runs/${run}/init`;
}

export function fragUrl(mediaId: string, run: number, seq: number): string {
  return `/api/media/${encodeURIComponent(mediaId)}/runs/${run}/frags/${seq}`;
}

/** The compressed stream as stored on the server; what viewers play. */
export class RemoteSource implements FragSource {
  readonly index = new FragIndex();
  private readonly inits = new Map<number, Promise<Uint8Array>>();

  constructor(readonly mediaId: string) {}

  applySnapshot(runs: RunPublic[]): void {
    for (const run of runs) {
      this.addRun(run);
      for (const frag of run.frags) this.addFrag(run.id, frag);
    }
  }

  /** Makes the index match a full snapshot from the server (after a reconnect things may be gone). */
  sync(runs: RunPublic[]): void {
    const present = new Set<string>();
    for (const run of runs) for (const frag of run.frags) present.add(fragKey(run.id, frag[0]));
    this.index.removeWhere((frag) => !present.has(fragKey(frag.run, frag.seq)));
    this.applySnapshot(runs);
  }

  addRun(run: RunMeta): void {
    this.index.addRun({ id: run.id, start: run.start, mime: run.mime, label: run.label, floor: run.floor });
  }

  addFrag(run: number, [seq, start, end, size]: [number, number, number, number]): void {
    this.index.addFrag({ run, seq, start, end, size });
  }

  drop(frags: [number, number][]): void {
    for (const [run, seq] of frags) this.index.removeFrag(run, seq);
  }

  init(run: number): Promise<Uint8Array> {
    let pending = this.inits.get(run);
    if (!pending) {
      pending = fetchBytes(initUrl(this.mediaId, run));
      pending.catch(() => this.inits.delete(run));
      this.inits.set(run, pending);
    }
    return pending;
  }

  data(frag: FragMeta): Promise<Uint8Array> {
    return fetchBytes(fragUrl(this.mediaId, frag.run, frag.seq));
  }

  want(): void {
    /* The host encodes around the room position on its own. */
  }
}

export { fetchBytes };
