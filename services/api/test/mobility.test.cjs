const test = require("node:test");
const assert = require("node:assert/strict");

const {
  estimateFare,
  estimateRideDuration,
  estimateWait,
  estimateWalkingDuration,
  isServiceOpen,
  parseHeadwayMinutes,
  resolveHeadwayMinutes,
} = require("../dist/mobility/estimators.js");
const { routePedestrian } = require("../dist/mobility/pedestrian-router.js");
const { TransportGraph, searchOf } = require("../dist/mobility/transport-graph.js");
const { classifyTransferDistance } = require("../dist/mobility/walk-config.js");

const baseSegment = (overrides) => ({
  route_id: "r1",
  short_name: "L1",
  long_name: "Ligne Test",
  mode: "SOTRA_BUS",
  operator: "TestOp",
  historical_fare: 500,
  fare_status: "historical",
  data_status: "historical",
  confidence: 0.8,
  from_stop_id: "n1",
  from_stop_name: "A",
  from_stop_code: "A1",
  from_latitude: 5.3202,
  from_longitude: -4.02,
  from_distance_m: 0,
  to_stop_id: "n2",
  to_stop_name: "B",
  to_stop_code: "B1",
  to_latitude: 5.3208,
  to_longitude: -4.0194,
  to_distance_m: 0,
  geometry: { type: "LineString", coordinates: [[-4.02, 5.3202], [-4.0194, 5.3208]] },
  ...overrides,
});

test("normalise les fréquences historiques en minutes", () => {
  assert.equal(parseHeadwayMinutes("00:10"), 10);
  assert.equal(parseHeadwayMinutes("01:00"), 60);
  assert.equal(parseHeadwayMinutes("5"), 5);
  assert.equal(parseHeadwayMinutes("inconnu"), null);
});

test("calcule l'attente h/2 et expose un P90", () => {
  const estimate = estimateWait("sotra", "20");
  assert.equal(estimate.value, 10);
  assert.equal(estimate.p90, 18);
  assert.equal(estimate.method, "historical_published_headway");
  assert.ok(estimate.confidence < 1);
});

test("applique la tranche horaire historique et ferme une ligne hors service", () => {
  const morning = new Date("2026-08-26T06:00:00Z");
  assert.deepEqual(resolveHeadwayMinutes("60", "10 @ (Mo-Su 05:00-07:00); 30 @ (Mo-Su 07:00-20:00)", morning), { headway: 10, method: "historical_timeband_headway" });
  assert.equal(estimateWait("sotra", "60", "10 @ (Mo-Su 05:00-07:00)", morning).value, 5);
  assert.equal(isServiceOpen("Mo-Su 05:00-22:00", morning), true);
  assert.equal(isServiceOpen("Mo-Su 07:00-22:00", morning), false);
});

test("les durées de marche et de transport restent des estimations bornées", () => {
  assert.equal(estimateWalkingDuration(4.5).value, 60);
  assert.equal(estimateRideDuration("sotra", 18).value, 60);
  const fare = estimateFare("gbaka", 10);
  assert.equal(fare.value, 500);
  assert.ok(fare.p90 >= fare.value);
});

test("le prix SOTRA vient du numéro du bus, pas de l'identifiant interne de la ligne", () => {
  assert.equal(estimateFare("sotra", 5, "702").value, 300);  // Wibus
  assert.equal(estimateFare("sotra", 5, "610").value, 250);
  assert.equal(estimateFare("sotra", 5, "206").value, 500);  // Express
  assert.equal(estimateFare("sotra", 5, "52").value, 200);   // pas dans la liste : tarif de base
  assert.equal(estimateFare("sotra", 5, "Line:relation:10237485").value, 200);
  const graph = new TransportGraph([{
    properties: { line_id: "Line:relation:10237485", code: "702", name: "bus 702", operator: "SOTRA", network: "Wibus", sira_mode: "SOTRA_BUS", frequency: "10" },
    geometry: { type: "LineString", coordinates: [[-4, 5], [-3.98, 5]] },
  }]);
  const route = graph.route({ lon: -4, lat: 5 }, { lon: -3.98, lat: 5 }, "balanced", { maxAccessDistanceM: 100, maxTransferDistanceM: 200, serviceDate: new Date("2026-09-01T12:00:00Z") });
  assert.ok(route);
  assert.equal(route.legs[0].price, 300);
});

test("Valhalla fournit la géométrie piétonne réellement affichable", async () => {
  const originalFetch = global.fetch;
  global.fetch = async () => ({
    ok: true,
    json: async () => ({
      trip: {
        summary: { length: 0.13, time: 110 },
        legs: [{ shape: { coordinates: [[-4.01, 5.33], [-4.0097, 5.3304], [-4.009, 5.331]] } }],
      },
    }),
  });
  try {
    const route = await routePedestrian("http://valhalla", { lon: -4.01, lat: 5.33 }, { lon: -4.009, lat: 5.331 }, { maxDistanceM: 500, connectorKind: "access" });
    assert.equal(route.method, "valhalla_pedestrian");
    assert.equal(route.guidanceAvailable, true);
    assert.equal(route.source, "valhalla_osm");
    assert.equal(route.connectorKind, "access");
    assert.equal(route.coordinates.length, 3);
  } finally {
    global.fetch = originalFetch;
  }
});

test("un raccordement non routé est strictement rejeté", async () => {
  const originalFetch = global.fetch;
  global.fetch = async () => { throw new Error("offline"); };
  try {
    const rejected = await routePedestrian("http://valhalla", { lon: -4, lat: 5 }, { lon: -4, lat: 5.001 }, { maxDistanceM: 500, connectorKind: "transfer" });
    assert.equal(rejected, null);
  } finally {
    global.fetch = originalFetch;
  }
});

test("le graphe peut proposer une correspondance piétonne entre deux lignes proches", () => {
  const feature = (lineId, coordinates) => ({
    properties: { line_id: lineId, name: lineId, operator: "test", network: "test", sira_mode: "SOTRA_BUS", frequency: "10" },
    geometry: { type: "LineString", coordinates },
  });
  const graph = new TransportGraph([
    feature("A", [[-4, 5], [-3.99, 5]]),
    feature("B", [[-3.9895, 5], [-3.98, 5]]),
  ]);
  const route = graph.route({ lon: -4, lat: 5 }, { lon: -3.98, lat: 5 }, "balanced", { maxAccessDistanceM: 100, maxTransferDistanceM: 200, serviceDate: new Date("2026-09-01T12:00:00Z") });
  assert.ok(route);
  assert.equal(route.legs.length, 2);
  assert.equal(route.transfers.length, 1);
  assert.ok(route.transfers[0].distanceKm > 0);
  assert.equal(route.legs.length, 2);
  assert.equal(route.price, route.legs.reduce((sum, leg) => sum + leg.price, 0));
  const computedDuration = route.access.durationMinutes + route.egress.durationMinutes
    + route.legs.reduce((sum, leg) => sum + leg.waitMinutes + leg.durationMinutes, 0)
    + route.transfers.reduce((sum, transfer) => sum + transfer.durationMinutes + transfer.interchangeBufferMinutes, 0);
  assert.equal(route.durationMinutes, computedDuration);
});

test("classe les correspondances selon les distances SIRA-TRANSFER", () => {
  assert.equal(classifyTransferDistance(114), "FACILE");
  assert.equal(classifyTransferDistance(400), "NORMALE");
  // Seuil relevé à 1 000 m (SIRA_WALK.maxTransferDistanceM, commit c13b9b7).
  assert.equal(classifyTransferDistance(1000), "DIFFICILE");
  assert.equal(classifyTransferDistance(1001), "IMPOSSIBLE");
});

test("le graphe compte trois embarquements et deux correspondances", () => {
  const feature = (lineId, coordinates) => ({
    properties: { line_id: lineId, name: lineId, operator: "test", network: "test", sira_mode: "SOTRA_BUS", frequency: "10" },
    geometry: { type: "LineString", coordinates },
  });
  const graph = new TransportGraph([
    feature("A", [[-4, 5], [-3.99, 5]]),
    feature("B", [[-3.9895, 5], [-3.98, 5]]),
    feature("C", [[-3.9795, 5], [-3.97, 5]]),
  ]);
  const route = graph.route({ lon: -4, lat: 5 }, { lon: -3.97, lat: 5 }, "balanced", { maxAccessDistanceM: 100, maxTransferDistanceM: 800, maxTransfers: 2, serviceDate: new Date("2026-09-02T12:00:00Z") });
  assert.ok(route);
  assert.equal(route.legs.length, 3);
  assert.equal(route.transfers.length, 2);
  assert.equal(route.price, route.legs.reduce((sum, leg) => sum + leg.price, 0));
});

test("rejette une correspondance au-delà de 800 mètres", () => {
  const feature = (lineId, coordinates) => ({
    properties: { line_id: lineId, name: lineId, operator: "test", network: "test", sira_mode: "SOTRA_BUS", frequency: "10" },
    geometry: { type: "LineString", coordinates },
  });
  const graph = new TransportGraph([
    feature("A", [[-4, 5], [-3.99, 5]]),
    feature("B", [[-3.98, 5], [-3.97, 5]]),
  ]);
  const route = graph.route({ lon: -4, lat: 5 }, { lon: -3.97, lat: 5 }, "balanced", { maxAccessDistanceM: 100, maxTransferDistanceM: 800, maxTransfers: 1, serviceDate: new Date("2026-09-02T12:00:00Z") });
  assert.equal(route, null);
});

test("walk() expose un contrat stable: status, distance, duree, geometrie [lon,lat], provider", async () => {
  const originalFetch = global.fetch;
  global.fetch = async () => ({
    ok: true,
    json: async () => ({
      trip: {
        summary: { length: 0.463, time: 351 },
        legs: [{ shape: { coordinates: [[-4.0201, 5.3196], [-4.0199, 5.3197], [-4.0196, 5.3206]] } }],
      },
    }),
  });
  try {
    const { MobilityService } = require("../dist/mobility/mobility.service.js");
    const TransportRepository = require("../dist/mobility/transport.repository.js").TransportRepository;
    process.env.DATABASE_URL = "postgresql://mock/mock/mock";
    const svc = new MobilityService(new TransportRepository());
    const result = await svc.walk(
      { lat: 5.3196, lon: -4.0201 },
      { lat: 5.3206, lon: -4.0196 },
      { maxDistanceM: 1000, connectorKind: "access" },
    );
    assert.equal(result.status, "found");
    assert.equal(result.provider, "valhalla_osm");
    assert.equal(result.distanceM, 463);
    assert.equal(result.durationSeconds, 351);
    assert.equal(result.geometry.type, "LineString");
    assert.ok(Array.isArray(result.geometry.coordinates[0]));
    assert.equal(typeof result.geometry.coordinates[0][0], "number");
    assert.equal(typeof result.geometry.coordinates[0][1], "number");
    assert.ok(result.durationMinutes >= 1);
    assert.ok(result.guidanceAvailable === true);
  } finally {
    global.fetch = originalFetch;
  }
});

test("walk() retourne no_walk_path_found quand Valhalla ne trouve pas de route (reponse vide)", async () => {
  const originalFetch = global.fetch;
  global.fetch = async () => ({ ok: true, json: async () => ({}) });
  try {
    const { MobilityService } = require("../dist/mobility/mobility.service.js");
    const TransportRepository = require("../dist/mobility/transport.repository.js").TransportRepository;
    process.env.DATABASE_URL = "postgresql://mock/mock/mock";
    const svc = new MobilityService(new TransportRepository());
    const result = await svc.walk(
      { lat: 5.3196, lon: -4.0201 },
      { lat: 5.3206, lon: -4.0196 },
      { maxDistanceM: 1000, connectorKind: "egress" },
    );
    assert.equal(result.status, "no_walk_path_found");
    assert.equal(result.provider, "valhalla");
  } finally {
    global.fetch = originalFetch;
  }
});

test("walk() respecte maxDistanceM via haversine pre-filtre (retour direct sans appel reseau trop grand)", async () => {
  let fetchCalled = false;
  const originalFetch = global.fetch;
  global.fetch = async () => { fetchCalled = true; return { ok: true, json: async () => ({}) }; };
  try {
    const { MobilityService } = require("../dist/mobility/mobility.service.js");
    const TransportRepository = require("../dist/mobility/transport.repository.js").TransportRepository;
    process.env.DATABASE_URL = "postgresql://mock/mock/mock";
    const svc = new MobilityService(new TransportRepository());
    const result = await svc.walk(
      { lat: 5.0, lon: -4.0 },
      { lat: 6.0, lon: -4.0 },
      { maxDistanceM: 50, connectorKind: "access" },
    );
    assert.equal(result.status, "no_walk_path_found");
    assert.equal(fetchCalled, false);
  } finally {
    global.fetch = originalFetch;
  }
});

test("findAccessibleStop choisit l'arret avec la PLUS PETITE distance PIETONNE (pas vol d'oiseau)", async () => {
  const poolConnectMock = {
    query: async (sql) => {
      if (sql.includes("ST_DWithin")) {
        return {
          rows: [
            { id: "near_crow_far_walk", name: "A", code: null, latitude: 5.3201, longitude: -4.0200, distance_m: "55" },
            { id: "far_crow_near_walk", name: "B", code: null, latitude: 5.3208, longitude: -4.0194, distance_m: "110" },
          ],
        };
      }
      return { rows: [] };
    },
    release: () => undefined,
  };
  const originalDatabaseUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = "postgresql://mock/mock/mock";
  const { TransportRepository } = require("../dist/mobility/transport.repository.js");
  const repo = new TransportRepository();
  repo.pool.connect = async () => poolConnectMock;
  const { MobilityService } = require("../dist/mobility/mobility.service.js");
  const svc = new MobilityService(repo);

  const originalFetch = global.fetch;
  const fetchByKey = (from, to) => {
    const key = `${from[0].lat},${from[0].lon}|${from[1].lat},${from[1].lon}`;
    const routes = {
      "5.3201,-4.02|5.3201,-4.02": { length: 0.8, time: 640, coords: [[-4.02, 5.3201], [-4.02, 5.3201]] },
      "5.3201,-4.02|5.3208,-4.0194": { length: 0.12, time: 96, coords: [[-4.02, 5.3201], [-4.0194, 5.3208]] },
    };
    const match = routes[key] ?? routes["5.3201,-4.02|5.3208,-4.0194"];
    return global.fetchBackupResponse(match);
  };
  global.fetchBackupResponse = (payload) => Promise.resolve({
    ok: true,
    json: async () => ({
      trip: {
        summary: { length: payload.length, time: payload.time },
        legs: [{ shape: { coordinates: payload.coords } }],
      },
    }),
  });
  global.fetch = async (_u, opts) => {
    const body = JSON.parse(opts.body);
    const from = body.locations[0]; const to = body.locations[1];
    if (from.lat === 5.3201 && from.lon === -4.02 && to.lat === 5.3201 && to.lon === -4.02) {
      return global.fetchBackupResponse({ length: 0.8, time: 640, coords: [[-4.02, 5.3201], [-4.02, 5.3201]] });
    }
    return global.fetchBackupResponse({ length: 0.12, time: 96, coords: [[-4.02, 5.3201], [-4.0194, 5.3208]] });
  };
  try {
    const result = await svc.findAccessibleStop(
      { lat: 5.3201, lon: -4.02 },
      { radiusM: 300, maxWalkingDistanceM: 1000, maxCandidates: 5 },
    );
    assert.equal(result.status, "found");
    assert.equal(result.stop.id, "far_crow_near_walk");
    assert.equal(result.stop.name, "B");
    assert.ok(result.walk.distanceM < 500);
    assert.ok(result.candidatesEvaluated === 2);
  } finally {
    global.fetch = originalFetch;
    delete global.fetchBackupResponse;
    process.env.DATABASE_URL = originalDatabaseUrl;
  }
});

test("findAccessibleStop retourne no_accessible_stop_found quand aucun candidat dans le rayon", async () => {
  const poolConnectMock = {
    query: async () => ({ rows: [] }),
    release: () => undefined,
  };
  const originalDatabaseUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = "postgresql://mock/mock/mock";
  const { TransportRepository } = require("../dist/mobility/transport.repository.js");
  const repo = new TransportRepository();
  repo.pool.connect = async () => poolConnectMock;
  const { MobilityService } = require("../dist/mobility/mobility.service.js");
  const svc = new MobilityService(repo);
  const originalFetch = global.fetch;
  try {
    const result = await svc.findAccessibleStop(
      { lat: 5.0, lon: -4.0 },
      { radiusM: 10, maxWalkingDistanceM: 500, maxCandidates: 3 },
    );
    assert.equal(result.status, "no_accessible_stop_found");
    assert.equal(result.candidatesEvaluated, 0);
  } finally {
    global.fetch = originalFetch;
    process.env.DATABASE_URL = originalDatabaseUrl;
  }
});

test("findEgressWalk expose fromStop + contrat walk", async () => {
  const originalFetch = global.fetch;
  global.fetch = async () => ({
    ok: true,
    json: async () => ({
      trip: {
        summary: { length: 0.52, time: 416 },
        legs: [{ shape: { coordinates: [[-4.0196, 5.3206], [-4.0201, 5.3196]] } }],
      },
    }),
  });
  try {
    const { MobilityService } = require("../dist/mobility/mobility.service.js");
    const TransportRepository = require("../dist/mobility/transport.repository.js").TransportRepository;
    process.env.DATABASE_URL = "postgresql://mock/mock/mock";
    const svc = new MobilityService(new TransportRepository());
    const result = await svc.findEgressWalk(
      { lat: 5.3206, lon: -4.0196, id: "n6904171076", name: "Cash Center Plateau" },
      { lat: 5.3196, lon: -4.0201, name: "Plateau Gare Sud" },
      { maxWalkingDistanceM: 1000 },
    );
    assert.equal(result.status, "found");
    assert.equal(result.fromStop.id, "n6904171076");
    assert.equal(result.fromStop.name, "Cash Center Plateau");
    assert.equal(result.distanceM, 520);
    assert.equal(result.durationSeconds, 416);
    assert.equal(result.geometry.type, "LineString");
  } finally {
    global.fetch = originalFetch;
  }
});

test("buildPostgisMultimodalJourney compose marche + transport PostGIS + marche", async () => {
  const originalFetch = global.fetch;
  global.fetch = async () => ({
    ok: true,
    json: async () => ({
      trip: {
        summary: { length: 0.12, time: 96 },
        legs: [{ shape: { coordinates: [[-4.02, 5.3201], [-4.0194, 5.3208]] } }],
      },
    }),
  });
  try {
    const { MobilityService } = require("../dist/mobility/mobility.service.js");
    const TransportRepository = require("../dist/mobility/transport.repository.js").TransportRepository;
    process.env.DATABASE_URL = "postgresql://mock/mock/mock";
    const repo = new TransportRepository();
    repo.pool.connect = async () => ({
      query: async (sql) => {
        if (sql.includes("ST_DWithin")) {
          return {
            rows: [
              { id: "n1", name: "A", code: null, latitude: 5.3202, longitude: -4.02, distance_m: "55" },
            ],
          };
        }
        return { rows: [] };
      },
      release: () => undefined,
    });
    repo.findFirstTransitSegment = async () => ({
      route_id: "r1",
      short_name: "L1",
      long_name: "Ligne Test",
      mode: "GBAKA",
      operator: "TestOp",
      historical_fare: 500,
      fare_status: "historical",
      data_status: "historical",
      confidence: 0.8,
      from_stop_id: "n1",
      from_stop_name: "A",
      from_stop_code: "A1",
      from_latitude: 5.3202,
      from_longitude: -4.02,
      from_distance_m: 0,
      to_stop_id: "n2",
      to_stop_name: "B",
      to_stop_code: "B1",
      to_latitude: 5.3208,
      to_longitude: -4.0194,
      to_distance_m: 0,
      geometry: { type: "LineString", coordinates: [[-4.02, 5.3202], [-4.0194, 5.3208]] },
    });
    const svc = new MobilityService(repo);
    const result = await svc.buildPostgisMultimodalJourney(
      { lat: 5.3201, lon: -4.02, name: "Origin" },
      { lat: 5.3209, lon: -4.0193, name: "Destination" },
      { radiusM: 500, maxWalkingDistanceM: 1000, maxCandidates: 5 }
    );
    assert.equal((result).source, "postgis");
    assert.equal((result).dataStatus, "historical");
    assert.equal((result).legs.length, 3);
    assert.equal((result).legs[0].mode, "WALK");
    assert.equal((result).legs[1].mode, "GBAKA");
    assert.equal((result).legs[2].mode, "WALK");
    assert.equal((result).legs[1].fare, 500);
    assert.equal((result).legs[1].fareStatus, "historical");
    assert.equal((result).summary.transfers, 0);
    assert.ok((result).summary.totalDistanceM > 0);
    assert.ok((result).summary.totalDurationSeconds > 0);
  } finally {
    global.fetch = originalFetch;
  }
});

test("buildPostgisMultimodalJourney retourne no_accessible_stop_found", async () => {
  const { MobilityService } = require("../dist/mobility/mobility.service.js");
  const TransportRepository = require("../dist/mobility/transport.repository.js").TransportRepository;
  process.env.DATABASE_URL = "postgresql://mock/mock/mock";
  const repo = new TransportRepository();
  repo.pool.connect = async () => ({
    query: async () => ({ rows: [] }),
    release: () => undefined,
  });
  const svc = new MobilityService(repo);
  const result = await svc.buildPostgisMultimodalJourney(
    { lat: 5.0, lon: -4.0 },
    { lat: 5.1, lon: -4.1 },
    { radiusM: 200, maxWalkingDistanceM: 500, maxCandidates: 3 }
  );
  assert.equal(result.status, "no_accessible_stop_found");
});

test("buildPostgisMultimodalJourney retourne no_transport_path_found", async () => {
  const originalFetch = global.fetch;
  global.fetch = async () => ({
    ok: true,
    json: async () => ({
      trip: {
        summary: { length: 0.12, time: 96 },
        legs: [{ shape: { coordinates: [[-4.02, 5.3201], [-4.0194, 5.3208]] } }],
      },
    }),
  });
  try {
    const { MobilityService } = require("../dist/mobility/mobility.service.js");
    const TransportRepository = require("../dist/mobility/transport.repository.js").TransportRepository;
    process.env.DATABASE_URL = "postgresql://mock/mock/mock";
    const repo = new TransportRepository();
    repo.pool.connect = async () => ({
      query: async (sql) => {
        if (sql.includes("ST_DWithin")) {
          return {
            rows: [
              { id: "n1", name: "A", code: null, latitude: 5.3202, longitude: -4.02, distance_m: "55" },
            ],
          };
        }
        return { rows: [] };
      },
      release: () => undefined,
    });
    repo.findFirstTransitSegment = async () => null;
    const svc = new MobilityService(repo);
    const result = await svc.buildPostgisMultimodalJourney(
      { lat: 5.3201, lon: -4.02, name: "Origin" },
      { lat: 5.3208, lon: -4.0194, name: "Destination" },
      { radiusM: 500, maxWalkingDistanceM: 1000, maxCandidates: 5 }
    );
    assert.equal(result.status, "no_transport_path_found");
  } finally {
    global.fetch = originalFetch;
  }
});

test("buildPostgisMultimodalJourney retourne no_egress_walk_path_found", async () => {
  const originalFetch = global.fetch;
  global.fetch = async (_url, opts) => {
    const body = JSON.parse(opts.body);
    const from = body.locations[0];
    const to = body.locations[1];
    if (from.lat === 5.3208 && from.lon === -4.0194 && to.lat === 5.9 && to.lon === -4.0) {
      return { ok: true, json: async () => ({}) };
    }
    return {
      ok: true,
      json: async () => ({
        trip: {
          summary: { length: 0.12, time: 96 },
          legs: [{ shape: { coordinates: [[-4.02, 5.3201], [-4.0194, 5.3208]] } }],
        },
      }),
    };
  };
  try {
    const { MobilityService } = require("../dist/mobility/mobility.service.js");
    const TransportRepository = require("../dist/mobility/transport.repository.js").TransportRepository;
    process.env.DATABASE_URL = "postgresql://mock/mock/mock";
    const repo = new TransportRepository();
    repo.pool.connect = async () => ({
      query: async (sql) => {
        if (sql.includes("ST_DWithin")) {
          return {
            rows: [
              { id: "n1", name: "A", code: null, latitude: 5.3202, longitude: -4.02, distance_m: "55" },
            ],
          };
        }
        return { rows: [] };
      },
      release: () => undefined,
    });
    repo.findTransitSegments = async () => [baseSegment({ mode: "GBAKA" })];
    const svc = new MobilityService(repo);
    const result = await svc.buildPostgisMultimodalJourney(
      { lat: 5.3201, lon: -4.02, name: "Origin" },
      { lat: 5.9, lon: -4.0, name: "FarDestination" },
      { radiusM: 500, maxWalkingDistanceM: 1000, maxCandidates: 5 }
    );
    assert.equal(result.status, "no_egress_walk_path_found");
  } finally {
    global.fetch = originalFetch;
  }
});

test("buildJourneys integre PostGIS multimodal quand disponible et garde le fallback GeoJSON", async () => {
  const originalFetch = global.fetch;
  global.fetch = async (url, opts) => {
    if (url.includes("/v1/recommendations/rank")) {
      return {
        ok: true,
        json: async () => ({
          journeys: [{ id: "postgis-test", source: "postgis_multimodal", profile: "postgis-multimodal", dataStatus: "historical", legs: [] }],
          recommended_id: "postgis-test",
          source: "postgis_multimodal",
        }),
      };
    }
    return {
      ok: true,
      json: async () => ({
        trip: {
          summary: { length: 0.12, time: 96 },
          legs: [{ shape: { coordinates: [[-4.02, 5.3201], [-4.0194, 5.3208]] } }],
        },
      }),
    };
  };
  try {
    process.env.SIRA_ALLOW_RANKING_FALLBACK = "true";
    const { MobilityService } = require("../dist/mobility/mobility.service.js");
    const TransportRepository = require("../dist/mobility/transport.repository.js").TransportRepository;
    process.env.DATABASE_URL = "postgresql://mock/mock/mock";
    const repo = new TransportRepository();
    repo.pool.connect = async () => ({
      query: async (sql) => {
        if (sql.includes("ST_DWithin")) {
          return {
            rows: [
              { id: "n1", name: "A", code: null, latitude: 5.3202, longitude: -4.02, distance_m: "55" },
            ],
          };
        }
        return { rows: [] };
      },
      release: () => undefined,
    });
    repo.findFirstTransitSegment = async () => ({
      route_id: "r1",
      short_name: "L1",
      long_name: "Ligne Test",
      mode: "GBAKA",
      operator: "TestOp",
      historical_fare: 500,
      fare_status: "historical",
      data_status: "historical",
      confidence: 0.8,
      from_stop_id: "n1",
      from_stop_name: "A",
      from_stop_code: "A1",
      from_latitude: 5.3202,
      from_longitude: -4.02,
      from_distance_m: 0,
      to_stop_id: "n2",
      to_stop_name: "B",
      to_stop_code: "B1",
      to_latitude: 5.3208,
      to_longitude: -4.0194,
      to_distance_m: 0,
      geometry: { type: "LineString", coordinates: [[-4.02, 5.3202], [-4.0194, 5.3208]] },
    });
    const svc = new MobilityService(repo);
    const result = await svc.buildJourneys({
      origin: { lat: 5.3201, lon: -4.02, name: "Origin" },
      destination: { lat: 5.3209, lon: -4.0193, name: "Destination" },
      constraints: { maxWalkingDistanceM: 1000 },
    });
    assert.ok(Array.isArray(result.journeys));
    assert.ok(result.journeys.length > 0);
    const postgis = result.journeys.find((j) => j.source === "postgis_multimodal");
    assert.ok(postgis, "un journey PostGIS doit être présent");
    assert.equal(postgis.profile, "postgis-multimodal");
    assert.equal(result.source, "postgis_multimodal");
  } finally {
    global.fetch = originalFetch;
  }
});

test("buildJourneys conserve le fallback GeoJSON quand PostGIS ne fournit pas de trajet", async () => {
  const originalFetch = global.fetch;
  global.fetch = async (url, opts) => {
    if (url.includes("/v1/recommendations/rank")) {
      return {
        ok: true,
        json: async () => ({
          journeys: [{ id: "geojson-test", source: "local_geojson", profile: "transport", legs: [] }],
          recommended_id: "geojson-test",
          source: "local_geojson",
        }),
      };
    }
    return {
      ok: true,
      json: async () => ({
        trip: {
          summary: { length: 0.12, time: 96 },
          legs: [{ shape: { coordinates: [[-4.02, 5.3201], [-4.0194, 5.3208]] } }],
        },
      }),
    };
  };
  try {
    process.env.SIRA_ALLOW_RANKING_FALLBACK = "true";
    const { MobilityService } = require("../dist/mobility/mobility.service.js");
    const TransportRepository = require("../dist/mobility/transport.repository.js").TransportRepository;
    process.env.DATABASE_URL = "postgresql://mock/mock/mock";
    const repo = new TransportRepository();
    repo.pool.connect = async () => ({
      query: async () => ({ rows: [] }),
      release: () => undefined,
    });
    repo.findTransitSegments = async () => [];
    const svc = new MobilityService(repo);
    const result = await svc.buildJourneys({
      origin: { lat: 5.0, lon: -4.0, name: "Nowhere" },
      destination: { lat: 5.1, lon: -4.1, name: "Somewhere" },
      constraints: { maxWalkingDistanceM: 500 },
    });
    assert.ok(Array.isArray(result.journeys));
    assert.ok(result.journeys.length > 0);
    assert.equal(result.source, "local_geojson");
  } finally {
    global.fetch = originalFetch;
  }
});

test("buildPostgisMultimodalJourney valide les extremites de la geometrie transport", async () => {
  const originalFetch = global.fetch;
  global.fetch = async () => ({
    ok: true,
    json: async () => ({
      trip: {
        summary: { length: 0.12, time: 96 },
        legs: [{ shape: { coordinates: [[-4.02, 5.3201], [-4.0194, 5.3208]] } }],
      },
    }),
  });
  try {
    const { MobilityService } = require("../dist/mobility/mobility.service.js");
    const TransportRepository = require("../dist/mobility/transport.repository.js").TransportRepository;
    process.env.DATABASE_URL = "postgresql://mock/mock/mock";
    const repo = new TransportRepository();
    repo.pool.connect = async () => ({
      query: async (sql) => {
        if (sql.includes("ST_DWithin")) {
          return {
            rows: [
              { id: "n1", name: "A", code: null, latitude: 5.3202, longitude: -4.02, distance_m: "55" },
            ],
          };
        }
        return { rows: [] };
      },
      release: () => undefined,
    });
    repo.findFirstTransitSegment = async () => ({
      route_id: "r1",
      short_name: "L1",
      long_name: "Ligne Test",
      mode: "GBAKA",
      operator: "TestOp",
      historical_fare: 500,
      fare_status: "historical",
      data_status: "historical",
      confidence: 0.8,
      from_stop_id: "n1",
      from_stop_name: "A",
      from_stop_code: "A1",
      from_latitude: 5.3202,
      from_longitude: -4.02,
      from_distance_m: 0,
      to_stop_id: "n2",
      to_stop_name: "B",
      to_stop_code: "B1",
      to_latitude: 5.3208,
      to_longitude: -4.0194,
      to_distance_m: 0,
      geometry: { type: "LineString", coordinates: [[-4.02, 5.3202], [-4.0194, 5.3208]] },
    });
    const svc = new MobilityService(repo);
    const result = await svc.buildPostgisMultimodalJourney(
      { lat: 5.3201, lon: -4.02, name: "Origin" },
      { lat: 5.3209, lon: -4.0193, name: "Destination" },
      { radiusM: 500, maxWalkingDistanceM: 1000, maxCandidates: 5 }
    );
    assert.ok(result);
    assert.equal(result.source, "postgis");
    const transitLeg = result.legs[1];
    assert.equal(transitLeg.geometry.type, "LineString");
    assert.ok(transitLeg.geometry.coordinates.length >= 2);
  } finally {
    global.fetch = originalFetch;
  }
});

test("buildPostgisMultimodalJourney rejette une geometrie transport invalide", async () => {
  const originalFetch = global.fetch;
  global.fetch = async () => ({
    ok: true,
    json: async () => ({
      trip: {
        summary: { length: 0.12, time: 96 },
        legs: [{ shape: { coordinates: [[-4.02, 5.3201], [-4.0194, 5.3208]] } }],
      },
    }),
  });
  try {
    const { MobilityService } = require("../dist/mobility/mobility.service.js");
    const TransportRepository = require("../dist/mobility/transport.repository.js").TransportRepository;
    process.env.DATABASE_URL = "postgresql://mock/mock/mock";
    const repo = new TransportRepository();
    repo.pool.connect = async () => ({
      query: async (sql) => {
        if (sql.includes("ST_DWithin")) {
          return {
            rows: [
              { id: "n1", name: "A", code: null, latitude: 5.3202, longitude: -4.02, distance_m: "55" },
            ],
          };
        }
        return { rows: [] };
      },
      release: () => undefined,
    });
    repo.findFirstTransitSegment = async () => ({
      route_id: "r1",
      short_name: "L1",
      long_name: "Ligne Test",
      mode: "GBAKA",
      operator: "TestOp",
      historical_fare: 500,
      fare_status: "historical",
      data_status: "historical",
      confidence: 0.8,
      from_stop_id: "n1",
      from_stop_name: "A",
      from_stop_code: "A1",
      from_latitude: 5.3202,
      from_longitude: -4.02,
      from_distance_m: 0,
      to_stop_id: "n2",
      to_stop_name: "B",
      to_stop_code: "B1",
      to_latitude: 5.3208,
      to_longitude: -4.0194,
      to_distance_m: 0,
      geometry: { type: "LineString", coordinates: [[0, 0], [1, 1]] },
    });
    const svc = new MobilityService(repo);
    const result = await svc.buildPostgisMultimodalJourney(
      { lat: 5.3201, lon: -4.02, name: "Origin" },
      { lat: 5.3209, lon: -4.0193, name: "Destination" },
      { radiusM: 500, maxWalkingDistanceM: 1000, maxCandidates: 5 }
    );
    assert.equal(result.status, "no_transport_path_found");
    assert.equal(result.detail.reason, "geometry_validation_failed");
  } finally {
    global.fetch = originalFetch;
   }
});

test("generatePostgisCandidates retourne plusieurs candidats distincts avec deduplication", async () => {
  const originalFetch = global.fetch;
  global.fetch = async () => ({
    ok: true,
    json: async () => ({
      trip: {
        summary: { length: 0.12, time: 96 },
        legs: [{ shape: { coordinates: [[-4.02, 5.3201], [-4.0194, 5.3208]] } }],
      },
    }),
  });
  const originalDatabaseUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = "postgresql://mock/mock/mock";
  try {
    const { MobilityService } = require("../dist/mobility/mobility.service.js");
    const TransportRepository = require("../dist/mobility/transport.repository.js").TransportRepository;
    const repo = new TransportRepository();
    repo.pool.connect = async () => ({
      query: async (sql) => {
        if (sql.includes("ST_DWithin")) {
          return {
            rows: [
              { id: "n1", name: "Stop A", code: null, latitude: 5.3202, longitude: -4.02, distance_m: "55" },
              { id: "n3", name: "Stop C", code: null, latitude: 5.3210, longitude: -4.0198, distance_m: "110" },
            ],
          };
        }
        return { rows: [] };
      },
      release: () => undefined,
    });
    repo.findTransitSegments = async () => [
      baseSegment({ route_id: "r1", short_name: "L1", from_stop_id: "n1", from_latitude: 5.3202, from_longitude: -4.02, to_stop_id: "n2", to_latitude: 5.3208, to_longitude: -4.0194 }),
      baseSegment({ route_id: "r2", short_name: "L2", from_stop_id: "n1", from_latitude: 5.3202, from_longitude: -4.02, to_stop_id: "n2", to_latitude: 5.3208, to_longitude: -4.0194 }),
    ];
    const svc = new MobilityService(repo);
    const candidates = await svc.generatePostgisCandidates(
      { lat: 5.3201, lon: -4.02, name: "Origin" },
      { lat: 5.3209, lon: -4.0193, name: "Destination" },
      { radiusM: 500, maxWalkingDistanceM: 1000, maxCandidates: 5 },
    );
    assert.equal(candidates.length, 2);
    assert.ok(candidates.every((c) => c.source === "postgis"));
    assert.ok(candidates.every((c) => c.legs.length === 3));
    assert.ok(candidates.every((c) => c.legs[0].mode === "WALK" && c.legs[2].mode === "WALK"));
    const routeIds = candidates.map((c) => c.legs[1].route.id).sort();
    assert.deepEqual(routeIds, ["r1", "r2"]);
  } finally {
    global.fetch = originalFetch;
    process.env.DATABASE_URL = originalDatabaseUrl;
  }
});

test("generatePostgisCandidates déduplicate les segments avec la même clé from:route:to", async () => {
  const originalFetch = global.fetch;
  global.fetch = async () => ({
    ok: true,
    json: async () => ({
      trip: {
        summary: { length: 0.12, time: 96 },
        legs: [{ shape: { coordinates: [[-4.02, 5.3202], [-4.0194, 5.3208]] } }],
      },
    }),
  });
  const originalDatabaseUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = "postgresql://mock/mock/mock";
  try {
    const { MobilityService } = require("../dist/mobility/mobility.service.js");
    const TransportRepository = require("../dist/mobility/transport.repository.js").TransportRepository;
    const repo = new TransportRepository();
    repo.pool.connect = async () => ({
      query: async (sql) => {
        if (sql.includes("ST_DWithin")) {
          return {
            rows: [
              { id: "n1", name: "Stop A", code: null, latitude: 5.3202, longitude: -4.02, distance_m: "55" },
              { id: "n3", name: "Stop C", code: null, latitude: 5.3210, longitude: -4.0198, distance_m: "110" },
            ],
          };
        }
        return { rows: [] };
      },
      release: () => undefined,
    });
    repo.findTransitSegments = async () => [
      baseSegment({ route_id: "r1", from_stop_id: "n1", to_stop_id: "n2", to_latitude: 5.3208, to_longitude: -4.0194 }),
      baseSegment({ route_id: "r1", from_stop_id: "n1", to_stop_id: "n2", to_latitude: 5.3208, to_longitude: -4.0194 }),
      baseSegment({ route_id: "r2", from_stop_id: "n1", to_stop_id: "n2", to_latitude: 5.3208, to_longitude: -4.0194 }),
    ];
    const svc = new MobilityService(repo);
    const candidates = await svc.generatePostgisCandidates(
      { lat: 5.3201, lon: -4.02 },
      { lat: 5.3209, lon: -4.0193 },
      { radiusM: 500, maxWalkingDistanceM: 1000, maxCandidates: 5 },
    );
    const routeIds = candidates.map((c) => c.legs[1].route.id).sort();
    assert.deepEqual(routeIds, ["r1", "r2"]);
  } finally {
    global.fetch = originalFetch;
    process.env.DATABASE_URL = originalDatabaseUrl;
  }
});

test("generatePostgisCandidates respecte maxCandidates", async () => {
  const originalFetch = global.fetch;
  global.fetch = async () => ({
    ok: true,
    json: async () => ({
      trip: {
        summary: { length: 0.12, time: 96 },
        legs: [{ shape: { coordinates: [[-4.02, 5.3202], [-4.0194, 5.3208]] } }],
      },
    }),
  });
  const originalDatabaseUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = "postgresql://mock/mock/mock";
  try {
    const { MobilityService } = require("../dist/mobility/mobility.service.js");
    const TransportRepository = require("../dist/mobility/transport.repository.js").TransportRepository;
    const repo = new TransportRepository();
    repo.pool.connect = async () => ({
      query: async () => ({
        rows: [{ id: "n1", name: "A", code: null, latitude: 5.3202, longitude: -4.02, distance_m: "55" }],
      }),
      release: () => undefined,
    });
    repo.findTransitSegments = async () => [
      baseSegment({ route_id: "r1", to_stop_id: "n2a", to_latitude: 5.3208, to_longitude: -4.0194, geometry: { type: "LineString", coordinates: [[-4.02, 5.3202], [-4.0195, 5.3205], [-4.0194, 5.3208]] } }),
      baseSegment({ route_id: "r2", to_stop_id: "n2b", to_latitude: 5.3210, to_longitude: -4.0193, geometry: { type: "LineString", coordinates: [[-4.02, 5.3202], [-4.0195, 5.3205], [-4.0193, 5.3210]] } }),
      baseSegment({ route_id: "r3", to_stop_id: "n2c", to_latitude: 5.3212, to_longitude: -4.0192, geometry: { type: "LineString", coordinates: [[-4.02, 5.3202], [-4.0195, 5.3205], [-4.0192, 5.3212]] } }),
      baseSegment({ route_id: "r4", to_stop_id: "n2d", to_latitude: 5.3214, to_longitude: -4.0191, geometry: { type: "LineString", coordinates: [[-4.02, 5.3202], [-4.0195, 5.3205], [-4.0191, 5.3214]] } }),
      baseSegment({ route_id: "r5", to_stop_id: "n2e", to_latitude: 5.3216, to_longitude: -4.0190, geometry: { type: "LineString", coordinates: [[-4.02, 5.3202], [-4.0195, 5.3205], [-4.0190, 5.3216]] } }),
      baseSegment({ route_id: "r6", to_stop_id: "n2f", to_latitude: 5.3218, to_longitude: -4.0189, geometry: { type: "LineString", coordinates: [[-4.02, 5.3202], [-4.0195, 5.3205], [-4.0189, 5.3218]] } }),
    ];
    const svc = new MobilityService(repo);
    const candidates = await svc.generatePostgisCandidates(
      { lat: 5.3201, lon: -4.02 },
      { lat: 5.3209, lon: -4.0193 },
      { radiusM: 500, maxWalkingDistanceM: 1000, maxCandidates: 3 },
    );
    assert.equal(candidates.length, 3);
    const routeIds = candidates.map((c) => c.legs[1].route.id);
    assert.deepEqual(routeIds, ["r1", "r2", "r3"]);
  } finally {
    global.fetch = originalFetch;
    process.env.DATABASE_URL = originalDatabaseUrl;
  }
});

test("generatePostgisCandidates retourne tableau vide quand aucun access stop", async () => {
  const originalDatabaseUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = "postgresql://mock/mock/mock";
  try {
    const { MobilityService } = require("../dist/mobility/mobility.service.js");
    const TransportRepository = require("../dist/mobility/transport.repository.js").TransportRepository;
    const repo = new TransportRepository();
    repo.pool.connect = async () => ({
      query: async () => ({ rows: [] }),
      release: () => undefined,
    });
    const svc = new MobilityService(repo);
    const candidates = await svc.generatePostgisCandidates(
      { lat: 5.0, lon: -4.0 },
      { lat: 5.1, lon: -4.1 },
      { radiusM: 200, maxWalkingDistanceM: 500, maxCandidates: 3 },
    );
    assert.deepEqual(candidates, []);
  } finally {
    process.env.DATABASE_URL = originalDatabaseUrl;
  }
});

test("generatePostgisCandidates retourne tableau vide quand aucun segment transit", async () => {
  const originalDatabaseUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = "postgresql://mock/mock/mock";
  try {
    const { MobilityService } = require("../dist/mobility/mobility.service.js");
    const TransportRepository = require("../dist/mobility/transport.repository.js").TransportRepository;
    const repo = new TransportRepository();
    repo.pool.connect = async () => ({
      query: async (sql) => {
        if (sql.includes("ST_DWithin")) {
          return { rows: [{ id: "n1", name: "A", code: null, latitude: 5.3202, longitude: -4.02, distance_m: "55" }] };
        }
        return { rows: [] };
      },
      release: () => undefined,
    });
    repo.findTransitSegments = async () => [];
    const svc = new MobilityService(repo);
    const candidates = await svc.generatePostgisCandidates(
      { lat: 5.3201, lon: -4.02 },
      { lat: 5.3209, lon: -4.0193 },
      { radiusM: 500, maxWalkingDistanceM: 1000, maxCandidates: 5 },
    );
    assert.deepEqual(candidates, []);
  } finally {
    process.env.DATABASE_URL = originalDatabaseUrl;
  }
});

test("generatePostgisCandidates saute les segments avec geometrie invalide", async () => {
  const originalFetch = global.fetch;
  global.fetch = async () => ({
    ok: true,
    json: async () => ({
      trip: {
        summary: { length: 0.12, time: 96 },
        legs: [{ shape: { coordinates: [[-4.02, 5.3202], [-4.0194, 5.3208]] } }],
      },
    }),
  });
  const originalDatabaseUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = "postgresql://mock/mock/mock";
  try {
    const { MobilityService } = require("../dist/mobility/mobility.service.js");
    const TransportRepository = require("../dist/mobility/transport.repository.js").TransportRepository;
    const repo = new TransportRepository();
    repo.pool.connect = async () => ({
      query: async () => ({
        rows: [{ id: "n1", name: "A", code: null, latitude: 5.3202, longitude: -4.02, distance_m: "55" }],
      }),
      release: () => undefined,
    });
    repo.findTransitSegments = async () => [
      baseSegment({ geometry: { type: "LineString", coordinates: [[0, 0], [1, 1]] } }),
      baseSegment({ route_id: "r2", from_stop_id: "n1", from_latitude: 5.3202, from_longitude: -4.02, to_stop_id: "n2b", to_latitude: 5.3208, to_longitude: -4.0194, geometry: { type: "LineString", coordinates: [[-4.02, 5.3202], [-4.0194, 5.3208]] } }),
    ];
    const svc = new MobilityService(repo);
    const candidates = await svc.generatePostgisCandidates(
      { lat: 5.3201, lon: -4.02 },
      { lat: 5.3209, lon: -4.0193 },
      { radiusM: 500, maxWalkingDistanceM: 1000, maxCandidates: 5 },
    );
    assert.equal(candidates.length, 1);
    assert.equal(candidates[0].legs[1].route.id, "r2");
  } finally {
    global.fetch = originalFetch;
    process.env.DATABASE_URL = originalDatabaseUrl;
  }
});

test("generatePostgisCandidates saute les segments avec egress walk échoué", async () => {
  const originalFetch = global.fetch;
  global.fetch = async (_url, opts) => {
    const body = JSON.parse(opts.body);
    const from = body.locations[0];
    const to = body.locations[1];
    if (from.lat === 5.3208 && from.lon === -4.0194) {
      return { ok: true, json: async () => ({}) };
    }
    return {
      ok: true,
      json: async () => ({
        trip: {
          summary: { length: 0.12, time: 96 },
          legs: [{ shape: { coordinates: [[-4.02, 5.3202], [-4.0194, 5.3208]] } }],
        },
      }),
    };
  };
  const originalDatabaseUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = "postgresql://mock/mock/mock";
  try {
    const { MobilityService } = require("../dist/mobility/mobility.service.js");
    const TransportRepository = require("../dist/mobility/transport.repository.js").TransportRepository;
    const repo = new TransportRepository();
    repo.pool.connect = async () => ({
      query: async () => ({
        rows: [{ id: "n1", name: "A", code: null, latitude: 5.3202, longitude: -4.02, distance_m: "55" }],
      }),
      release: () => undefined,
    });
    repo.findTransitSegments = async () => [
      baseSegment({ route_id: "r1", to_stop_id: "bad_egress", to_latitude: 5.3208, to_longitude: -4.0194 }),
      baseSegment({ route_id: "r2", to_stop_id: "n2b", to_latitude: 5.3212, to_longitude: -4.0193, geometry: { type: "LineString", coordinates: [[-4.02, 5.3202], [-4.0195, 5.3205], [-4.0193, 5.3212]] } }),
    ];
    const svc = new MobilityService(repo);
    const candidates = await svc.generatePostgisCandidates(
      { lat: 5.3201, lon: -4.02 },
      { lat: 5.3210, lon: -4.0192 },
      { radiusM: 500, maxWalkingDistanceM: 1000, maxCandidates: 5 },
    );
    assert.equal(candidates.length, 1);
    assert.equal(candidates[0].legs[1].route.id, "r2");
  } finally {
    global.fetch = originalFetch;
    process.env.DATABASE_URL = originalDatabaseUrl;
  }
});

test("generatePostgisCandidates trie par durée puis par tarif", async () => {
  const originalFetch = global.fetch;
  global.fetch = async () => ({
    ok: true,
    json: async () => ({
      trip: {
        summary: { length: 0.12, time: 96 },
        legs: [{ shape: { coordinates: [[-4.02, 5.3202], [-4.0194, 5.3208]] } }],
      },
    }),
  });
  const originalDatabaseUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = "postgresql://mock/mock/mock";
  try {
    const { MobilityService } = require("../dist/mobility/mobility.service.js");
    const TransportRepository = require("../dist/mobility/transport.repository.js").TransportRepository;
    const repo = new TransportRepository();
    repo.pool.connect = async () => ({
      query: async () => ({
        rows: [{ id: "n1", name: "A", code: null, latitude: 5.3202, longitude: -4.02, distance_m: "55" }],
      }),
      release: () => undefined,
    });
    repo.findTransitSegments = async () => [
      baseSegment({ route_id: "slow_route", from_stop_id: "n1", from_latitude: 5.3202, from_longitude: -4.02, to_stop_id: "n2a", to_latitude: 5.3208, to_longitude: -4.0194, historical_fare: 300, data_status: "historical", geometry: { type: "LineString", coordinates: [[-4.02, 5.3202], [-4.0194, 5.3208]] } }),
      baseSegment({ route_id: "expensive_route", from_stop_id: "n1", from_latitude: 5.3202, from_longitude: -4.02, to_stop_id: "n2b", to_latitude: 5.3208, to_longitude: -4.0194, historical_fare: 900, data_status: "historical", geometry: { type: "LineString", coordinates: [[-4.02, 5.3202], [-4.0194, 5.3208]] } }),
    ];
    const svc = new MobilityService(repo);
    const candidates = await svc.generatePostgisCandidates(
      { lat: 5.3201, lon: -4.02 },
      { lat: 5.3209, lon: -4.0193 },
      { radiusM: 500, maxWalkingDistanceM: 1000, maxCandidates: 5 },
    );
    assert.equal(candidates.length, 2);
    const slower = candidates.find((c) => c.legs[1].route.id === "slow_route");
    const faster = candidates.find((c) => c.legs[1].route.id === "expensive_route");
    assert.ok(slower.summary.totalDurationSeconds <= faster.summary.totalDurationSeconds);
  } finally {
    global.fetch = originalFetch;
    process.env.DATABASE_URL = originalDatabaseUrl;
  }
});

test("generatePostgisCandidates les segments sont complets (3 jambes + métadonnées)", async () => {
  const originalFetch = global.fetch;
  global.fetch = async () => ({
    ok: true,
    json: async () => ({
      trip: {
        summary: { length: 0.12, time: 96 },
        legs: [{ shape: { coordinates: [[-4.02, 5.3202], [-4.0194, 5.3208]] } }],
      },
    }),
  });
  const originalDatabaseUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = "postgresql://mock/mock/mock";
  try {
    const { MobilityService } = require("../dist/mobility/mobility.service.js");
    const TransportRepository = require("../dist/mobility/transport.repository.js").TransportRepository;
    const repo = new TransportRepository();
    repo.pool.connect = async () => ({
      query: async () => ({
        rows: [{ id: "n1", name: "A", code: null, latitude: 5.3202, longitude: -4.02, distance_m: "55" }],
      }),
      release: () => undefined,
    });
    repo.findTransitSegments = async () => [baseSegment({})];
    const svc = new MobilityService(repo);
    const candidates = await svc.generatePostgisCandidates(
      { lat: 5.3201, lon: -4.02, name: "Origin" },
      { lat: 5.3209, lon: -4.0193, name: "Destination" },
      { radiusM: 500, maxWalkingDistanceM: 1000, maxCandidates: 5 },
    );
    assert.equal(candidates.length, 1);
    const c = candidates[0];
    assert.equal(c.source, "postgis");
    assert.equal(c.dataStatus, "historical");
    assert.equal(c.legs.length, 3);
    assert.equal(c.legs[0].mode, "WALK");
    assert.equal(c.legs[1].mode, "SOTRA_BUS");
    assert.equal(c.legs[2].mode, "WALK");
    assert.equal(c.legs[1].route.id, "r1");
    assert.equal(c.legs[1].route.longName, "Ligne Test");
    assert.equal(c.legs[1].fare, 500);
    assert.equal(c.legs[1].fareStatus, "historical");
    assert.ok(c.summary.walkingDistanceM > 0);
    assert.ok(c.summary.transitDistanceM > 0);
    assert.ok(c.summary.totalDistanceM > 0);
    assert.equal(c.summary.transfers, 0);
  } finally {
    global.fetch = originalFetch;
    process.env.DATABASE_URL = originalDatabaseUrl;
  }
});

test("generatePostgisCandidates cache les appels Valhalla pour les memes arrêts", async () => {
  let valhallaCalls = 0;
  const originalFetch = global.fetch;
  global.fetch = async (_url, opts) => {
    if (opts?.body) valhallaCalls++;
    return {
      ok: true,
      json: async () => ({
        trip: {
          summary: { length: 0.12, time: 96 },
          legs: [{ shape: { coordinates: [[-4.02, 5.3202], [-4.0194, 5.3208]] } }],
        },
      }),
    };
  };
  const originalDatabaseUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = "postgresql://mock/mock/mock";
  try {
    const { MobilityService } = require("../dist/mobility/mobility.service.js");
    const TransportRepository = require("../dist/mobility/transport.repository.js").TransportRepository;
    const repo = new TransportRepository();
    repo.pool.connect = async () => ({
      query: async () => ({
        rows: [{ id: "n1", name: "A", code: null, latitude: 5.3202, longitude: -4.02, distance_m: "55" }],
      }),
      release: () => undefined,
    });
    repo.findTransitSegments = async () => [
      baseSegment({ route_id: "r1", to_stop_id: "n2_shared", to_latitude: 5.3208, to_longitude: -4.0194 }),
      baseSegment({ route_id: "r2", to_stop_id: "n2_shared", to_latitude: 5.3208, to_longitude: -4.0194 }),
    ];
    const svc = new MobilityService(repo);
    const candidates = await svc.generatePostgisCandidates(
      { lat: 5.3201, lon: -4.02 },
      { lat: 5.3310, lon: -4.0239 },
      { radiusM: 500, maxWalkingDistanceM: 2000, maxCandidates: 5 },
    );
    assert.equal(candidates.length, 2);
    assert.ok(valhallaCalls <= 2, `expected at most 2 Valhalla calls (1 access + 1 egress), got ${valhallaCalls}`);
  } finally {
    global.fetch = originalFetch;
    process.env.DATABASE_URL = originalDatabaseUrl;
  }
});

test("buildJourneys sans budget utilisateur n'applique pas de contrainte budgétaire", async () => {
  const originalFetch = global.fetch;
  const originalDatabaseUrl = process.env.DATABASE_URL;
  let capturedBudget = null;
  global.fetch = async (url, opts) => {
    if (url.includes("/v1/recommendations/rank")) {
      const body = JSON.parse(opts.body);
      capturedBudget = body.budget;
      return {
        ok: true,
        json: async () => ({
          journeys: [{ id: "test-1", source: "postgis_multimodal", profile: "postgis-multimodal", price: 2000, legs: [] }],
          recommended_id: "test-1",
          source: "postgis_multimodal",
        }),
      };
    }
    return {
      ok: true,
      json: async () => ({
        trip: { summary: { length: 0.12, time: 96 }, legs: [{ shape: { coordinates: [[-4.02, 5.3201], [-4.0194, 5.3208]] } }] },
      }),
    };
  };
  try {
    process.env.SIRA_ALLOW_RANKING_FALLBACK = "true";
    const { MobilityService } = require("../dist/mobility/mobility.service.js");
    const TransportRepository = require("../dist/mobility/transport.repository.js").TransportRepository;
    process.env.DATABASE_URL = "postgresql://mock/mock/mock";
    const repo = new TransportRepository();
    repo.pool.connect = async () => ({
      query: async (sql) => {
        if (sql.includes("ST_DWithin")) {
          return { rows: [{ id: "n1", name: "A", code: null, latitude: 5.3202, longitude: -4.02, distance_m: "55" }] };
        }
        return { rows: [] };
      },
      release: () => undefined,
    });
    repo.findFirstTransitSegment = async () => ({
      route_id: "r1", short_name: "L1", long_name: "Ligne Test", mode: "GBAKA", operator: "TestOp",
      historical_fare: 2000, fare_status: "historical", data_status: "historical", confidence: 0.8,
      from_stop_id: "n1", from_stop_name: "A", from_stop_code: "A1", from_latitude: 5.3202, from_longitude: -4.02, from_distance_m: 0,
      to_stop_id: "n2", to_stop_name: "B", to_stop_code: "B1", to_latitude: 5.3208, to_longitude: -4.0194, to_distance_m: 0,
      geometry: { type: "LineString", coordinates: [[-4.02, 5.3202], [-4.0194, 5.3208]] },
    });
    const svc = new MobilityService(repo);
    const result = await svc.buildJourneys({
      origin: { lat: 5.3201, lon: -4.02, name: "Origin" },
      destination: { lat: 5.3209, lon: -4.0193, name: "Destination" },
    });
    assert.ok(capturedBudget !== null, "budget doit être envoyé à SIRA-MORE");
    assert.ok(capturedBudget > 100000, `budget envoyé doit être très élevé (pas 1500), reçu: ${capturedBudget}`);
    assert.ok(result.journeys.length > 0, "le trajet à 2000 FCFA doit être retourné sans contrainte budget");
  } finally {
    global.fetch = originalFetch;
    process.env.DATABASE_URL = originalDatabaseUrl;
  }
});

test("buildJourneys avec budget=1000 transmet le budget à SIRA-MORE", async () => {
  const originalFetch = global.fetch;
  const originalDatabaseUrl = process.env.DATABASE_URL;
  let capturedBudget = null;
  global.fetch = async (url, opts) => {
    if (url.includes("/v1/recommendations/rank")) {
      const body = JSON.parse(opts.body);
      capturedBudget = body.budget;
      return {
        ok: true,
        json: async () => ({
          journeys: [{ id: "test-1", source: "postgis_multimodal", profile: "postgis-multimodal", price: 2000, legs: [] }],
          recommended_id: "test-1",
          source: "postgis_multimodal",
        }),
      };
    }
    return {
      ok: true,
      json: async () => ({
        trip: { summary: { length: 0.12, time: 96 }, legs: [{ shape: { coordinates: [[-4.02, 5.3201], [-4.0194, 5.3208]] } }] },
      }),
    };
  };
  try {
    process.env.SIRA_ALLOW_RANKING_FALLBACK = "true";
    const { MobilityService } = require("../dist/mobility/mobility.service.js");
    const TransportRepository = require("../dist/mobility/transport.repository.js").TransportRepository;
    process.env.DATABASE_URL = "postgresql://mock/mock/mock";
    const repo = new TransportRepository();
    repo.pool.connect = async () => ({
      query: async (sql) => {
        if (sql.includes("ST_DWithin")) {
          return { rows: [{ id: "n1", name: "A", code: null, latitude: 5.3202, longitude: -4.02, distance_m: "55" }] };
        }
        return { rows: [] };
      },
      release: () => undefined,
    });
    repo.findFirstTransitSegment = async () => ({
      route_id: "r1", short_name: "L1", long_name: "Ligne Test", mode: "GBAKA", operator: "TestOp",
      historical_fare: 2000, fare_status: "historical", data_status: "historical", confidence: 0.8,
      from_stop_id: "n1", from_stop_name: "A", from_stop_code: "A1", from_latitude: 5.3202, from_longitude: -4.02, from_distance_m: 0,
      to_stop_id: "n2", to_stop_name: "B", to_stop_code: "B1", to_latitude: 5.3208, to_longitude: -4.0194, to_distance_m: 0,
      geometry: { type: "LineString", coordinates: [[-4.02, 5.3202], [-4.0194, 5.3208]] },
    });
    const svc = new MobilityService(repo);
    await svc.buildJourneys({
      origin: { lat: 5.3201, lon: -4.02, name: "Origin" },
      destination: { lat: 5.3209, lon: -4.0193, name: "Destination" },
      budget: 1000,
    });
    assert.equal(capturedBudget, 1000, "budget utilisateur doit être transmis à SIRA-MORE");
  } finally {
    global.fetch = originalFetch;
    process.env.DATABASE_URL = originalDatabaseUrl;
  }
});

test("buildJourneys sans preference utilise balanced par défaut", async () => {
  const originalFetch = global.fetch;
  const originalDatabaseUrl = process.env.DATABASE_URL;
  let capturedPreference = null;
  global.fetch = async (url, opts) => {
    if (url.includes("/v1/recommendations/rank")) {
      const body = JSON.parse(opts.body);
      capturedPreference = body.preference;
      return {
        ok: true,
        json: async () => ({
          journeys: [{ id: "test-1", source: "postgis_multimodal", profile: "postgis-multimodal", price: 500, legs: [] }],
          recommended_id: "test-1",
          source: "postgis_multimodal",
        }),
      };
    }
    return {
      ok: true,
      json: async () => ({
        trip: { summary: { length: 0.12, time: 96 }, legs: [{ shape: { coordinates: [[-4.02, 5.3201], [-4.0194, 5.3208]] } }] },
      }),
    };
  };
  try {
    process.env.SIRA_ALLOW_RANKING_FALLBACK = "true";
    const { MobilityService } = require("../dist/mobility/mobility.service.js");
    const TransportRepository = require("../dist/mobility/transport.repository.js").TransportRepository;
    process.env.DATABASE_URL = "postgresql://mock/mock/mock";
    const repo = new TransportRepository();
    repo.pool.connect = async () => ({
      query: async (sql) => {
        if (sql.includes("ST_DWithin")) {
          return { rows: [{ id: "n1", name: "A", code: null, latitude: 5.3202, longitude: -4.02, distance_m: "55" }] };
        }
        return { rows: [] };
      },
      release: () => undefined,
    });
    repo.findFirstTransitSegment = async () => ({
      route_id: "r1", short_name: "L1", long_name: "Ligne Test", mode: "GBAKA", operator: "TestOp",
      historical_fare: 500, fare_status: "historical", data_status: "historical", confidence: 0.8,
      from_stop_id: "n1", from_stop_name: "A", from_stop_code: "A1", from_latitude: 5.3202, from_longitude: -4.02, from_distance_m: 0,
      to_stop_id: "n2", to_stop_name: "B", to_stop_code: "B1", to_latitude: 5.3208, to_longitude: -4.0194, to_distance_m: 0,
      geometry: { type: "LineString", coordinates: [[-4.02, 5.3202], [-4.0194, 5.3208]] },
    });
    const svc = new MobilityService(repo);
    await svc.buildJourneys({
      origin: { lat: 5.3201, lon: -4.02, name: "Origin" },
      destination: { lat: 5.3209, lon: -4.0193, name: "Destination" },
    });
    assert.equal(capturedPreference, "balanced", "preference par défaut doit être balanced");
  } finally {
    global.fetch = originalFetch;
    process.env.DATABASE_URL = originalDatabaseUrl;
  }
});

test("buildJourneys avec preference=fast transmet fast à SIRA-MORE", async () => {
  const originalFetch = global.fetch;
  const originalDatabaseUrl = process.env.DATABASE_URL;
  let capturedPreference = null;
  global.fetch = async (url, opts) => {
    if (url.includes("/v1/recommendations/rank")) {
      const body = JSON.parse(opts.body);
      capturedPreference = body.preference;
      return {
        ok: true,
        json: async () => ({
          journeys: [{ id: "test-1", source: "postgis_multimodal", profile: "postgis-multimodal", price: 500, legs: [] }],
          recommended_id: "test-1",
          source: "postgis_multimodal",
        }),
      };
    }
    return {
      ok: true,
      json: async () => ({
        trip: { summary: { length: 0.12, time: 96 }, legs: [{ shape: { coordinates: [[-4.02, 5.3201], [-4.0194, 5.3208]] } }] },
      }),
    };
  };
  try {
    process.env.SIRA_ALLOW_RANKING_FALLBACK = "true";
    const { MobilityService } = require("../dist/mobility/mobility.service.js");
    const TransportRepository = require("../dist/mobility/transport.repository.js").TransportRepository;
    process.env.DATABASE_URL = "postgresql://mock/mock/mock";
    const repo = new TransportRepository();
    repo.pool.connect = async () => ({
      query: async (sql) => {
        if (sql.includes("ST_DWithin")) {
          return { rows: [{ id: "n1", name: "A", code: null, latitude: 5.3202, longitude: -4.02, distance_m: "55" }] };
        }
        return { rows: [] };
      },
      release: () => undefined,
    });
    repo.findFirstTransitSegment = async () => ({
      route_id: "r1", short_name: "L1", long_name: "Ligne Test", mode: "GBAKA", operator: "TestOp",
      historical_fare: 500, fare_status: "historical", data_status: "historical", confidence: 0.8,
      from_stop_id: "n1", from_stop_name: "A", from_stop_code: "A1", from_latitude: 5.3202, from_longitude: -4.02, from_distance_m: 0,
      to_stop_id: "n2", to_stop_name: "B", to_stop_code: "B1", to_latitude: 5.3208, to_longitude: -4.0194, to_distance_m: 0,
      geometry: { type: "LineString", coordinates: [[-4.02, 5.3202], [-4.0194, 5.3208]] },
    });
    const svc = new MobilityService(repo);
    await svc.buildJourneys({
      origin: { lat: 5.3201, lon: -4.02, name: "Origin" },
      destination: { lat: 5.3209, lon: -4.0193, name: "Destination" },
      preference: "fast",
    });
    assert.equal(capturedPreference, "fast", "preference utilisateur fast doit être transmise");
  } finally {
    global.fetch = originalFetch;
    process.env.DATABASE_URL = originalDatabaseUrl;
  }
});

test("liste les autres lignes qui font le même tronçon", () => {
  const feature = (lineId, code, coordinates, mode = "SOTRA_BUS") => ({
    properties: { line_id: lineId, code, name: `bus ${code}`, operator: "test", network: "test", sira_mode: mode, frequency: "10" },
    geometry: { type: "LineString", coordinates },
  });
  const graph = new TransportGraph([
    feature("L28", "28", [[-4, 5], [-3.99, 5], [-3.98, 5]]),
    feature("L85", "85", [[-4.0005, 5], [-3.99, 5.001], [-3.9805, 5]]),
    feature("G1", "", [[-4, 5.0005], [-3.98, 5.0005]], "GBAKA"),
    feature("L99", "99", [[-4, 5], [-3.95, 5.05]]),
  ]);
  const route = graph.route({ lon: -4, lat: 5 }, { lon: -3.98, lat: 5 }, "balanced", { maxAccessDistanceM: 100, serviceDate: new Date("2026-09-01T12:00:00Z") });
  assert.ok(route);
  assert.equal(route.legs.length, 1);
  const alternatives = route.legs[0].alternatives.map((line) => line.lineId);
  assert.ok(!alternatives.includes(route.legs[0].lineId));
  assert.ok(!alternatives.includes("L99"), "une ligne qui ne va pas au même arrêt n'est pas une alternative");
  assert.equal(alternatives.length, 2);
  // Le gbaka à 55 m peut maintenant être pris dès le départ : quel que soit le mode choisi, les alternatives du
  // même mode passent avant les autres.
  const modes = route.legs[0].alternatives.map((line) => line.mode);
  const firstOther = modes.findIndex((mode) => mode !== route.legs[0].mode);
  assert.ok(firstOther === -1 || modes.slice(firstOther).every((mode) => mode !== route.legs[0].mode), "le même mode passe en premier");
});

test("une ligne directe à quelques centaines de mètres est prise dès le départ", () => {
  // Avant : seule la ligne passant au point le plus proche pouvait être prise au départ. Une ligne directe à 400 m
  // était hors d'atteinte (au-delà des 350 m d'une correspondance à pied) et le trajet enchaînait les détours.
  const feature = (lineId, coordinates) => ({
    properties: { line_id: lineId, code: lineId, name: `bus ${lineId}`, operator: "test", network: "test", sira_mode: "SOTRA_BUS", frequency: "10" },
    geometry: { type: "LineString", coordinates },
  });
  const graph = new TransportGraph([
    feature("PRES", [[-4, 5], [-4, 5.03]]), // passe au départ mais part dans la mauvaise direction
    feature("DIRECT", [[-4.0036, 5], [-4.06, 5]]), // à 400 m du départ, va droit à destination
  ]);
  const route = graph.route({ lon: -4, lat: 5 }, { lon: -4.06, lat: 5 }, "fast", { serviceDate: new Date("2026-09-01T12:00:00Z") });
  assert.ok(route);
  assert.deepEqual(route.legs.map((leg) => leg.lineId), ["DIRECT"]);
  assert.ok(route.access.distanceKm > 0.35 && route.access.distanceKm < 0.45, "la marche jusqu'à la ligne est comptée");
});

test("la couche « Lignes SIRA » recolle les tronçons, simplifie le tracé et ne garde que nom, code et mode", () => {
  const { joinSegments, mapLayer, simplifyLine } = require("../dist/mobility/map-layer.js");
  assert.deepEqual(joinSegments([[[0, 0], [1, 0]], [[1, 0], [2, 0]], [[5, 5], [6, 5]]]), [[[0, 0], [1, 0], [2, 0]], [[5, 5], [6, 5]]]);
  // Un point à 1 m de la droite disparaît, un détour de 50 m reste.
  assert.deepEqual(simplifyLine([[0, 0], [0.001, 0.00001], [0.002, 0]]), [[0, 0], [0.002, 0]]);
  assert.equal(simplifyLine([[0, 0], [0.001, 0.0005], [0.002, 0]]).length, 3);
  const layer = mapLayer([{ properties: { code: "06", name: "bus 06", sira_mode: "SOTRA_BUS", frequency: "60" },
    geometry: { type: "MultiLineString", coordinates: [[[-4.0000001, 5.3], [-3.99, 5.3]], [[-3.99, 5.3], [-3.98, 5.3]]] } }]);
  assert.deepEqual(layer.features[0].properties, { code: "06", name: "bus 06", sira_mode: "SOTRA_BUS" });
  assert.deepEqual(layer.features[0].geometry.coordinates, [[[-4, 5.3], [-3.98, 5.3]]]);
});

// Chaque stratégie est sa propre recherche : « moins de correspondances » évite vraiment de changer et « équilibré »
// marche moins que « rapide », sur un réseau où la correspondance, le prix et la marche s'opposent. Sans elles, une
// demande ne trouvait souvent qu'un trajet par le réseau, et « Debout » restait vide.
test("searchOf : cinq recherches distinctes ; « moins de correspondances » et « équilibré » font leur travail", () => {
  const line = (line_id, sira_mode, coordinates) => ({ properties: { line_id, sira_mode, name: line_id }, geometry: { type: "LineString", coordinates } });
  const graph = new TransportGraph([
    line("direct-lent", "SOTRA_BUS", [[-4.02, 5.3], [-4.02, 5.33], [-3.99, 5.33], [-3.96, 5.3]]),
    line("rapide-1", "WORO_WORO", [[-4.0205, 5.3], [-4.0, 5.3], [-3.99, 5.3]]),
    line("rapide-2", "GBAKA", [[-3.9898, 5.3005], [-3.97, 5.3], [-3.9605, 5.3]]),
  ]);
  const route = (strategy) => graph.route({ lat: 5.2995, lon: -4.021 }, { lat: 5.2995, lon: -3.96 }, strategy, { maxAccessDistanceM: 800, maxTransferDistanceM: 400, serviceDate: new Date("2026-12-04T10:00:00Z") });
  assert.deepEqual(route("fast").legs.map((leg) => leg.lineId), ["rapide-1", "rapide-2"]);
  assert.deepEqual(["fast", "balanced", "cheap", "min_transfers", "min_walking"].map(searchOf), ["fast", "balanced", "cheap", "min_transfers", "min_walking"]);
  assert.deepEqual(route("min_transfers").legs.map((leg) => leg.lineId), ["direct-lent"]);
  assert.equal(route("min_transfers").transfers.length, 0);
  const walked = (journey) => journey.access.distanceKm + journey.egress.distanceKm + journey.transfers.reduce((sum, t) => sum + t.distanceKm, 0);
  assert.ok(walked(route("balanced")) <= walked(route("fast")));
  assert.deepEqual(route("fast"), route("fast"), "une recherche n'en change pas une autre");
});
