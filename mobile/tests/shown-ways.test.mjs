import assert from 'node:assert/strict';
import test from 'node:test';
import { andList, shownWays } from '../lib/shown-ways-core.ts';

const journeys = [{ id: 'bus' }, { id: 'gbaka' }, { id: 'taxi' }];

test('la voix compte les blocs montrés, pas tous les trajets reçus (vu le 2026-12-05 : « 3 façons » pour 2 blocs)', () => {
  // Debout vide : deux façons à l'écran, même si un troisième trajet attend sous « Voir l’autre trajet ».
  const deux = shownWays({ journeys, categories: { coule: ['bus', 'gbaka'], debout: [], suspendu: ['taxi'] } });
  assert.deepEqual(deux.map((way) => way.label), ['Coulé', 'Suspendu']);
  assert.equal(andList(deux.map((way) => way.label)), 'Coulé et Suspendu');
  const trois = shownWays({ journeys, categories: { coule: ['bus'], debout: ['gbaka'], suspendu: ['taxi'] } });
  assert.equal(andList(trois.map((way) => way.label)), 'Coulé, Debout et Suspendu');
});

test('un trajet en tête de deux blocs ne compte qu’une fois ; un identifiant inconnu est ignoré', () => {
  const ways = shownWays({ journeys, categories: { coule: ['inconnu', 'taxi'], debout: ['taxi'], suspendu: ['taxi'] } });
  assert.deepEqual(ways.map((way) => [way.label, way.journey.id]), [['Coulé', 'taxi']]);
  assert.deepEqual(shownWays({ journeys }), []);
});
