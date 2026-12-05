import assert from 'node:assert/strict';
import test from 'node:test';
import { fareContext, fareStretch, mayBeSplit } from '../lib/fare-context-core.ts';

const leg = { price: 400, geometry: [[-4.0741234, 5.356], [-4.05, 5.356], [-4.025, 5.35]], board_stop: { name: 'Siporex', on_line: true }, alight_stop: { name: 'Adjamé Liberté', on_line: true } };

test('un prix part avec ses deux arrêts, la distance, le prix annoncé et les incidents', () => {
  const context = fareContext(leg, 1);
  assert.deepEqual(context.board, { name: 'Siporex', lat: 5.356, lon: -4.07412 });
  assert.deepEqual(context.alight, { name: 'Adjamé Liberté', lat: 5.35, lon: -4.025 });
  assert.ok(Math.abs(context.distance_km - 5.52) < 0.1, String(context.distance_km));
  assert.equal(context.estimated_fcfa, 400);
  assert.equal(context.incidents, 1);
  assert.equal(fareStretch(leg), 'Siporex → Adjamé Liberté');
});

test('rien n\'est inventé quand une information manque', () => {
  assert.deepEqual(fareContext({ price: 0, geometry: [] }, null), { board: undefined, alight: undefined });
  assert.equal('name' in fareContext({ ...leg, board_stop: null }, 0).board, false);
  assert.equal(fareContext(leg, 0).incidents, 0);
  assert.equal(fareStretch({ ...leg, alight_stop: null }), null);
});

test('la ligne coupée en deux ne concerne que les gbakas et les wôrô-wôrô', () => {
  assert.deepEqual(['gbaka', 'woro', 'sotra', 'boat', 'taxi'].map(mayBeSplit), [true, true, false, false, false]);
});
