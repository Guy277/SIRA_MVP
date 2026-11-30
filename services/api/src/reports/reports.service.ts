import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from "@nestjs/common";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { cleanJpeg, MAX_PHOTOS_PER_REPORT } from "./report-photos";

export type ReportType = "accident" | "traffic" | "flood" | "works" | "blocked" | "road_damage" | "breakdown" | "transport" | "other";
export type ReportSeverity = "low" | "medium" | "high";
// Cahier des charges §12.3 : SIGNALÉ → CONFIRMÉ → FIABLE → EXPIRÉ / RÉSOLU
export type ReportStatus = "reported" | "confirmed" | "reliable" | "expired" | "resolved";

export type TrafficReport = {
  id: string;
  type: ReportType;
  title: string;
  description: string | null;
  location: string;
  lat: number;
  lon: number;
  severity: ReportSeverity;
  status: ReportStatus;
  confirmations: number;
  contests: number;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
  // Photos added by the author (GET /reports/:id/photos/:index, index from 0).
  photos: number;
};

export type CreateReportInput = {
  type?: unknown; lat?: unknown; lon?: unknown; location?: unknown;
  description?: unknown; severity?: unknown;
};

type ImpactLeg = { mode?: unknown; geometry?: unknown };
export type ReportImpact = {
  report: TrafficReport;
  distanceM: number;
  delayMinutes: number;
  blocking: boolean;
  legIndex: number;
};

// Delays are MVP priors, surfaced as estimates. Blocking events make the
// affected segment impassable instead of only slowing it down.
const REPORT_TYPES: Record<ReportType, { title: string; ttlMinutes: number; delayMinutes: number; blocking: boolean; affectsWalking: boolean; severity: ReportSeverity }> = {
  accident: { title: "Accident", ttlMinutes: 90, delayMinutes: 15, blocking: false, affectsWalking: false, severity: "high" },
  traffic: { title: "Embouteillage", ttlMinutes: 45, delayMinutes: 10, blocking: false, affectsWalking: false, severity: "medium" },
  flood: { title: "Route inondée", ttlMinutes: 240, delayMinutes: 25, blocking: true, affectsWalking: true, severity: "high" },
  works: { title: "Travaux", ttlMinutes: 7 * 24 * 60, delayMinutes: 8, blocking: false, affectsWalking: false, severity: "medium" },
  blocked: { title: "Route bloquée", ttlMinutes: 360, delayMinutes: 0, blocking: true, affectsWalking: true, severity: "high" },
  road_damage: { title: "Route dégradée", ttlMinutes: 3 * 24 * 60, delayMinutes: 6, blocking: false, affectsWalking: false, severity: "medium" },
  breakdown: { title: "Véhicule en panne", ttlMinutes: 60, delayMinutes: 8, blocking: false, affectsWalking: false, severity: "medium" },
  transport: { title: "Problème de transport", ttlMinutes: 60, delayMinutes: 12, blocking: false, affectsWalking: false, severity: "medium" },
  other: { title: "Autre événement", ttlMinutes: 60, delayMinutes: 5, blocking: false, affectsWalking: false, severity: "low" },
};
const SEVERITY_FACTOR: Record<ReportSeverity, number> = { low: 0.5, medium: 1, high: 1.5 };
const ACTIVE_STATUSES: ReportStatus[] = ["reported", "confirmed", "reliable"];
// Only events confirmed by at least one other user may change a journey.
const ACTIONABLE_STATUSES: ReportStatus[] = ["confirmed", "reliable"];
const GRAND_ABIDJAN_BOUNDS = { minLat: 5.1, maxLat: 5.65, minLon: -4.35, maxLon: -3.7 };
const IMPACT_RADIUS_M = 150;
const MAX_REPORTS = 500;

const isReportType = (value: unknown): value is ReportType => typeof value === "string" && value in REPORT_TYPES;
const isSeverity = (value: unknown): value is ReportSeverity => value === "low" || value === "medium" || value === "high";

const distanceToSegmentM = (point: [number, number], a: [number, number], b: [number, number]) => {
  // Equirectangular projection is accurate enough at city scale.
  const metersPerDegLat = 111_320;
  const metersPerDegLon = 111_320 * Math.cos(point[1] * Math.PI / 180);
  const ax = (a[0] - point[0]) * metersPerDegLon; const ay = (a[1] - point[1]) * metersPerDegLat;
  const bx = (b[0] - point[0]) * metersPerDegLon; const by = (b[1] - point[1]) * metersPerDegLat;
  const dx = bx - ax; const dy = by - ay;
  const lengthSquared = dx * dx + dy * dy;
  const t = lengthSquared === 0 ? 0 : Math.max(0, Math.min(1, -(ax * dx + ay * dy) / lengthSquared));
  return Math.hypot(ax + t * dx, ay + t * dy);
};

export const distanceToLineM = (point: [number, number], line: [number, number][]) => {
  if (line.length === 1) return distanceToSegmentM(point, line[0], line[0]);
  let best = Number.POSITIVE_INFINITY;
  for (let index = 1; index < line.length; index += 1) best = Math.min(best, distanceToSegmentM(point, line[index - 1], line[index]));
  return best;
};

const toCoordinates = (value: unknown): [number, number][] => Array.isArray(value)
  ? value.filter((item): item is [number, number] => Array.isArray(item) && item.length >= 2 && Number.isFinite(item[0]) && Number.isFinite(item[1]))
  : [];

// Where reports survive a restart of the API. SIRA_REPORTS_FILE overrides it; "memoire" keeps them in memory only.
// Locally: services/api/runtime/reports.json (outside Git). In the container: /app/runtime, a volume (infra/compose.yaml).
export function reportsFile(env: Record<string, string | undefined> = process.env): string | null {
  const configured = env.SIRA_REPORTS_FILE?.trim();
  if (configured === "memoire") return null;
  return configured || resolve(__dirname, "..", "..", "runtime", "reports.json");
}

// authors: who sent each report (only they may add photos to it). Absent in files written before photos.
type StoredReports = { version: 1; reports: TrafficReport[]; voters: Record<string, string[]>; authors?: Record<string, string> };

@Injectable()
export class ReportsService {
  private readonly logger = new Logger("Signalements");
  private readonly reports: TrafficReport[] = [];
  private readonly voters = new Map<string, Set<string>>();
  private readonly authors = new Map<string, string>();
  // Without a file (tests), photos stay in memory too.
  private readonly photosInMemory = new Map<string, Buffer[]>();

  // No file (tests, SIRA_REPORTS_FILE=memoire): reports live in memory only, as before.
  constructor(private readonly file: string | null = null) {
    if (file) this.load(file);
  }

  list() {
    return this.reports.map((report) => this.refresh(report)).filter((report) => ACTIVE_STATUSES.includes(report.status)).slice(0, 100);
  }

  // travellerId: the signed-in account (reports.controller.ts), never a value chosen by the caller.
  add(input: CreateReportInput, travellerId: string) {
    if (!isReportType(input.type)) throw new BadRequestException("Type de signalement inconnu.");
    const lat = Number(input.lat); const lon = Number(input.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || lat < GRAND_ABIDJAN_BOUNDS.minLat || lat > GRAND_ABIDJAN_BOUNDS.maxLat || lon < GRAND_ABIDJAN_BOUNDS.minLon || lon > GRAND_ABIDJAN_BOUNDS.maxLon) {
      throw new BadRequestException("La position du signalement doit se trouver dans le Grand Abidjan.");
    }
    const description = typeof input.description === "string" && input.description.trim() ? input.description.trim().slice(0, 280) : null;
    const location = typeof input.location === "string" && input.location.trim() ? input.location.trim().slice(0, 120) : `${lat.toFixed(4)}, ${lon.toFixed(4)}`;
    const meta = REPORT_TYPES[input.type];
    const now = new Date();
    const report: TrafficReport = {
      id: crypto.randomUUID(), type: input.type, title: meta.title, description, location, lat, lon,
      severity: isSeverity(input.severity) ? input.severity : meta.severity,
      status: "reported", confirmations: 0, contests: 0,
      createdAt: now.toISOString(), updatedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + meta.ttlMinutes * 60_000).toISOString(),
      photos: 0,
    };
    this.reports.unshift(report);
    // The author cannot confirm their own report.
    this.voters.set(report.id, new Set([travellerId]));
    this.authors.set(report.id, travellerId);
    if (this.reports.length > MAX_REPORTS) this.forget(this.reports.pop()!.id);
    this.save();
    return report;
  }

  // A photo of the event, by the report's author only, while the report is still running.
  addPhoto(id: string, travellerId: string, image: unknown) {
    const report = this.reports.find((item) => item.id === id);
    if (!report || !ACTIVE_STATUSES.includes(this.refresh(report).status)) throw new NotFoundException("Signalement introuvable ou expiré.");
    if (this.authors.get(id) !== travellerId) throw new ForbiddenException("Seul l'auteur du signalement peut y ajouter des photos.");
    if ((report.photos ?? 0) >= MAX_PHOTOS_PER_REPORT) throw new BadRequestException(`${MAX_PHOTOS_PER_REPORT} photos au plus par signalement.`);
    const jpeg = cleanJpeg(image);
    const index = report.photos ?? 0;
    const folder = this.photoFolder();
    if (folder) {
      try {
        mkdirSync(folder, { recursive: true });
        writeFileSync(join(folder, `${id}-${index}.jpg`), jpeg);
      } catch (error) {
        this.logger.error(`Photo non enregistrée dans ${folder} : ${(error as Error).message}`);
        throw new BadRequestException("Photo non enregistrée. Réessaie dans un instant.");
      }
    } else {
      this.photosInMemory.set(id, [...(this.photosInMemory.get(id) ?? []), jpeg]);
    }
    report.photos = index + 1;
    report.updatedAt = new Date().toISOString();
    this.save();
    return report;
  }

  photo(id: string, index: number): Buffer {
    const report = this.reports.find((item) => item.id === id);
    if (!report || !ACTIVE_STATUSES.includes(this.refresh(report).status) || !Number.isInteger(index) || index < 0 || index >= (report.photos ?? 0)) {
      throw new NotFoundException("Photo introuvable.");
    }
    const folder = this.photoFolder();
    if (!folder) return this.photosInMemory.get(id)![index];
    try {
      return readFileSync(join(folder, `${id}-${index}.jpg`));
    } catch {
      throw new NotFoundException("Photo introuvable.");
    }
  }

  private photoFolder() {
    return this.file ? join(dirname(this.file), "report-photos") : null;
  }

  // A report pushed out of the list: its votes, author and photos go with it.
  private forget(id: string) {
    this.voters.delete(id);
    this.authors.delete(id);
    this.deletePhotos(id);
  }

  private deletePhotos(id: string) {
    this.photosInMemory.delete(id);
    const folder = this.photoFolder();
    if (!folder) return;
    for (let index = 0; index < MAX_PHOTOS_PER_REPORT; index += 1) {
      const path = join(folder, `${id}-${index}.jpg`);
      try { if (existsSync(path)) rmSync(path); } catch { /* retentée au prochain enregistrement */ }
    }
  }

  vote(id: string, travellerId: string, kind: "confirm" | "contest") {
    const report = this.reports.find((item) => item.id === id);
    if (!report || !ACTIVE_STATUSES.includes(this.refresh(report).status)) throw new NotFoundException("Signalement introuvable ou expiré.");
    const voters = this.voters.get(id) ?? new Set<string>();
    if (voters.has(travellerId)) throw new BadRequestException("Tu as déjà donné ton avis sur ce signalement.");
    voters.add(travellerId); this.voters.set(id, voters);
    const now = Date.now();
    if (kind === "confirm") {
      report.confirmations += 1;
      // A fresh confirmation keeps the event alive for at least half its lifetime.
      const extended = now + REPORT_TYPES[report.type].ttlMinutes * 30_000;
      if (extended > Date.parse(report.expiresAt)) report.expiresAt = new Date(extended).toISOString();
    } else {
      report.contests += 1;
    }
    report.updatedAt = new Date(now).toISOString();
    this.refresh(report);
    this.save();
    return report;
  }

  // ---- persistence: one small JSON file (≤ 500 reports), rewritten whole at each change ----

  private load(file: string) {
    let stored: Partial<StoredReports>;
    try {
      stored = JSON.parse(readFileSync(file, "utf-8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        this.logger.warn(`Fichier des signalements illisible (${file}), on repart de zéro : ${(error as Error).message}`);
      }
      return;
    }
    const valid = (Array.isArray(stored.reports) ? stored.reports : []).filter((report): report is TrafficReport =>
      !!report && typeof report.id === "string" && isReportType(report.type) && Number.isFinite(report.lat) && Number.isFinite(report.lon)
      && typeof report.expiresAt === "string" && !Number.isNaN(Date.parse(report.expiresAt)));
    for (const report of valid.slice(0, MAX_REPORTS)) {
      report.photos = Number.isInteger(report.photos) && report.photos > 0 ? Math.min(report.photos, MAX_PHOTOS_PER_REPORT) : 0;
      this.reports.push(report);
      const authorId = stored.authors?.[report.id];
      if (typeof authorId === "string") this.authors.set(report.id, authorId);
      const voters = stored.voters?.[report.id];
      this.voters.set(report.id, new Set(Array.isArray(voters) ? voters.filter((id) => typeof id === "string") : []));
    }
    const active = this.list().length;
    this.logger.log(`${this.reports.length} signalement(s) repris de ${file}, dont ${active} en cours.`);
  }

  private save() {
    // Photos are kept only while the event runs: once it has expired or is resolved, they are erased.
    for (const report of this.reports) {
      if (report.photos > 0 && !ACTIVE_STATUSES.includes(this.refresh(report).status)) {
        this.deletePhotos(report.id);
        report.photos = 0;
      }
    }
    if (!this.file) return;
    // Expired and resolved reports are kept until MAX_REPORTS pushes them out, so a vote on them still says why.
    const stored: StoredReports = {
      version: 1,
      reports: this.reports,
      voters: Object.fromEntries([...this.voters].map(([id, voters]) => [id, [...voters]])),
      authors: Object.fromEntries(this.authors),
    };
    const temporary = `${this.file}.${process.pid}.tmp`;
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      writeFileSync(temporary, JSON.stringify(stored), "utf-8");
      renameSync(temporary, this.file); // all or nothing: a crash never leaves half a file
    } catch (error) {
      this.logger.error(`Signalements non enregistrés dans ${this.file} : ${(error as Error).message}`);
    }
  }

  impact(legs: ImpactLeg[]) {
    const actionable = this.list().filter((report) => ACTIONABLE_STATUSES.includes(report.status));
    const pending = this.list().filter((report) => report.status === "reported");
    const match = (candidates: TrafficReport[]) => {
      const impacts: ReportImpact[] = [];
      for (const report of candidates) {
        const meta = REPORT_TYPES[report.type];
        let nearest: { distanceM: number; legIndex: number } | null = null;
        legs.forEach((leg, legIndex) => {
          if (leg.mode === "wait") return;
          if (!meta.affectsWalking && (leg.mode === "walk" || leg.mode === "transfer")) return;
          const geometry = toCoordinates(leg.geometry);
          if (!geometry.length) return;
          const distanceM = distanceToLineM([report.lon, report.lat], geometry);
          if (distanceM <= IMPACT_RADIUS_M && (!nearest || distanceM < nearest.distanceM)) nearest = { distanceM, legIndex };
        });
        if (!nearest) continue;
        const { distanceM, legIndex } = nearest;
        impacts.push({ report, distanceM: Math.round(distanceM), legIndex, blocking: meta.blocking, delayMinutes: Math.round(meta.delayMinutes * SEVERITY_FACTOR[report.severity]) });
      }
      return impacts.sort((left, right) => left.legIndex - right.legIndex);
    };
    const affected = match(actionable);
    return {
      affected,
      unconfirmed: match(pending),
      delayMinutes: affected.reduce((sum, item) => sum + item.delayMinutes, 0),
      blocking: affected.some((item) => item.blocking),
      requiresReroute: affected.length > 0,
      radiusM: IMPACT_RADIUS_M,
      method: "community_reports_mode_delay_prior",
    };
  }

  private refresh(report: TrafficReport) {
    if (report.status === "expired" || report.status === "resolved") return report;
    const net = report.confirmations - report.contests;
    if (Date.now() >= Date.parse(report.expiresAt)) report.status = "expired";
    else if (report.contests >= report.confirmations + 2) report.status = "resolved";
    else if (net >= 2) report.status = "reliable";
    else if (net >= 1) report.status = "confirmed";
    else report.status = "reported";
    return report;
  }
}
