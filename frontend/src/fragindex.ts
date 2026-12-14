import type { FragMeta, RunMeta } from "./types";

const EPS = 1e-3;

interface RunEntry {
  meta: RunMeta;
  /** Sorted by start time. */
  frags: FragMeta[];
}

/**
 * Which parts of the movie exist as fragments, per run. Used for the stream on
 * the server (viewer), for what the host has encoded, and for the host's local
 * copy of the original.
 */
export class FragIndex {
  private readonly runs = new Map<number, RunEntry>();
  private readonly listeners = new Set<() => void>();
  private notifyQueued = false;

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private changed(): void {
    // Coalesce bursts (a snapshot adds thousands of fragments) into one notification.
    if (this.notifyQueued) return;
    this.notifyQueued = true;
    queueMicrotask(() => {
      this.notifyQueued = false;
      for (const listener of this.listeners) listener();
    });
  }

  run(id: number): RunMeta | null {
    return this.runs.get(id)?.meta ?? null;
  }

  runIds(): number[] {
    return [...this.runs.keys()].sort((a, b) => a - b);
  }

  addRun(meta: RunMeta): void {
    if (this.runs.has(meta.id)) return;
    this.runs.set(meta.id, { meta, frags: [] });
    this.changed();
  }

  addFrag(frag: FragMeta): boolean {
    const entry = this.runs.get(frag.run);
    if (!entry) return false;
    const frags = entry.frags;
    let lo = 0;
    let hi = frags.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (frags[mid].start < frag.start) lo = mid + 1;
      else hi = mid;
    }
    if (frags[lo]?.seq === frag.seq || frags[lo - 1]?.seq === frag.seq) return false;
    frags.splice(lo, 0, frag);
    this.changed();
    return true;
  }

  removeFrag(run: number, seq: number): void {
    const entry = this.runs.get(run);
    if (!entry) return;
    const i = entry.frags.findIndex((f) => f.seq === seq);
    if (i >= 0) {
      entry.frags.splice(i, 1);
      this.changed();
    }
  }

  /** Removes the fragments for which `predicate` is true and returns them. */
  removeWhere(predicate: (frag: FragMeta) => boolean): FragMeta[] {
    const removed: FragMeta[] = [];
    for (const entry of this.runs.values()) {
      const kept: FragMeta[] = [];
      for (const frag of entry.frags) (predicate(frag) ? removed : kept).push(frag);
      entry.frags = kept;
    }
    if (removed.length) this.changed();
    return removed;
  }

  clear(): void {
    this.runs.clear();
    this.changed();
  }

  /**
   * The fragment covering movie time `t`. Where runs overlap the newest wins,
   * and behind a "floor" run (quality change) older runs are not used at all.
   */
  locate(t: number, accept?: (frag: FragMeta) => boolean): FragMeta | null {
    let minRun = -Infinity;
    for (const [id, entry] of this.runs) {
      if (entry.meta.floor && entry.meta.start <= t && id > minRun) minRun = id;
    }
    let best: FragMeta | null = null;
    for (const [id, entry] of this.runs) {
      if (id < minRun || (best && id < best.run)) continue;
      const frags = entry.frags;
      let lo = 0;
      let hi = frags.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (frags[mid].start <= t) lo = mid + 1;
        else hi = mid;
      }
      const frag = frags[lo - 1];
      if (frag && t < frag.end && (!accept || accept(frag))) best = frag;
    }
    return best;
  }

  /** End of the gapless coverage that starts at `t`; `t` itself if nothing covers it. */
  coveredUntil(t: number, accept?: (frag: FragMeta) => boolean): number {
    let x = t;
    for (;;) {
      const frag = this.locate(x + EPS, accept);
      if (!frag || frag.end <= x) return x;
      x = frag.end;
    }
  }

  /** First fragment of a run, if it has arrived. */
  firstFrag(run: number): FragMeta | null {
    return this.runs.get(run)?.frags[0] ?? null;
  }

  /** Every fragment of every run, in no particular order. */
  *all(): Generator<FragMeta> {
    for (const entry of this.runs.values()) yield* entry.frags;
  }

  /** Merged time ranges covered by any accepted fragment, for the progress bar. */
  ranges(accept?: (frag: FragMeta) => boolean): [number, number][] {
    const spans: [number, number][] = [];
    for (const entry of this.runs.values()) {
      for (const frag of entry.frags) {
        if (!accept || accept(frag)) spans.push([frag.start, frag.end]);
      }
    }
    spans.sort((a, b) => a[0] - b[0]);
    const merged: [number, number][] = [];
    for (const span of spans) {
      const last = merged[merged.length - 1];
      if (last && span[0] <= last[1] + 0.05) last[1] = Math.max(last[1], span[1]);
      else merged.push([span[0], span[1]]);
    }
    return merged;
  }
}
