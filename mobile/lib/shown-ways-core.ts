// The ways the journeys screen shows, in the order of its blocks: the first journey of Coulé, Debout and Suspendu,
// each journey once (a block that repeats another one is not a way of its own). Same rule as buildBlocks in
// app/(tabs)/explore.tsx: what SIRA says (lib/spoken.ts) must match what the traveller sees.
type Journey = { id: string };
type Search<J extends Journey> = { journeys: J[]; categories?: Partial<Record<'coule' | 'debout' | 'suspendu', string[]>> };

const BLOCKS = [['coule', 'Coulé'], ['debout', 'Debout'], ['suspendu', 'Suspendu']] as const;

export function shownWays<J extends Journey>(search: Search<J>) {
  const byId = new Map(search.journeys.map((journey) => [journey.id, journey]));
  const ways: { label: string; journey: J }[] = [];
  for (const [name, label] of BLOCKS) {
    const journey = (search.categories?.[name] ?? []).map((id) => byId.get(id)).find(Boolean);
    if (journey && !ways.some((way) => way.journey.id === journey.id)) ways.push({ label, journey });
  }
  return ways;
}

// « Coulé et Suspendu », « Coulé, Debout et Suspendu ».
export const andList = (words: string[]) => (words.length > 1 ? `${words.slice(0, -1).join(', ')} et ${words[words.length - 1]}` : words[0] ?? '');
