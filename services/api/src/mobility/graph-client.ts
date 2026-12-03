import { availableParallelism } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import type { AvoidArea, NetworkJourney } from "./transport-graph";
import type { GraphRouteMessage } from "./graph-worker";

type RouteOptions = Omit<GraphRouteMessage["options"], "serviceDate"> & { serviceDate: Date };

// Main-thread side of graph-worker: one worker, requests matched by id.
export class GraphWorkerClient {
  stats: Record<string, unknown> = {};
  private readonly worker: Worker;
  // Stopped by an error: it will never answer again (the pool starts another one).
  failed?: Error;
  private readonly pending = new Map<number, { resolve: (value: NetworkJourney | null) => void; reject: (error: Error) => void }>();
  private nextId = 1;

  constructor(datasetPath: string, warmRadiusKm: number) {
    this.worker = new Worker(join(__dirname, "graph-worker.js"), { workerData: { datasetPath, warmRadiusKm } });
    // The HTTP server keeps the process alive; the worker alone must not.
    this.worker.unref();
    this.worker.on("message", (message: { id?: number; result?: NetworkJourney | null; error?: string; stats?: Record<string, unknown> }) => {
      if (message.stats) this.stats = message.stats;
      const task = message.id === undefined ? undefined : this.pending.get(message.id);
      if (!task) return;
      this.pending.delete(message.id!);
      if (message.error) task.reject(new Error(message.error));
      else task.resolve(message.result ?? null);
    });
    const fail = (error: Error) => {
      this.failed ??= error;
      for (const task of this.pending.values()) task.reject(error);
      this.pending.clear();
    };
    this.worker.on("error", fail);
    this.worker.on("exit", (code) => fail(new Error(`Le calcul d'itinéraires s'est arrêté (code ${code}).`)));
  }

  get waiting() { return this.pending.size; }

  close() {
    return this.worker.terminate();
  }

  async route(origin: { lat: number; lon: number }, destination: { lat: number; lon: number }, strategy: GraphRouteMessage["strategy"], options: RouteOptions & { avoidAreas?: AvoidArea[] }) {
    if (this.failed) throw this.failed;
    const id = this.nextId++;
    // Counted at once (waiting); the messages sent before the worker is ready wait for it.
    return new Promise<NetworkJourney | null>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ id, origin, destination, strategy, options: { ...options, serviceDate: options.serviceDate.toISOString() } } satisfies GraphRouteMessage);
    });
  }
}

// One worker per processor, two at most (each keeps its own graph, about 100 MB): when many people ask at once, each
// search goes to the worker with the fewest waiting.
export class GraphWorkerPool {
  private readonly workers: GraphWorkerClient[];
  private readonly start: () => GraphWorkerClient;

  constructor(datasetPath: string, warmRadiusKm: number, size = Math.min(2, availableParallelism())) {
    this.start = () => new GraphWorkerClient(datasetPath, warmRadiusKm);
    this.workers = Array.from({ length: Math.max(1, size) }, this.start);
  }

  get stats() { return this.workers[0].stats; }

  route(...args: Parameters<GraphWorkerClient["route"]>) {
    this.workers.forEach((worker, index) => { if (worker.failed) this.workers[index] = this.start(); });
    return this.workers.reduce((least, worker) => worker.waiting < least.waiting ? worker : least).route(...args);
  }

  close() { return Promise.all(this.workers.map((worker) => worker.close())); }
}
