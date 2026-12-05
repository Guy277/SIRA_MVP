import { estimateFare, estimateWait, estimateWalkingDuration, isServiceOpen, rideMinutesRaw, type SiraTransportMode } from "./estimators";

export type Coordinate = [number, number];
export type AvoidArea = { lat: number; lon: number; radiusM: number };

export type TransportFeature = {
  id?: string;
  properties?: {
    line_id?: string; code?: string; name?: string; operator?: string; network?: string;
    mode?: string; raw_mode?: string; sira_mode?: string; colour?: string;
    frequency?: string; frequency_exceptions?: string; opening_hours?: string;
    frequency_raw?: string; opening_hours_raw?: string; freshness_status?: string;
    validation_status?: string; confidence_score?: number;
  };
  geometry?: { type?: string; coordinates?: unknown[] };
};

type LineMeta = {
  lineId: string; code?: string; name: string; operator: string; network: string; mode: SiraTransportMode;
  frequency?: string; frequencyExceptions?: string; openingHours?: string; sourceConfidence: number;
};
type Edge = LineMeta & { to: string; distanceKm: number };
type RidePrevious = { kind: "ride"; fromNode: string; edge: Edge };
type WalkPrevious = { kind: "walk"; fromNode: string; toNode: string; distanceKm: number; durationMinutes: number };
type Previous = RidePrevious | WalkPrevious;

// Another line serving the same boarding and alighting stops, so the traveller
// can take whichever comes first, as on the RATP "lines at this stop" list.
export type LineAlternative = { lineId: string; code?: string; name: string; mode: SiraTransportMode };
export type NetworkLeg = LineMeta & {
  alternatives: LineAlternative[];
  distanceKm: number; durationMinutes: number; durationP90: number; durationMethod: string;
  waitMinutes: number; waitP90: number; waitMethod: string; waitConfidence: number;
  price: number; priceP90: number; priceMethod: string; priceConfidence: number;
  coordinates: Coordinate[];
};
export type NetworkTransfer = {
  afterLegIndex: number; from: Coordinate; to: Coordinate; distanceKm: number;
  durationMinutes: number; interchangeBufferMinutes: number;
};
export type NetworkJourney = {
  access: { distanceKm: number; durationMinutes: number; coordinates: Coordinate[] };
  egress: { distanceKm: number; durationMinutes: number; coordinates: Coordinate[] };
  legs: NetworkLeg[]; transfers: NetworkTransfer[]; transferMinutes: number;
  distanceKm: number; durationMinutes: number; durationP90: number; price: number; priceP90: number;
  geometry: Coordinate[];
};

export type Strategy = "fast" | "balanced" | "cheap" | "min_transfers" | "min_walking";
// Each strategy has its own costs, so each is its own search (a journey request runs each once, mobility.service.ts):
// « cheap » counts the fare, « balanced » and « min_walking » the walk, « min_transfers » every change. Until
// 2026-12-05 « balanced » and « min_transfers » were the same search as « fast » (the change penalty never applied):
// a request then found one or two journeys by the network, too few for « Debout » to have a middle ground.
export const searchOf = (strategy: Strategy): Strategy => strategy;
// SIRA's own choices (2026-12-05), not measured values: one minute on foot weighs 3 in « balanced » (9 in
// « min_walking », as before) and each change adds 15 minutes in « min_transfers ».
const WALK_FACTOR: Record<Strategy, number> = { fast: 1, cheap: 1, min_transfers: 1, balanced: 3, min_walking: 9 };
const CHANGE_PENALTY_MINUTES = 15;

// Smallest priority first; two parallel arrays rather than one object per entry.
class MinHeap {
  private readonly priorities: number[] = [];
  private readonly states: number[] = [];
  push(priority: number, state: number) {
    let index = this.priorities.length;
    this.priorities.push(priority); this.states.push(state);
    while (index > 0) {
      const parent = (index - 1) >> 1;
      if (this.priorities[parent] <= priority) break;
      this.priorities[index] = this.priorities[parent]; this.states[index] = this.states[parent]; index = parent;
    }
    this.priorities[index] = priority; this.states[index] = state;
  }
  // The smallest priority, then pop() for its state.
  get top() { return this.priorities[0]; }
  pop(): number {
    const { priorities, states } = this;
    const first = states[0]; const priority = priorities.pop()!; const state = states.pop()!;
    const size = priorities.length;
    if (!size) return first;
    let index = 0;
    while (true) {
      const left = index * 2 + 1; const right = left + 1; let smallest = index; let best = priority;
      if (left < size && priorities[left] < best) { smallest = left; best = priorities[left]; }
      if (right < size && priorities[right] < best) smallest = right;
      if (smallest === index) break;
      priorities[index] = priorities[smallest]; states[index] = states[smallest]; index = smallest;
    }
    priorities[index] = priority; states[index] = state;
    return first;
  }
  get size() { return this.priorities.length; }
}

// The lines at a given minute of the day: running or not, what boarding costs (wait, and the fare for « cheap »), and the
// quickest ride between two neighbouring nodes whatever the line, aboard or still to board.
type Service = {
  lineOpen: Uint8Array; wait: Float64Array; fare: Float64Array;
  arrivals: { start: Int32Array; from: Int32Array; ride: Float64Array; board: Float64Array };
};
const MAX_KEPT = 64;
const MAX_TRANSFERS = 6;
function keep<T>(cache: Map<string, T>, key: string, build: () => T): T {
  const known = cache.get(key);
  if (known !== undefined) return known;
  const value = build();
  if (cache.size >= MAX_KEPT) cache.delete(cache.keys().next().value!);
  cache.set(key, value);
  return value;
}

// Positions of the values grouped by key (0 to keys - 1): those of key k are order[start[k]] to order[start[k + 1] - 1].
function groupBy(keyOfValue: Int32Array, keys: number) {
  const start = new Int32Array(keys + 1); const order = new Int32Array(keyOfValue.length);
  for (const key of keyOfValue) start[key + 1] += 1;
  for (let key = 0; key < keys; key += 1) start[key + 1] += start[key];
  const next = start.slice();
  keyOfValue.forEach((key, value) => { order[next[key]] = value; next[key] += 1; });
  return { start, order };
}

// The graph in numbers, built once. A « place » is a node with a line serving it (aboard that line), or a node on
// foot: before the first ride (START) or after a change (WALK). A search state is a place and a number of changes.
type Compact = {
  nodeKeys: string[]; nodeIndex: Map<string, number>; lineIds: string[]; lineEdge: Edge[];
  places: number; placeNode: Int32Array; placeLine: Int32Array; // line -1: on foot
  walkPlace: Int32Array; startPlace: Int32Array;
  edgeStart: Int32Array; edgeTarget: Int32Array; edgeLine: Int32Array; edgeMinutes: Float64Array; edges: Edge[];
};
type Transfers = {
  start: Int32Array; target: Int32Array; distanceKm: Float64Array; minutes: Float64Array;
  // The walks arriving at each node.
  arrivals: { start: Int32Array; from: Int32Array; minutes: Float64Array };
};

const keyOf = ([lon, lat]: Coordinate) => `${lon.toFixed(5)},${lat.toFixed(5)}`;
export const distanceKm = (a: Coordinate, b: Coordinate) => {
  const radians = (value: number) => value * Math.PI / 180;
  const dLat = radians(b[1] - a[1]); const dLon = radians(b[0] - a[0]);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(radians(a[1])) * Math.cos(radians(b[1])) * Math.sin(dLon / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
};
const lineMode = (properties: NonNullable<TransportFeature["properties"]>): SiraTransportMode => {
  const value = `${properties.sira_mode ?? ""} ${properties.raw_mode ?? properties.mode ?? ""} ${properties.network ?? ""}`.toLowerCase();
  if (/ferry|bateau|monbato|aqualine|stl/.test(value)) return "boat";
  if (/gbaka/.test(value)) return "gbaka";
  if (/woro|wôrô/.test(value)) return "woro";
  return "sotra";
};

export class TransportGraph {
  private readonly adjacency = new Map<string, Edge[]>();
  // Most visited states are already aboard a line. Keeping this secondary index
  // avoids scanning all overlapping services at every geometry vertex.
  private readonly lineAdjacency = new Map<string, Map<string, Edge[]>>();
  private readonly coordinates = new Map<string, Coordinate>();
  private readonly nodeLines = new Map<string, Set<string>>();
  private readonly lineMeta = new Map<string, LineMeta>();
  private readonly spatialGrid = new Map<string, string[]>();
  private compactGraph?: Compact;
  private readonly transfersByRadius = new Map<number, Transfers>();
  // Kept from one search to the next: a request runs several with the same ends and the same hour, and people
  // in the same room ask at the same time.
  private readonly distancesTo = new Map<string, Float64Array>();
  private readonly services = new Map<string, Service>();
  private readonly remainingTo = new Map<string, Float64Array>();
  private directedEdges = 0;
  private work?: { distances: Float64Array; previousState: Int32Array; previousStep: Int32Array; fewestChanges: Uint8Array; touched: number[] };
  private readonly nearbyNodeCache = new Map<string, Array<{ key: string; distanceKm: number }>>();
  private readonly gridDegrees = 0.003;
  private lastExploredStates = 0;

  constructor(features: TransportFeature[]) {
    for (const feature of features) this.addFeature(feature);
    for (const edges of this.adjacency.values()) this.directedEdges += edges.length;
    for (const [key, coordinate] of this.coordinates) {
      const bucket = this.gridKey(coordinate);
      if (!this.spatialGrid.has(bucket)) this.spatialGrid.set(bucket, []);
      this.spatialGrid.get(bucket)!.push(key);
    }
  }

  get stats() {
    return { nodes: this.coordinates.size, directedEdges: this.directedEdges, pedestrianTransferRadiusM: 350, lastExploredStates: this.lastExploredStates };
  }

  route(origin: { lat: number; lon: number }, destination: { lat: number; lon: number }, strategy: Strategy = "balanced", options: { maxAccessDistanceM?: number; maxTransferDistanceM?: number; maxTransfers?: number; serviceDate?: Date; avoidAreas?: AvoidArea[] } = {}): NetworkJourney | null {
    if (!this.coordinates.size) return null;
    const originCoordinate: Coordinate = [origin.lon, origin.lat]; const destinationCoordinate: Coordinate = [destination.lon, destination.lat];
    const graph = this.compact(); const { nodeKeys } = graph; const nodes = nodeKeys.length;
    const fromOrigin = this.kilometresTo(originCoordinate); const toDestination = this.kilometresTo(destinationCoordinate);
    const nearest = (kilometres: Float64Array) => { let best = 0; for (let node = 1; node < nodes; node += 1) if (kilometres[node] < kilometres[best]) best = node; return best; };
    const start = nearest(fromOrigin); const finish = nearest(toDestination);
    const maxAccessKm = (options.maxAccessDistanceM ?? 1500) / 1000;
    const maxTransferKm = Math.min(0.8, (options.maxTransferDistanceM ?? 350) / 1000);
    if (fromOrigin[start] > maxAccessKm || toDestination[finish] > maxAccessKm) return null;

    const walkFactor = WALK_FACTOR[strategy] ?? 1; const changePenalty = strategy === "min_transfers" ? CHANGE_PENALTY_MINUTES : 0;
    const accessCost = (d: number) => estimateWalkingDuration(d).value * walkFactor;
    // Nodes inside a community-reported blocking area cannot be ridden through,
    // transferred to or used as an exit.
    const avoided = this.nodesInside(options.avoidAreas ?? []);
    const blocked = new Uint8Array(nodes); for (const key of avoided) blocked[graph.nodeIndex.get(key)!] = 1;
    // Every node within the egress radius is an exit, so A* can leave the network even when
    // the geometrically nearest node is only reachable via a transfer.
    const exitCost = new Float64Array(nodes).fill(Number.POSITIVE_INFINITY); let exits = 0;
    for (let node = 0; node < nodes; node += 1) if (toDestination[node] <= maxAccessKm && !blocked[node]) { exitCost[node] = accessCost(toDestination[node]); exits += 1; }
    if (!exits) return null;

    // Access candidates mirror the egress ones: the nearest node of every line within
    // walking reach, each starting with its own walk. With only the single nearest node,
    // a dense area left a direct line 400 m away unreachable behind a closer one.
    // Lines are boarded within a realistic walk (600 m, about 8 minutes); starting from every
    // line up to the 1.5 km fallback radius multiplied the search until it gave up.
    const nearestPerLine = new Map<string, number>(); // line → node
    const boardingRadiusKm = Math.min(maxAccessKm, 0.6);
    for (let node = 0; node < nodes; node += 1) {
      if (blocked[node] || fromOrigin[node] > boardingRadiusKm) continue;
      for (const lineId of this.nodeLines.get(nodeKeys[node]) ?? []) {
        const best = nearestPerLine.get(lineId);
        if (best === undefined || fromOrigin[node] < fromOrigin[best]) nearestPerLine.set(lineId, node);
      }
    }
    const accessNodes = nearestPerLine.size ? new Set(nearestPerLine.values()) : new Set([start]);

    // The size of the search follows this number: a value from outside cannot make it explode.
    const asked = options.maxTransfers ?? 3;
    const maxTransfers = Number.isFinite(asked) ? Math.max(0, Math.min(MAX_TRANSFERS, Math.floor(asked))) : 3;
    const serviceDate = options.serviceDate ?? new Date();
    const changes = this.transfers(maxTransferKm); const levels = maxTransfers + 1;
    const { placeNode, placeLine, walkPlace, startPlace, edgeStart, edgeTarget, edgeLine, edgeMinutes } = graph;
    const { lineOpen, wait: boardingMinutes, fare: farePenalty, arrivals } = this.serviceAt(graph, serviceDate, strategy === "cheap");
    // What is left at the very least, from each node aboard (0 to nodes - 1) and on foot (nodes and after).
    // The change penalty is left out: what is left stays a lower bound, so the search still finds the best journey.
    const search = () => this.remainingMinutes(graph, changes, arrivals, exitCost, blocked, walkFactor);
    // Many people in one room go to the same few places.
    const remaining = avoided.size ? search()
      : keep(this.remainingTo, [destinationCoordinate, maxAccessKm, maxTransferKm, strategy, serviceDate.getUTCHours(), serviceDate.getUTCMinutes()].join("|"), search);
    const { distances, previousState, previousStep, fewestChanges, touched } = this.workspace(graph.places);
    const heap = new MinHeap();
    for (const node of accessNodes) {
      const state = startPlace[node] * levels; const cost = accessCost(fromOrigin[node]);
      if (remaining[nodes + node] === Number.POSITIVE_INFINITY) continue;
      distances[state] = cost; previousState[state] = -1; touched.push(state); heap.push(cost + remaining[nodes + node], state);
    }
    let finishState = -1; let bestEgressDistKm = Number.POSITIVE_INFINITY; let bestTotal = Number.POSITIVE_INFINITY; let explored = 0;
    while (heap.size && explored < 180_000) {
      const priority = heap.top; const state = heap.pop();
      // What is left is never overestimated, so no other state can beat the best exit found.
      if (priority >= bestTotal) break;
      const place = Math.floor(state / levels); const changesMade = state - place * levels;
      // Already here as early with no more changes: whatever comes next was possible from there.
      if (changesMade >= fewestChanges[place]) continue;
      fewestChanges[place] = changesMade; explored += 1;
      const currentDistance = distances[state];
      const node = placeNode[place]; const aboard = placeLine[place] >= 0;
      // Every egress candidate reached while riding is a possible exit; its cost
      // includes the final walk so a closer stop further down the line can win.
      if (aboard && exitCost[node] !== Number.POSITIVE_INFINITY) {
        const reached = currentDistance + exitCost[node];
        if (reached < bestTotal) { bestTotal = reached; finishState = state; bestEgressDistKm = toDestination[node]; }
      }
      // A line switch is only valid after a distinct, preselected walking connector: aboard, only the same line's edges.
      for (let edge = edgeStart[place]; edge < edgeStart[place + 1]; edge += 1) {
        const line = edgeLine[edge]; const target = edgeTarget[edge]; const to = placeNode[target];
        if (!lineOpen[line] || blocked[to] || remaining[to] === Number.POSITIVE_INFINITY) continue;
        const nextDistance = currentDistance + edgeMinutes[edge] + (aboard ? 0 : boardingMinutes[line]) + (aboard ? 0 : farePenalty[line]);
        const next = target * levels + changesMade;
        if (nextDistance < distances[next] && changesMade < fewestChanges[target]) {
          if (distances[next] === Number.POSITIVE_INFINITY) touched.push(next);
          distances[next] = nextDistance; previousState[next] = state; previousStep[next] = edge; heap.push(nextDistance + remaining[to], next);
        }
      }
      if (aboard && changesMade < maxTransfers) {
        for (let change = changes.start[place]; change < changes.start[place + 1]; change += 1) {
          const to = changes.target[change];
          if (blocked[to] || remaining[nodes + to] === Number.POSITIVE_INFINITY) continue;
          const minutes = changes.minutes[change];
          const nextDistance = currentDistance + minutes * walkFactor + 2 + changePenalty;
          const next = walkPlace[to] * levels + changesMade + 1;
          if (nextDistance < distances[next]) {
            if (distances[next] === Number.POSITIVE_INFINITY) touched.push(next);
            distances[next] = nextDistance; previousState[next] = state; previousStep[next] = -1 - change; heap.push(nextDistance + remaining[nodes + to], next);
          }
        }
      }
    }
    this.lastExploredStates = explored;
    if (finishState < 0) return null;
    const nodeOf = (state: number) => graph.nodeKeys[placeNode[Math.floor(state / levels)]];
    const path: Previous[] = []; let current = finishState;
    while (previousState[current] >= 0) {
      const from = previousState[current]; const step = previousStep[current];
      path.push(step >= 0
        ? { kind: "ride", fromNode: nodeOf(from), edge: graph.edges[step] }
        : { kind: "walk", fromNode: nodeOf(from), toNode: nodeOf(current), distanceKm: changes.distanceKm[-1 - step], durationMinutes: changes.minutes[-1 - step] });
      current = from;
    }
    path.reverse();
    const accessNodeKey = nodeOf(current);
    const accessDistKm = fromOrigin[graph.nodeIndex.get(accessNodeKey)!];

    const legs: NetworkLeg[] = []; const transfers: NetworkTransfer[] = []; let pendingWalk: WalkPrevious | null = null;
    for (const step of path) {
      if (step.kind === "walk") { pendingWalk = step; continue; }
      const from = this.coordinates.get(step.fromNode)!; const to = this.coordinates.get(step.edge.to)!; const active = legs[legs.length - 1];
      if (!active || active.lineId !== step.edge.lineId) {
        if (active) {
          transfers.push({ afterLegIndex: legs.length - 1, from: pendingWalk ? this.coordinates.get(pendingWalk.fromNode)! : from, to: pendingWalk ? this.coordinates.get(pendingWalk.toNode)! : from, distanceKm: pendingWalk?.distanceKm ?? 0, durationMinutes: pendingWalk?.durationMinutes ?? 0, interchangeBufferMinutes: 2 });
        }
        const wait = estimateWait(step.edge.mode, step.edge.frequency, step.edge.frequencyExceptions, serviceDate); const rawRide = rideMinutesRaw(step.edge.mode, step.edge.distanceKm);
        legs.push({ ...step.edge, distanceKm: step.edge.distanceKm, durationMinutes: rawRide, durationP90: rawRide * 1.35, durationMethod: "mode_speed_prior", waitMinutes: wait.value, waitP90: wait.p90, waitMethod: wait.method, waitConfidence: wait.confidence, price: 0, priceP90: 0, priceMethod: "historical_mode_fare_prior", priceConfidence: 0, coordinates: [from, to], alternatives: [] });
        pendingWalk = null;
      } else {
        const rawRide = rideMinutesRaw(step.edge.mode, step.edge.distanceKm);
        active.distanceKm += step.edge.distanceKm; active.durationMinutes += rawRide; active.durationP90 += rawRide * 1.35; active.coordinates.push(to);
      }
    }
    for (const leg of legs) {
      leg.distanceKm = Number(leg.distanceKm.toFixed(2)); const price = estimateFare(leg.mode, leg.distanceKm, leg.lineId);
      leg.durationMinutes = Math.max(1, Math.round(leg.durationMinutes));
      leg.durationP90 = Math.max(2, Math.round(leg.durationP90));
      leg.price = price.value; leg.priceP90 = price.p90; leg.priceMethod = price.method; leg.priceConfidence = price.confidence;
      leg.alternatives = this.sameStretchLines(leg, serviceDate);
    }

    const accessWalk = estimateWalkingDuration(accessDistKm);
    // Determine actual egress node from the finishState (may differ from finish.key)
    const egressNodeKey = nodeOf(finishState);
    const egressDistKm = bestEgressDistKm;
    const egressWalk = estimateWalkingDuration(egressDistKm);
    const transferMinutes = transfers.reduce((sum, transfer) => sum + transfer.durationMinutes + transfer.interchangeBufferMinutes, 0);
    const transferP90 = transfers.reduce((sum, transfer) => sum + estimateWalkingDuration(transfer.distanceKm).p90 + transfer.interchangeBufferMinutes, 0);
    const transitMinutes = legs.reduce((sum, leg) => sum + leg.durationMinutes + leg.waitMinutes, 0);
    const transitP90 = legs.reduce((sum, leg) => sum + leg.durationP90 + leg.waitP90, 0);
    const rideGeometry = legs.flatMap((leg, index) => index === 0 ? leg.coordinates : leg.coordinates.slice(1));
    return {
      access: { distanceKm: Number(accessDistKm.toFixed(3)), durationMinutes: accessWalk.value, coordinates: [originCoordinate, this.coordinates.get(accessNodeKey)!] },
      egress: { distanceKm: Number(egressDistKm.toFixed(3)), durationMinutes: egressWalk.value, coordinates: [this.coordinates.get(egressNodeKey)!, destinationCoordinate] },
      legs, transfers, transferMinutes,
      distanceKm: Number((accessDistKm + egressDistKm + legs.reduce((sum, leg) => sum + leg.distanceKm, 0) + transfers.reduce((sum, transfer) => sum + transfer.distanceKm, 0)).toFixed(2)),
      durationMinutes: accessWalk.value + egressWalk.value + transferMinutes + transitMinutes,
      durationP90: accessWalk.p90 + egressWalk.p90 + transferP90 + transitP90,
      price: legs.reduce((sum, leg) => sum + leg.price, 0), priceP90: legs.reduce((sum, leg) => sum + leg.priceP90, 0), geometry: rideGeometry,
    };
  }

  private addFeature(feature: TransportFeature) {
    if (!feature.geometry?.coordinates || !feature.properties) return;
    const properties = feature.properties;
    // Line codes are numbers in part of the source data.
    const meta: LineMeta = { lineId: properties.line_id ?? String(feature.id ?? properties.name ?? "unknown"), code: String(properties.code ?? "").trim() || undefined, name: properties.name ?? "Ligne de transport", operator: properties.operator ?? "Opérateur non renseigné", network: properties.network ?? "Réseau non renseigné", mode: lineMode(properties), frequency: properties.frequency ?? properties.frequency_raw, frequencyExceptions: properties.frequency_exceptions, openingHours: properties.opening_hours ?? properties.opening_hours_raw, sourceConfidence: properties.confidence_score ?? 0.5 };
    this.lineMeta.set(meta.lineId, meta);
    const lines = feature.geometry.type === "MultiLineString" ? feature.geometry.coordinates : [feature.geometry.coordinates];
    for (const candidate of lines) {
      if (!Array.isArray(candidate)) continue;
      const line = candidate.filter((coordinate): coordinate is Coordinate => Array.isArray(coordinate) && coordinate.length >= 2 && Number.isFinite(coordinate[0]) && Number.isFinite(coordinate[1]));
      for (let index = 1; index < line.length; index += 1) this.addEdge(line[index - 1], line[index], meta);
    }
  }
  private addEdge(from: Coordinate, to: Coordinate, meta: LineMeta) {
    const fromKey = keyOf(from); const toKey = keyOf(to); if (fromKey === toKey) return;
    this.coordinates.set(fromKey, from); this.coordinates.set(toKey, to);
    if (!this.adjacency.has(fromKey)) this.adjacency.set(fromKey, []); if (!this.adjacency.has(toKey)) this.adjacency.set(toKey, []);
    if (!this.lineAdjacency.has(fromKey)) this.lineAdjacency.set(fromKey, new Map()); if (!this.lineAdjacency.has(toKey)) this.lineAdjacency.set(toKey, new Map());
    if (!this.nodeLines.has(fromKey)) this.nodeLines.set(fromKey, new Set()); if (!this.nodeLines.has(toKey)) this.nodeLines.set(toKey, new Set());
    this.nodeLines.get(fromKey)!.add(meta.lineId); this.nodeLines.get(toKey)!.add(meta.lineId);
    const edgeDistance = distanceKm(from, to);
    const forward = { ...meta, to: toKey, distanceKm: edgeDistance }; const backward = { ...meta, to: fromKey, distanceKm: edgeDistance };
    this.adjacency.get(fromKey)!.push(forward); this.adjacency.get(toKey)!.push(backward);
    const fromLines = this.lineAdjacency.get(fromKey)!; const toLines = this.lineAdjacency.get(toKey)!;
    if (!fromLines.has(meta.lineId)) fromLines.set(meta.lineId, []); if (!toLines.has(meta.lineId)) toLines.set(meta.lineId, []);
    fromLines.get(meta.lineId)!.push(forward); toLines.get(meta.lineId)!.push(backward);
  }
  // Lines that stop within a short walk of both ends of a leg and are running
  // at that time. Same mode first, then by line code.
  private sameStretchLines(leg: NetworkLeg, serviceDate: Date): LineAlternative[] {
    const linesNear = (coordinate: Coordinate) => {
      const key = keyOf(coordinate); const lines = new Set(this.nodeLines.get(key) ?? []);
      for (const nearby of this.nearbyNodes(key, 0.25)) for (const line of this.nodeLines.get(nearby.key) ?? []) lines.add(line);
      return lines;
    };
    const boarding = linesNear(leg.coordinates[0]); const alighting = linesNear(leg.coordinates[leg.coordinates.length - 1]);
    const alternatives: LineAlternative[] = [];
    for (const lineId of boarding) {
      if (lineId === leg.lineId || !alighting.has(lineId)) continue;
      const meta = this.lineMeta.get(lineId);
      if (!meta || !isServiceOpen(meta.openingHours, serviceDate)) continue;
      alternatives.push({ lineId, code: meta.code, name: meta.name, mode: meta.mode });
    }
    return alternatives
      .sort((a, b) => Number(b.mode === leg.mode) - Number(a.mode === leg.mode) || (a.code ?? "~").localeCompare(b.code ?? "~", "fr", { numeric: true }))
      .slice(0, 6);
  }
  private nodesInside(areas: AvoidArea[]) {
    const inside = new Set<string>();
    if (!areas.length) return inside;
    for (const [key, coordinate] of this.coordinates) {
      if (areas.some((area) => distanceKm(coordinate, [area.lon, area.lat]) * 1000 <= area.radiusM)) inside.add(key);
    }
    return inside;
  }
  private gridKey([lon, lat]: Coordinate) { return `${Math.floor(lon / this.gridDegrees)},${Math.floor(lat / this.gridDegrees)}`; }
  // Precomputes walking-transfer neighbours so the first journey request after
  // startup is not several times slower than the following ones.
  warmUp(radiusKm = 0.8) {
    for (const key of this.coordinates.keys()) this.nearbyNodes(key, radiusKm);
    this.transfers(radiusKm);
  }
  private compact(): Compact {
    if (this.compactGraph) return this.compactGraph;
    const nodeKeys = [...this.coordinates.keys()]; const nodeIndex = new Map(nodeKeys.map((key, index) => [key, index]));
    const lineIds = [...this.lineMeta.keys()]; const lineIndex = new Map(lineIds.map((id, index) => [id, index]));
    const lineEdge: Edge[] = new Array(lineIds.length);
    const placeNode: number[] = []; const placeLine: number[] = []; const placeOf = new Map<string, number>();
    nodeKeys.forEach((key, node) => {
      for (const id of this.nodeLines.get(key) ?? []) { placeOf.set(`${node}|${lineIndex.get(id)}`, placeNode.length); placeNode.push(node); placeLine.push(lineIndex.get(id)!); }
    });
    const onFoot = () => Int32Array.from(nodeKeys, (_, node) => { placeNode.push(node); placeLine.push(-1); return placeNode.length - 1; });
    const walkPlace = onFoot(); const startPlace = onFoot();
    const edges: Edge[] = []; const edgeStart = new Int32Array(placeNode.length + 1);
    placeNode.forEach((node, place) => {
      edgeStart[place] = edges.length;
      const key = nodeKeys[node]; const line = placeLine[place];
      for (const edge of (line < 0 ? this.adjacency.get(key) : this.lineAdjacency.get(key)?.get(lineIds[line])) ?? []) edges.push(edge);
    });
    edgeStart[placeNode.length] = edges.length;
    const edgeLine = Int32Array.from(edges, (edge) => { const line = lineIndex.get(edge.lineId)!; lineEdge[line] ??= edge; return line; });
    this.compactGraph = {
      nodeKeys, nodeIndex, lineIds, lineEdge, places: placeNode.length, placeNode: Int32Array.from(placeNode), placeLine: Int32Array.from(placeLine), walkPlace, startPlace, edges, edgeStart, edgeLine,
      edgeTarget: Int32Array.from(edges, (edge, index) => placeOf.get(`${nodeIndex.get(edge.to)}|${edgeLine[index]}`)!),
      edgeMinutes: Float64Array.from(edges, (edge) => rideMinutesRaw(edge.mode, edge.distanceKm)),
    };
    return this.compactGraph;
  }
  // Opening hours and waits depend on the minute of the day only (estimators.ts), fares on the line.
  private serviceAt(graph: Compact, date: Date, cheap: boolean): Service {
    return keep(this.services, `${date.getUTCHours()}:${date.getUTCMinutes()}|${cheap}`, () => {
      const lines = graph.lineIds.length; const nodes = graph.nodeKeys.length;
      const lineOpen = new Uint8Array(lines); const wait = new Float64Array(lines); const fare = new Float64Array(lines);
      graph.lineEdge.forEach((edge, line) => {
        lineOpen[line] = isServiceOpen(edge.openingHours, date) ? 1 : 0;
        wait[line] = estimateWait(edge.mode, edge.frequency, edge.frequencyExceptions, date).value;
        if (cheap) fare[line] = estimateFare(edge.mode, 5, edge.lineId).value / 100 * 3.5;
      });
      const pairs = new Map<number, { from: number; to: number; ride: number; board: number }>();
      for (let from = 0; from < nodes; from += 1) {
        for (let edge = graph.edgeStart[graph.walkPlace[from]]; edge < graph.edgeStart[graph.walkPlace[from] + 1]; edge += 1) {
          const line = graph.edgeLine[edge];
          if (!lineOpen[line]) continue;
          const to = graph.placeNode[graph.edgeTarget[edge]]; const ride = graph.edgeMinutes[edge]; const board = ride + wait[line] + fare[line];
          const pair = pairs.get(from * nodes + to);
          if (!pair) pairs.set(from * nodes + to, { from, to, ride, board });
          else { pair.ride = Math.min(pair.ride, ride); pair.board = Math.min(pair.board, board); }
        }
      }
      const rides = [...pairs.values()]; const { start, order } = groupBy(Int32Array.from(rides, (pair) => pair.to), nodes);
      return { lineOpen, wait, fare, arrivals: { start, from: Int32Array.from(order, (index) => rides[index].from), ride: Float64Array.from(order, (index) => rides[index].ride), board: Float64Array.from(order, (index) => rides[index].board) } };
    });
  }
  // Same arrays for every search (one at a time), large: only what the last one wrote is cleared.
  private workspace(places: number) {
    const work = this.work ??= {
      distances: new Float64Array(places * (MAX_TRANSFERS + 1)).fill(Number.POSITIVE_INFINITY), previousState: new Int32Array(places * (MAX_TRANSFERS + 1)),
      previousStep: new Int32Array(places * (MAX_TRANSFERS + 1)), // edge number, or -1 - transfer number
      fewestChanges: new Uint8Array(places), touched: [],
    };
    for (const state of work.touched) work.distances[state] = Number.POSITIVE_INFINITY;
    work.touched.length = 0; work.fewestChanges.fill(255);
    return work;
  }
  private kilometresTo(point: Coordinate) {
    return keep(this.distancesTo, point.join(","), () => Float64Array.from(this.coordinates.values(), (coordinate) => distanceKm(coordinate, point)));
  }
  // The least time left to the destination from every node, changes not counted and any line boarded at will: never
  // more than the real one. With it the search goes straight to the destination (5 to 100 times fewer states than with
  // the distance as the crow flies). Backwards from the exits: aboard (node) and on foot (nodes + node, still to board).
  private remainingMinutes(graph: Compact, changes: Transfers, arrivals: Service["arrivals"], exitCost: Float64Array, blocked: Uint8Array, walkFactor: number) {
    const nodes = graph.nodeKeys.length;
    const least = new Float64Array(nodes * 2).fill(Number.POSITIVE_INFINITY); const done = new Uint8Array(nodes * 2); const heap = new MinHeap();
    const reach = (state: number, minutes: number) => { if (minutes < least[state]) { least[state] = minutes; heap.push(minutes, state); } };
    for (let node = 0; node < nodes; node += 1) if (exitCost[node] !== Number.POSITIVE_INFINITY && !blocked[node]) reach(node, exitCost[node]);
    while (heap.size) {
      const state = heap.pop();
      if (done[state]) continue;
      done[state] = 1;
      const minutes = least[state];
      if (state < nodes) {
        if (blocked[state]) continue;
        const { start, from, ride, board } = arrivals;
        for (let arrival = start[state]; arrival < start[state + 1]; arrival += 1) {
          reach(from[arrival], minutes + ride[arrival]);
          reach(nodes + from[arrival], minutes + board[arrival]);
        }
      } else {
        const node = state - nodes; const { start, from, minutes: walk } = changes.arrivals;
        if (blocked[node]) continue;
        for (let arrival = start[node]; arrival < start[node + 1]; arrival += 1) reach(from[arrival], minutes + walk[arrival] * walkFactor + 2);
      }
    }
    // A hair more (under a thousandth of a second): between two equal ways, the one nearest its end comes first, instead
    // of following every equivalent line side by side.
    for (let state = 0; state < least.length; state += 1) least[state] *= 1 + 1e-9;
    return least;
  }
  // From each node aboard a line: the 3 nearest nodes of other lines within the radius.
  private transfers(radiusKm: number): Transfers {
    const known = this.transfersByRadius.get(radiusKm);
    if (known) return known;
    const graph = this.compact(); const start = new Int32Array(graph.places + 1); const target: number[] = []; const km: number[] = [];
    for (let place = 0; place < graph.places; place += 1) {
      start[place] = target.length;
      if (graph.placeLine[place] < 0) continue;
      const line = graph.lineIds[graph.placeLine[place]]; let kept = 0;
      for (const candidate of this.nearbyNodes(graph.nodeKeys[graph.placeNode[place]], radiusKm)) {
        if (this.nodeLines.get(candidate.key)?.has(line)) continue;
        target.push(graph.nodeIndex.get(candidate.key)!); km.push(candidate.distanceKm);
        if ((kept += 1) === 3) break;
      }
    }
    start[graph.places] = target.length;
    const minutes = Float64Array.from(km, (d) => estimateWalkingDuration(d).value);
    const pairs = new Map<number, { from: number; to: number; minutes: number }>();
    for (let place = 0; place < graph.places; place += 1) {
      const from = graph.placeNode[place];
      for (let change = start[place]; change < start[place + 1]; change += 1) pairs.set(from * graph.nodeKeys.length + target[change], { from, to: target[change], minutes: minutes[change] });
    }
    const walks = [...pairs.values()]; const grouped = groupBy(Int32Array.from(walks, (walk) => walk.to), graph.nodeKeys.length);
    const built: Transfers = {
      start, target: Int32Array.from(target), distanceKm: Float64Array.from(km), minutes,
      arrivals: { start: grouped.start, from: Int32Array.from(grouped.order, (walk) => walks[walk].from), minutes: Float64Array.from(grouped.order, (walk) => walks[walk].minutes) },
    };
    this.transfersByRadius.set(radiusKm, built);
    return built;
  }
  private nearbyNodes(nodeKey: string, radiusKm: number) {
    const nearbyKey = `${nodeKey}|${radiusKm.toFixed(3)}`;
    let nearby = this.nearbyNodeCache.get(nearbyKey);
    if (!nearby) {
      const coordinate = this.coordinates.get(nodeKey)!; const [cellLon, cellLat] = this.gridKey(coordinate).split(",").map(Number); const candidates: Array<{ key: string; distanceKm: number }> = [];
      for (let lonOffset = -2; lonOffset <= 2; lonOffset += 1) for (let latOffset = -2; latOffset <= 2; latOffset += 1) {
        for (const candidateKey of this.spatialGrid.get(`${cellLon + lonOffset},${cellLat + latOffset}`) ?? []) {
          if (candidateKey === nodeKey) continue;
          const candidateDistance = distanceKm(coordinate, this.coordinates.get(candidateKey)!);
          if (candidateDistance > 0.005 && candidateDistance <= radiusKm) candidates.push({ key: candidateKey, distanceKm: candidateDistance });
        }
      }
      candidates.sort((left, right) => left.distanceKm - right.distanceKm);
      nearby = candidates;
      this.nearbyNodeCache.set(nearbyKey, nearby);
    }
    return nearby;
  }
}
