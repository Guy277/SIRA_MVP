// What goes with a price paid, so SIRA can learn the usual price of a stretch and what makes it move
// (docs/prix-terrain.md): the line's two stops, the distance, the price announced, the confirmed incidents.
// Never the traveller's own position. No import of the app here: tested alone (tests/fare-context.test.mjs).
type Stop = { name: string } | null | undefined;
type RideLeg = { price: number; geometry: [number, number][]; board_stop?: Stop; alight_stop?: Stop };
export type FareStop = { name?: string; lat: number; lon: number };
export type FareContext = { board?: FareStop; alight?: FareStop; distance_km?: number; estimated_fcfa?: number; incidents?: number };

const kilometres = ([lonA, latA]: [number, number], [lonB, latB]: [number, number]) => {
  const rad = Math.PI / 180;
  const h = Math.sin(((latB - latA) * rad) / 2) ** 2 + Math.cos(latA * rad) * Math.cos(latB * rad) * Math.sin(((lonB - lonA) * rad) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
};
const stop = (named: Stop, point: [number, number] | undefined): FareStop | undefined => point && {
  ...(named?.name ? { name: named.name.slice(0, 120) } : {}), lat: Number(point[1].toFixed(5)), lon: Number(point[0].toFixed(5)),
};

// incidents: how many confirmed ones touch the journey; null when the reports could not be read.
export function fareContext(leg: RideLeg, incidents: number | null): FareContext {
  const line = leg.geometry ?? [];
  const km = line.slice(1).reduce((sum, point, index) => sum + kilometres(line[index], point), 0);
  return {
    board: stop(leg.board_stop, line[0]),
    alight: stop(leg.alight_stop, line[line.length - 1]),
    ...(km > 0 ? { distance_km: Number(km.toFixed(2)) } : {}),
    ...(leg.price > 0 ? { estimated_fcfa: leg.price } : {}),
    ...(incidents === null ? {} : { incidents }),
  };
}

// « Siporex → Adjamé Liberté », when both stops have a name.
export const fareStretch = (leg: RideLeg) => leg.board_stop?.name && leg.alight_stop?.name ? `${leg.board_stop.name} → ${leg.alight_stop.name}` : null;

// A bus ticket or a boat is paid once; a gbaka or a wôrô-wôrô sometimes stops halfway and asks again.
export const mayBeSplit = (mode: string) => mode === 'gbaka' || mode === 'woro';
