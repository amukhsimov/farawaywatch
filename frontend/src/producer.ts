import type { FileInfo, FragMeta, FromWorker, RunMeta, StartOptions, ToWorker } from "./types";

export interface ProducerEvents {
  onRun(run: RunMeta, init: Uint8Array): void;
  /** `workMs` is the total time the worker has spent producing in this run. */
  onFrag(frag: FragMeta, data: Uint8Array, workMs: number): void;
  onEnd(run: number): void;
  onError(run: number, message: string): void;
}

/** Main-thread handle of one producer worker (see producer.worker.ts). */
export class Producer {
  private readonly worker: Worker;
  private opening: { resolve: (info: FileInfo) => void; reject: (err: Error) => void } | null = null;
  events: ProducerEvents | null = null;

  constructor() {
    this.worker = new Worker(new URL("./producer.worker.ts", import.meta.url), { type: "module" });
    this.worker.onmessage = (event: MessageEvent<FromWorker>) => this.onMessage(event.data);
    this.worker.onerror = (event) => {
      const error = new Error(event.message || "Сбой фонового обработчика видео");
      this.opening?.reject(error);
      this.opening = null;
      this.events?.onError(-1, error.message);
    };
  }

  open(file: File): Promise<FileInfo> {
    return new Promise((resolve, reject) => {
      this.opening = { resolve, reject };
      this.post({ type: "open", file });
    });
  }

  start(options: StartOptions): void {
    this.post({ type: "start", ...options });
  }

  setLimit(run: number, limit: number): void {
    this.post({ type: "limit", run, limit });
  }

  stop(): void {
    this.post({ type: "stop" });
  }

  destroy(): void {
    this.events = null;
    this.worker.terminate();
  }

  private post(message: ToWorker): void {
    this.worker.postMessage(message);
  }

  private onMessage(msg: FromWorker): void {
    switch (msg.type) {
      case "info":
        this.opening?.resolve(msg.info);
        this.opening = null;
        break;
      case "open-error":
        this.opening?.reject(new Error(msg.message));
        this.opening = null;
        break;
      case "run":
        this.events?.onRun(msg.run, new Uint8Array(msg.init));
        break;
      case "frag":
        this.events?.onFrag(msg.frag, new Uint8Array(msg.data), msg.workMs);
        break;
      case "end":
        this.events?.onEnd(msg.run);
        break;
      case "error":
        this.events?.onError(msg.run, msg.message);
        break;
    }
  }
}
