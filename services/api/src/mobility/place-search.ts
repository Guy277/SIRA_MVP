import type { PhotonClient, PhotonFeature } from "./photon";
import { likeness, normalizePlace, type PlaceDirectory, type PlaceMatch } from "./place-directory";
import { distanceM } from "../lieux/texte";

// Same shape as Photon's answers (GeoJSON), which the app already reads; « sira_approximate » marks a place found
// despite a spelling mistake, to be confirmed by the traveller.
export type PlaceFeature = { type: "Feature"; geometry: { type: "Point"; coordinates: [number, number] }; properties: Record<string, string | boolean> };

const LIMIT = 6;
// Enough sure answers of our own: the outside service is not asked.
const ENOUGH = 3;
const MIN_OUTSIDE_LENGTH = 4;
const DOUBLE_M = 500;
const KIND_LABEL: Record<string, string> = { commune: "Commune", quartier: "Quartier", stop: "Arrêt" };

// Where an outside place goes among ours (same scale as PlaceDirectory scores).
const OUTSIDE_EXACT = 99;
const OUTSIDE_SURE = 78;
const OUTSIDE_CLOSE = 60;

const fromDirectory = (match: PlaceMatch): PlaceFeature => ({
  type: "Feature",
  geometry: { type: "Point", coordinates: [match.lon, match.lat] },
  properties: {
    name: match.title,
    // « Gonzagueville · Port-Bouët », « Grand-Bassam · Commune ».
    district: match.commune && match.commune !== match.title ? match.commune : KIND_LABEL[match.kind] ?? "Abidjan",
    sira_source: "annuaire",
    sira_approximate: match.approximate,
  },
});

// Photon answers something even when nothing matches (« bergerville » gave « Abidjan »): the name or the street must
// hold one of the words typed, give or take a letter.
function outsideMatch(query: string, feature: PhotonFeature): "sure" | "close" | null {
  const typed = normalizePlace(query).split(" ").filter((word) => word.length >= 3);
  const { name = "", street = "", district = "", city = "" } = feature.properties;
  const own = normalizePlace(`${name} ${street}`).split(" ").filter(Boolean);
  const area = normalizePlace(`${district} ${city}`).split(" ").filter(Boolean);
  if (!typed.length || !own.length) return null;
  const inOwn = typed.filter((word) => own.some((other) => other.startsWith(word)));
  if (inOwn.length && typed.every((word) => inOwn.includes(word) || area.some((other) => other.startsWith(word)))) return "sure";
  return typed.some((word) => own.some((other) => likeness(word, other.slice(0, Math.max(word.length, 4))) >= 0.8)) ? "close" : null;
}

export async function searchPlaces(query: string, directory: PlaceDirectory, photon: Pick<PhotonClient, "search">) {
  const own = directory.search(query, LIMIT);
  const sure = own.filter((match) => !match.approximate);
  const ranked = own.map((match) => ({ rank: match.score, feature: fromDirectory(match) }));
  if (sure.length < ENOUGH && normalizePlace(query).length >= MIN_OUTSIDE_LENGTH) {
    for (const feature of (await photon.search(query.trim())) ?? []) {
      const match = outsideMatch(query, feature);
      const [lon, lat] = feature.geometry.coordinates;
      const name = feature.properties.name || feature.properties.street;
      if (!match || !name) continue;
      const double = ranked.some(({ feature: other }) => normalizePlace(String(other.properties.name)) === normalizePlace(name)
        && distanceM({ lat, lon }, { lat: other.geometry.coordinates[1], lon: other.geometry.coordinates[0] }) <= DOUBLE_M);
      if (double) continue;
      ranked.push({
        rank: normalizePlace(name) === normalizePlace(query) ? OUTSIDE_EXACT : match === "sure" ? OUTSIDE_SURE : OUTSIDE_CLOSE,
        feature: { type: "Feature", geometry: { type: "Point", coordinates: [lon, lat] }, properties: { ...feature.properties, name, sira_source: "photon", sira_approximate: match === "close" } },
      });
    }
    ranked.sort((a, b) => b.rank - a.rank); // equal ranks keep their order: ours first
  }
  return { type: "FeatureCollection" as const, features: ranked.slice(0, LIMIT).map(({ feature }) => feature) };
}
