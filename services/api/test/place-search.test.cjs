const test = require("node:test");
const assert = require("node:assert/strict");

const { PlaceDirectory, likeness } = require("../dist/mobility/place-directory.js");
const { PhotonClient } = require("../dist/mobility/photon.js");
const { searchPlaces } = require("../dist/mobility/place-search.js");

// Extrait de l'annuaire réel (mêmes champs que gazetteer_v0.4.json et lieux_complements.json).
const place = (place_id, canonical, kind, commune, lat, lon, aliases = []) => ({ place_id, canonical, kind, commune, lat, lon, aliases });
const VOICE = [
  place("1", "Bingerville", "commune", "Bingerville", 5.3524, -3.8767, ["binger"]),
  place("2", "Cocody", "commune", "Cocody", 5.3357, -4.0008),
  place("3", "Gonzagueville", "quartier", "Port-Bouët", 5.2408, -3.9006, ["gonzague"]),
  place("4", "Terminus Gonzagueville", "stop", "Port-Bouët", 5.2403, -3.9006),
  place("5", "Belleville", "stop", "Port-Bouët", 5.2583, -3.9157),
  place("6", "Gare de Bassam", "stop", "Treichville", 5.2993, -4.0028),
  place("7", "Zone 4a", "quartier", "Marcory", 5.29, -3.98),
  place("8", "Zone 4", "quartier", "Marcory", null, null),
  place("9", "Saint Jean (Cocody)", "quartier", "Cocody", 5.34, -3.99),
  place("10", "Siporex", "quartier", "Yopougon", 5.35, -4.07),
];
const COMPLEMENTS = {
  ajouts: [place("C1", "Grand-Bassam", "commune", "Grand-Bassam", 5.2129, -3.7432, ["grand bassam"])],
  coordonnees: { 8: { lat: 5.29194, lon: -3.98127 } },
};
const LIEUX = [
  ...Array.from({ length: 5 }, (_, i) => ({ nom: "Garbadrome", commune: "Cocody", lat: 5.3 + i / 100, lon: -4 })),
  { nom: "Pharmacie Sainte-Thérèse", commune: "Cocody", lat: 5.33, lon: -4 },
];
const directory = new PlaceDirectory(VOICE, COMPLEMENTS, LIEUX);
const first = (query) => directory.search(query)[0];
const silent = { search: async () => null };

test("annuaire : début de mot, accents et variantes", () => {
  for (const [query, title] of [["gon", "Gonzagueville"], ["GONZAGUE", "Gonzagueville"], ["bassam", "Grand-Bassam"], ["grand bassam", "Grand-Bassam"],
    ["binger", "Bingerville"], ["cocody st jean", "Saint Jean"], ["pharmacie ste therese", "Pharmacie Sainte-Thérèse"], ["Marcory Zone 4", "Zone 4"]]) {
    assert.equal(first(query)?.title, title, query);
    assert.equal(first(query).approximate, false, query);
  }
});

test("annuaire : une faute retrouve le lieu, signalé comme approché", () => {
  for (const [query, title] of [["gonzaque", "Gonzagueville"], ["basam", "Grand-Bassam"], ["bergerville", "Bingerville"], ["cocodi", "Cocody"], ["Yopougon Sipores", "Siporex"]]) {
    assert.equal(first(query)?.title, title, query);
    assert.equal(first(query).approximate, true, query);
  }
});

test("annuaire : rien d'inventé, ni doublon d'arrêt, ni nom porté par trop de lieux", () => {
  for (const query of ["zzzqq", "yamoussoukro", "", "de la", "garbadrome"]) assert.deepEqual(directory.search(query), [], query);
  assert.equal(directory.search("gonzagueville").length, 1);
  assert.equal(directory.nearest(5.2405, -3.9006, 300).title, "Terminus Gonzagueville");
  assert.equal(directory.nearest(5.5, -4.3, 300), null);
  assert.equal(likeness("abc", "abc"), 1);
});

test("recherche : Photon muet, l'annuaire répond seul", async () => {
  const { features } = await searchPlaces("gonzaque", directory, silent);
  assert.equal(features[0].properties.name, "Gonzagueville");
  assert.equal(features[0].properties.district, "Port-Bouët");
  assert.equal(features[0].properties.sira_approximate, true);
  assert.deepEqual(features[0].geometry.coordinates, [-3.9006, 5.2408]);
  assert.deepEqual((await searchPlaces("zzzqq", directory, silent)).features, []);
});

test("recherche : Photon complète, sans ses réponses hors sujet ni les doublons", async () => {
  const feature = (name, lon, lat, more = {}) => ({ geometry: { type: "Point", coordinates: [lon, lat] }, properties: { name, city: "Abidjan", ...more } });
  const photon = { search: async () => [feature("Abidjan", -4.0161, 5.3204), feature("Rue des Jardins", -3.99, 5.36, { district: "Cocody" })] };
  const street = await searchPlaces("rue des jardins", directory, photon);
  assert.deepEqual(street.features.map((item) => item.properties.name), ["Rue des Jardins"]);
  assert.deepEqual((await searchPlaces("maison inconnue", directory, photon)).features, []);
  const twin = { search: async () => [feature("Bingerville", -3.877, 5.3525)] };
  assert.equal((await searchPlaces("bingerville", directory, twin)).features.length, 1);
});

test("Photon : réponses gardées en mémoire, pause après un refus", async () => {
  let calls = 0;
  let refused = false;
  const fetcher = async () => {
    calls += 1;
    if (refused) throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
    return { ok: true, json: async () => ({ features: [] }) };
  };
  const photon = new PhotonClient("https://photon.test", fetcher);
  await photon.search("rue des jardins");
  assert.deepEqual(await photon.search("rue des jardins"), []);
  assert.equal(calls, 1);
  refused = true;
  assert.equal(await photon.search("rue princesse"), null);
  assert.equal(await photon.search("rue 12"), null);
  assert.equal(await photon.reverse(5.3, -4), null);
  assert.equal(calls, 2, "plus aucune demande pendant la pause");
  assert.deepEqual(await photon.search("rue des jardins"), [], "la mémoire sert toujours");
});
