import { Logger } from "@nestjs/common";

export type PhotonFeature = { geometry: { type?: string; coordinates: [number, number] }; properties: Record<string, string> };

// Grand Abidjan, Grand-Bassam and Dabou included (west, south, east, north).
const FRAME = "-4.45,5.05,-3.6,5.7";
const TIMEOUT_MS = 3_000;
// Photon is a free public service: refused or down, it is left alone for a while instead of being asked at each letter
// (on 2026-12-02 it stopped accepting the server's connections). A slow answer only pauses it a minute.
const PAUSE_REFUSED_MS = 10 * 60_000;
const PAUSE_SLOW_MS = 60_000;
const MAX_CACHED = 1_000;

// The outside place search (OpenStreetMap), only a complement to SIRA's directory: never throws, null when it did not answer.
export class PhotonClient {
  private readonly logger = new Logger("Photon");
  private readonly cache = new Map<string, PhotonFeature[]>();
  private pausedUntil = 0;

  constructor(private readonly url: string, private readonly fetcher: typeof fetch = (...args) => fetch(...args)) {}

  search(query: string) {
    return this.ask(`/api/?${new URLSearchParams({ q: query, limit: "6", lang: "fr", lon: "-4.0083", lat: "5.3484", bbox: FRAME })}`);
  }

  reverse(lat: number, lon: number) {
    return this.ask(`/reverse?${new URLSearchParams({ lat: String(lat), lon: String(lon), lang: "fr", limit: "10", radius: "0.3" })}`);
  }

  private async ask(path: string): Promise<PhotonFeature[] | null> {
    const cached = this.cache.get(path);
    if (cached) return cached;
    if (Date.now() < this.pausedUntil) return null;
    try {
      const response = await this.fetcher(`${this.url}${path}`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const features = ((await response.json()) as { features?: PhotonFeature[] }).features ?? [];
      if (this.cache.size >= MAX_CACHED) this.cache.delete(this.cache.keys().next().value!);
      this.cache.set(path, features);
      return features;
    } catch (error) {
      const slow = (error as Error).name === "TimeoutError";
      const pause = slow ? PAUSE_SLOW_MS : PAUSE_REFUSED_MS;
      if (Date.now() >= this.pausedUntil) {
        const cause = (error as { cause?: { code?: string } }).cause?.code;
        this.logger.warn(`Recherche extérieure indisponible (${cause ?? (error as Error).message}) : annuaire de SIRA seul pendant ${pause / 60_000} min.`);
      }
      this.pausedUntil = Date.now() + pause;
      return null;
    }
  }
}
