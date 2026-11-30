// Marche totale d'un trajet : 2 km au plus (~25 min), choix d'Achille le 2026-11-30. À 5 km, le « moins cher »
// proposait un bus avec 58 minutes à pied. L'accès ou la sortie seul ne peut pas dépasser ce total.
export const SIRA_WALK = {
  maxTotalDistanceM: 2000,
  maxAccessOrEgressDistanceM: 2000,
  normalTransferDistanceM: 400,
  maxTransferDistanceM: 1000,
  speedsKmh: { normal: 4.5, slow: 3.2, fast: 5.1 },
  allowStraightLineFallback: false,
} as const;

export type WalkConnectorKind = "access" | "transfer" | "egress";

export const classifyTransferDistance = (distanceM: number) => {
  if (distanceM <= 150) return "FACILE";
  if (distanceM <= SIRA_WALK.normalTransferDistanceM) return "NORMALE";
  if (distanceM <= SIRA_WALK.maxTransferDistanceM) return "DIFFICILE";
  return "IMPOSSIBLE";
};
