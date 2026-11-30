const test = require("node:test");
const assert = require("node:assert/strict");

const { ReportsService, distanceToLineM } = require("../dist/reports/reports.service.js");
const { TransportGraph } = require("../dist/mobility/transport-graph.js");

const PLATEAU = { lat: 5.3196, lon: -4.0201 };
const author = "author-client-01";
const create = (service, overrides = {}) => service.add({ type: "accident", ...PLATEAU, location: "Plateau", ...overrides }, author);

test("un signalement démarre à l'état SIGNALÉ avec expiration et sévérité par type", () => {
  const report = create(new ReportsService());
  assert.equal(report.status, "reported");
  assert.equal(report.severity, "high");
  assert.equal(report.title, "Accident");
  assert.ok(Date.parse(report.expiresAt) > Date.parse(report.createdAt));
});

test("rejette un type inconnu ou une position hors Grand Abidjan", () => {
  const service = new ReportsService();
  assert.throws(() => create(service, { type: "meteor" }), /Type de signalement/);
  assert.throws(() => create(service, { lat: 48.85, lon: 2.35 }), /Grand Abidjan/);
});

test("cycle SIGNALÉ → CONFIRMÉ → FIABLE par confirmations d'autres utilisateurs", () => {
  const service = new ReportsService();
  const report = create(service);
  assert.equal(service.vote(report.id, "witness-client-1", "confirm").status, "confirmed");
  assert.equal(service.vote(report.id, "witness-client-2", "confirm").status, "reliable");
});

test("l'auteur ne peut pas confirmer son propre signalement et un utilisateur ne vote qu'une fois", () => {
  const service = new ReportsService();
  const report = create(service);
  assert.throws(() => service.vote(report.id, author, "confirm"), /déjà donné/);
  service.vote(report.id, "witness-client-1", "confirm");
  assert.throws(() => service.vote(report.id, "witness-client-1", "contest"), /déjà donné/);
});

test("des contestations majoritaires passent le signalement à RÉSOLU et le retirent de la liste", () => {
  const service = new ReportsService();
  const report = create(service);
  service.vote(report.id, "passer-client-1", "contest");
  assert.equal(service.vote(report.id, "passer-client-2", "contest").status, "resolved");
  assert.equal(service.list().length, 0);
});

test("un signalement expiré disparaît de la liste", () => {
  const service = new ReportsService();
  const report = create(service);
  report.expiresAt = new Date(Date.now() - 1000).toISOString();
  assert.equal(service.list().length, 0);
});

test("distanceToLineM mesure la distance au segment le plus proche", () => {
  const line = [[-4.03, 5.32], [-4.01, 5.32]];
  assert.ok(distanceToLineM([-4.02, 5.32], line) < 1);
  const offset = distanceToLineM([-4.02, 5.321], line);
  assert.ok(offset > 100 && offset < 120, `≈111 m attendus, reçu ${offset}`);
});

test("impact : seul un événement confirmé sur un tronçon motorisé déclenche le recalcul", () => {
  const service = new ReportsService();
  const legs = [
    { mode: "walk", geometry: [[-4.025, 5.3196], [-4.022, 5.3196]] },
    { mode: "sotra", geometry: [[-4.022, 5.3196], [-4.015, 5.3196]] },
  ];
  const report = create(service);
  let impact = service.impact(legs);
  assert.equal(impact.requiresReroute, false);
  assert.equal(impact.unconfirmed.length, 1);

  service.vote(report.id, "witness-client-1", "confirm");
  impact = service.impact(legs);
  assert.equal(impact.requiresReroute, true);
  assert.equal(impact.affected[0].legIndex, 1);
  assert.equal(impact.delayMinutes, 23); // accident 15 min × sévérité haute 1,5
});

test("impact : un accident n'affecte pas la marche, une inondation si", () => {
  const service = new ReportsService();
  const walkOnly = [{ mode: "walk", geometry: [[-4.025, 5.3196], [-4.015, 5.3196]] }];
  const accident = create(service);
  const flood = create(service, { type: "flood" });
  service.vote(accident.id, "witness-client-1", "confirm");
  service.vote(flood.id, "witness-client-1", "confirm");
  const impact = service.impact(walkOnly);
  assert.deepEqual(impact.affected.map((item) => item.report.type), ["flood"]);
  assert.equal(impact.blocking, true);
});

test("le graphe contourne une zone à éviter et échoue si tout est bloqué", () => {
  const feature = (lineId, coordinates) => ({
    properties: { line_id: lineId, name: lineId, operator: "test", network: "test", sira_mode: "SOTRA_BUS", frequency: "10" },
    geometry: { type: "LineString", coordinates },
  });
  const graph = new TransportGraph([
    feature("NORD", [[-4, 5], [-3.99, 5.004], [-3.98, 5]]),
    feature("SUD", [[-4, 5], [-3.99, 4.996], [-3.98, 5]]),
  ]);
  const options = { maxAccessDistanceM: 100, serviceDate: new Date("2026-09-01T12:00:00Z") };
  const avoidNorth = { lat: 5.004, lon: -3.99, radiusM: 150 };
  const avoidSouth = { lat: 4.996, lon: -3.99, radiusM: 150 };
  const route = graph.route({ lon: -4, lat: 5 }, { lon: -3.98, lat: 5 }, "balanced", { ...options, avoidAreas: [avoidNorth] });
  assert.ok(route);
  assert.deepEqual(route.legs.map((leg) => leg.lineId), ["SUD"]);
  assert.equal(graph.route({ lon: -4, lat: 5 }, { lon: -3.98, lat: 5 }, "balanced", { ...options, avoidAreas: [avoidNorth, avoidSouth] }), null);
});

// ---- les signalements survivent à un redémarrage de l'API (reports.service.ts, SIRA_REPORTS_FILE) ----
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { reportsFile } = require("../dist/reports/reports.service.js");
const tempFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "sira-reports-")), "runtime", "reports.json");

test("redémarrage : signalements, votes et statut sont repris du fichier", () => {
  const file = tempFile();
  const before = new ReportsService(file);
  const report = create(before);
  before.vote(report.id, "witness-client-1", "confirm");
  assert.ok(fs.existsSync(file), "le fichier est créé avec son dossier");
  const after = new ReportsService(file); // nouvelle instance = API redémarrée
  const [again] = after.list();
  assert.equal(again.id, report.id);
  assert.equal(again.status, "confirmed");
  // les votants sont repris : ni l'auteur ni le premier témoin ne peuvent revoter
  assert.throws(() => after.vote(report.id, author, "confirm"), /déjà donné/);
  assert.throws(() => after.vote(report.id, "witness-client-1", "confirm"), /déjà donné/);
  assert.equal(after.vote(report.id, "witness-client-2", "confirm").status, "reliable");
  assert.equal(new ReportsService(file).list()[0].status, "reliable");
});

test("redémarrage : un fichier abîmé ou des entrées invalides ne bloquent pas l'API", () => {
  const file = tempFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "{ pas du json");
  const service = new ReportsService(file);
  assert.equal(service.list().length, 0);
  create(service); // et le fichier est réécrit proprement
  assert.equal(JSON.parse(fs.readFileSync(file, "utf-8")).reports.length, 1);
  fs.writeFileSync(file, JSON.stringify({ version: 1, reports: [{ id: "x", type: "meteor" }, null], voters: {} }));
  assert.equal(new ReportsService(file).list().length, 0);
});

test("SIRA_REPORTS_FILE : chemin choisi, ou « memoire » pour ne rien écrire", () => {
  assert.equal(reportsFile({ SIRA_REPORTS_FILE: "/app/runtime/reports.json" }), "/app/runtime/reports.json");
  assert.equal(reportsFile({ SIRA_REPORTS_FILE: "memoire" }), null);
  assert.match(reportsFile({}), /services[\\/]api[\\/]runtime[\\/]reports\.json$/);
  assert.equal(new ReportsService().list().length, 0); // sans fichier : en mémoire, comme avant
});

// ---- photos of a report ----
const { mkdtempSync, readdirSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { cleanJpeg } = require("../dist/reports/report-photos.js");

// A tiny JPEG skeleton: SOI, APP0 (JFIF), APP1 (EXIF with a fake GPS), COM, DQT, then SOS and data, EOI.
const segment = (marker, body) => Buffer.concat([Buffer.from([0xff, marker]), Buffer.from([(body.length + 2) >> 8, (body.length + 2) & 0xff]), body]);
const JPEG = Buffer.concat([
  Buffer.from([0xff, 0xd8]),
  segment(0xe0, Buffer.from("JFIF\0\x01\x01\0\0\x01\0\x01\0\0", "latin1")),
  segment(0xe1, Buffer.from("Exif\0\0GPS 5.3196N 4.0201W", "latin1")),
  segment(0xfe, Buffer.from("pris par Awa", "latin1")),
  segment(0xdb, Buffer.alloc(65, 1)),
  segment(0xda, Buffer.alloc(10, 2)), Buffer.from([0x12, 0x34, 0xff, 0xd9]),
]);

test("une photo JPEG perd ses métadonnées (EXIF, position GPS, commentaire) et garde l'image", () => {
  const cleaned = cleanJpeg(JPEG);
  assert.equal(cleaned.includes(Buffer.from("GPS")), false);
  assert.equal(cleaned.includes(Buffer.from("Awa")), false);
  assert.ok(cleaned.includes(Buffer.from("JFIF")));
  assert.deepEqual(cleaned.subarray(-4), Buffer.from([0x12, 0x34, 0xff, 0xd9]));
  assert.throws(() => cleanJpeg(Buffer.from("\x89PNG....", "latin1")), /JPEG/);
  assert.throws(() => cleanJpeg(undefined), /Photo manquante/);
  assert.throws(() => cleanJpeg(Buffer.alloc(3 * 1024 * 1024 + 1, 0xff)), /trop lourde/);
});

test("seul l'auteur ajoute des photos, 3 au plus, lisibles ensuite", () => {
  const service = new ReportsService();
  const report = create(service);
  assert.equal(report.photos, 0);
  assert.throws(() => service.addPhoto(report.id, "someone-else", JPEG), /Seul l'auteur/);
  for (let index = 0; index < 3; index += 1) assert.equal(service.addPhoto(report.id, author, JPEG).photos, index + 1);
  assert.throws(() => service.addPhoto(report.id, author, JPEG), /3 photos au plus/);
  assert.equal(service.photo(report.id, 2).includes(Buffer.from("GPS")), false);
  assert.throws(() => service.photo(report.id, 3), /introuvable/);
});

test("les photos survivent à un redémarrage et sont effacées quand l'événement expire", () => {
  const folder = mkdtempSync(join(tmpdir(), "sira-photos-"));
  try {
    const file = join(folder, "reports.json");
    const first = new ReportsService(file);
    const report = create(first);
    first.addPhoto(report.id, author, JPEG);
    const again = new ReportsService(file);
    assert.equal(again.list()[0].photos, 1);
    assert.ok(again.photo(report.id, 0).length > 0);
    // The author is remembered across the restart; another report then triggers the clean-up of the expired one.
    again.addPhoto(report.id, author, JPEG);
    again.list()[0].expiresAt = new Date(Date.now() - 1000).toISOString();
    create(again);
    assert.deepEqual(readdirSync(join(folder, "report-photos")), []);
    assert.throws(() => again.photo(report.id, 0), /introuvable/);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
