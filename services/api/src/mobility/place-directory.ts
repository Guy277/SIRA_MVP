import { Logger } from "@nestjs/common";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { lieuxFile } from "../lieux/lieux.repository";
import { distanceM, normaliserNom } from "../lieux/texte";

// SIRA's own place directory, searched on this server: no outside service can cut it off. Two sources, both already
// used elsewhere: the voice assistant's directory (communes, districts, stops, with the corrections kept in Git) and
// the everyday places of the map (data/lieux/lieux.json). Nothing is added here.
export type PlaceKind = "commune" | "quartier" | "poi" | "stop" | "landmark_generic" | "lieu";
type Entry = { title: string; kind: PlaceKind; commune: string | null; lat: number; lon: number; names: Name[]; area: string[] };
type Name = { text: string; words: string[]; sound: string; wordSounds: string[] };
// approximate: found despite a spelling mistake; the app never picks such a place without asking.
export type PlaceMatch = { title: string; kind: PlaceKind; commune: string | null; lat: number; lon: number; score: number; approximate: boolean };

// What people look for first: a commune or a district before a stop or a shop of the same name.
const KIND_BONUS: Record<PlaceKind, number> = { commune: 12, quartier: 7, poi: 2, stop: 0, lieu: -4, landmark_generic: -8 };
const EXACT = 100;
const NAME_PREFIX = 90;
const WORDS_PREFIX = 84;
const FUZZY = 84;
// A near miss counts less than the same name well written, but a commune with a letter wrong (« bingervile ») still
// comes before a school whose own name has the mistake.
const FUZZY_MALUS = 8;
// Below this likeness a name is another place, not a spelling mistake (test/place-directory.test.cjs).
const MIN_LIKENESS = 0.78;
const MIN_FUZZY_LENGTH = 4;
// « Restaurant » (385 times), « Orange Money » (247): a name shared by more than 3 places says nothing about which one.
const MAX_NAMESAKES = 3;
const SAME_PLACE_M = 1500;
const SMALL_WORDS = new Set(["de", "du", "des", "la", "le", "les", "d", "l", "et", "a", "au", "aux", "abidjan"]);
const STOP_PREFIX = /^(terminus|gare|arret|arrets) /;

export const normalizePlace = (text: string) => normaliserNom(text).replace(/\bst\b/g, "saint").replace(/\bste\b/g, "sainte");

// Same sound key as the voice assistant (services/voice/app/resolver.py, PHON): « basam » = « bassam ».
const SOUNDS: [RegExp, string][] = [[/dj/g, "j"], [/gb/g, "b"], [/kp/g, "p"], [/ph/g, "f"], [/qu/g, "k"], [/c(?=[eiy])/g, "s"], [/ck/g, "k"], [/c/g, "k"],
  [/x/g, "ks"], [/y/g, "i"], [/eau|au/g, "o"], [/ou/g, "u"], [/ai|ei/g, "e"], [/(er|ez|et)\b/g, "e"], [/h/g, ""], [/w/g, "u"], [/(\w)\1/g, "$1"]];
const soundOf = (text: string) => SOUNDS.reduce((value, [pattern, sound]) => value.replace(pattern, sound), text).replace(/ /g, "");

const toName = (raw: string): Name => {
  const text = normalizePlace(raw);
  const words = text.split(" ").filter(Boolean);
  return { text, words, sound: soundOf(text), wordSounds: words.map(soundOf) };
};

// 1 = same text, 0 = nothing in common: 1 - (letters to change / longest length).
export function likeness(a: string, b: string): number {
  const longest = Math.max(a.length, b.length);
  if (!longest) return 1;
  if (Math.abs(a.length - b.length) / longest > 1 - MIN_LIKENESS) return 0;
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    const row = [i];
    for (let j = 1; j <= b.length; j += 1) row[j] = Math.min(previous[j] + 1, row[j - 1] + 1, previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    previous = row;
  }
  return 1 - previous[b.length] / longest;
}

type VoicePlace = { place_id: string; canonical: string; kind: string; commune?: string | null; lat?: number | null; lon?: number | null; aliases?: string[] };
type Complements = {
  ajouts?: VoicePlace[]; arrets_osm?: VoicePlace[]; coordonnees?: Record<string, { lat: number; lon: number }>;
  alias?: Record<string, string[]>; communes?: Record<string, string>;
};
export type EverydayPlace = { nom: string; commune: string | null; lat: number | null; lon: number | null; statut?: string };

export class PlaceDirectory {
  private readonly entries: Entry[] = [];

  constructor(voicePlaces: VoicePlace[], complements: Complements = {}, everyday: EverydayPlace[] = []) {
    // Same corrections as the voice assistant (resolver.py, apply_complements).
    for (const place of [...voicePlaces, ...(complements.ajouts ?? []), ...(complements.arrets_osm ?? [])]) {
      const point = complements.coordonnees?.[place.place_id] ?? place;
      const aliases = [...(place.aliases ?? []), ...(complements.alias?.[place.place_id] ?? [])];
      const commune = complements.communes?.[place.place_id] ?? place.commune ?? null;
      // « 1er Arrêt (Cocody) »: the commune is written under the name.
      this.add(place.canonical.replace(/\s*\([^)]*\)$/, ""), aliases, (place.kind in KIND_BONUS ? place.kind : "stop") as PlaceKind, commune, point.lat, point.lon);
    }
    const namesakes = new Map<string, number>();
    const key = (place: EverydayPlace) => normalizePlace(place.nom);
    for (const place of everyday) namesakes.set(key(place), (namesakes.get(key(place)) ?? 0) + 1);
    for (const place of everyday) {
      if (place.statut && place.statut !== "valide") continue;
      if (namesakes.get(key(place))! <= MAX_NAMESAKES) this.add(place.nom, [], "lieu", place.commune, place.lat, place.lon);
    }
  }

  get size() { return this.entries.length; }

  private add(title: string, aliases: string[], kind: PlaceKind, commune: string | null, lat?: number | null, lon?: number | null) {
    if (typeof lat !== "number" || typeof lon !== "number") return;
    const texts = new Map([title, ...aliases].map((raw) => { const name = toName(raw); return [name.text, name] as const; }));
    const names = [...texts.values()].filter((name) => name.text.length >= 2);
    if (names.length) this.entries.push({ title, kind, commune, lat, lon, names, area: commune ? normalizePlace(commune).split(" ") : [] });
  }

  search(query: string, limit = 6): PlaceMatch[] {
    const q = toName(query);
    const words = q.words.filter((word) => !SMALL_WORDS.has(word));
    if (q.text.length < 2 || !words.length) return [];
    const found: PlaceMatch[] = [];
    for (const entry of this.entries) {
      const base = Math.max(...entry.names.map((name) => this.sureScore(q, words, name, entry.area)));
      if (base > 0) found.push(this.toMatch(entry, base, false));
    }
    // Spelling mistakes are looked for only when the text as typed leads to almost nothing.
    if (found.length < 3 && q.text.replace(/ /g, "").length >= MIN_FUZZY_LENGTH) {
      const sure = new Set(found.map((match) => `${match.title}|${match.lat}`));
      for (const entry of this.entries) {
        if (sure.has(`${entry.title}|${entry.lat}`)) continue;
        const close = Math.max(...entry.names.map((name) => this.closeness(q, words, name, entry.area)));
        if (close >= MIN_LIKENESS) found.push(this.toMatch(entry, close * FUZZY - FUZZY_MALUS, true));
      }
    }
    found.sort((a, b) => b.score - a.score || a.title.length - b.title.length || a.title.localeCompare(b.title, "fr"));
    return this.withoutDoubles(found, limit);
  }

  // The place whose name begins with the text, or that holds each of its words (a word may be the commune:
  // « samake abobo », « pharmacie cocody »).
  private sureScore(q: Name, words: string[], name: Name, area: string[]) {
    const tail = Math.min(6, Math.max(0, name.text.length - q.text.length) * 0.2);
    if (name.text === q.text) return EXACT;
    if (name.text.startsWith(q.text)) return NAME_PREFIX - tail;
    let inName = 0;
    for (const word of words) {
      if (name.words.some((other) => other.startsWith(word))) inName += 1;
      else if (!area.some((other) => other.startsWith(word))) return 0;
    }
    if (!inName) return 0;
    // « Marcory Zone 4 »: the whole name and its commune, as good as the name alone (before « Zone 4a »).
    const whole = name.words.every((other) => SMALL_WORDS.has(other) || words.includes(other));
    return whole && words.every((word) => name.words.includes(word) || area.includes(word)) ? EXACT - 2 : WORDS_PREFIX - tail;
  }

  // Likeness with the whole name, or with its beginning or one of its words as far as the text goes
  // (« gonzaque » and « gonzague|ville », « basam » and « grand bassam »), by letters or by sound.
  private closeness(q: Name, words: string[], name: Name, area: string[]) {
    let best = Math.max(likeness(q.text, name.text), likeness(q.sound, name.sound));
    if (q.words.length === 1) {
      name.words.forEach((word, index) => {
        if (word.length < q.text.length) return;
        best = Math.max(best, likeness(q.text, word.slice(0, q.text.length)), likeness(q.sound, name.wordSounds[index].slice(0, q.sound.length)));
      });
    }
    // « Yopougon Sipores »: each word is in the name or the commune, give or take a letter.
    if (words.length > 1) {
      let inName = 0;
      let total = 0;
      for (const word of words) {
        const own = Math.max(0, ...name.words.map((other) => likeness(word, other)));
        const near = area.includes(word) ? 1 : 0;
        if (Math.max(own, near) < MIN_LIKENESS) return best;
        if (own >= MIN_LIKENESS) inName += 1;
        total += Math.max(own, near);
      }
      if (inName) best = Math.max(best, total / words.length);
    }
    return best;
  }

  private toMatch(entry: Entry, base: number, approximate: boolean): PlaceMatch {
    const { title, kind, commune, lat, lon } = entry;
    return { title, kind, commune, lat, lon, score: Math.round((base + KIND_BONUS[kind]) * 10) / 10, approximate };
  }

  // « Williamsville » and « Terminus Williamsville » 300 m apart: one line is enough.
  private withoutDoubles(matches: PlaceMatch[], limit: number) {
    const bare = (title: string) => normalizePlace(title).replace(STOP_PREFIX, "");
    const kept: PlaceMatch[] = [];
    for (const match of matches) {
      if (kept.length >= limit) break;
      if (!kept.some((other) => bare(other.title) === bare(match.title) && distanceM(other, match) <= SAME_PLACE_M)) kept.push(match);
    }
    return kept;
  }

  // The named place nearest to a point (the traveller's position when the outside service does not answer).
  nearest(lat: number, lon: number, maxM: number): PlaceMatch | null {
    let best: Entry | null = null;
    let bestM = maxM;
    for (const entry of this.entries) {
      if (entry.kind === "landmark_generic" || entry.kind === "commune" || Math.abs(entry.lat - lat) > 0.01 || Math.abs(entry.lon - lon) > 0.01) continue;
      const distance = distanceM(entry, { lat, lon });
      if (distance <= bestM) { best = entry; bestM = distance; }
    }
    return best ? this.toMatch(best, EXACT, false) : null;
  }
}

// Files: those of the voice service, read where they are (infra/compose.yaml mounts them in the container).
export function loadPlaceDirectory(dataRoot: string, env: Record<string, string | undefined> = process.env): PlaceDirectory {
  const logger = new Logger("Annuaire");
  const services = join(dataRoot, "..", "services");
  const read = <T>(path: string, fallback: T): T => {
    try {
      if (existsSync(path)) return JSON.parse(readFileSync(path, "utf8")) as T;
      logger.warn(`Fichier absent : ${path}`);
    } catch (error) {
      logger.error(`Fichier illisible (${path}) : ${(error as Error).message}`);
    }
    return fallback;
  };
  const directory = new PlaceDirectory(
    read<VoicePlace[]>(env.SIRA_PLACES_FILE || join(services, "models", "voice", "sira_models_v0.4", "gazetteer_v0.4.json"), []),
    read<Complements>(env.SIRA_PLACES_COMPLEMENTS || join(services, "voice", "knowledge", "lieux_complements.json"), {}),
    read<{ lieux?: EverydayPlace[] }>(lieuxFile(), {}).lieux ?? [],
  );
  logger.log(`${directory.size} lieux dans l'annuaire de SIRA.`);
  return directory;
}
