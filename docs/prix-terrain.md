# Apprendre les vrais prix

But : passer de l'estimation (`services/api/src/mobility/estimators.ts`) au prix réellement pratiqué, d'abord pour les
gbakas et les wôrô-wôrô, dont les prix ne sont publiés nulle part. Méthode validée par Achille le 3 décembre 2026.

## Ce qui est enregistré (depuis le 3 décembre 2026)

Table `community_fare_reports`, une ligne par prix donné à l'arrivée. **Tous les prix sont gardés** : avant, un nouveau
prix effaçait le précédent du même voyageur sur la même ligne. Seule une correction dans les 5 minutes remplace.

| Colonne | Ce que c'est |
|---|---|
| `line_id`, `mode`, `amount` | la ligne, le moyen de transport, le montant payé **en tout** |
| `created_at` | l'heure : en viennent l'heure de pointe, le jour, les fêtes et, plus tard, la météo de ce moment |
| `board_*`, `alight_*`, `distance_km` | le tronçon **prévu par SIRA** (arrêts de la ligne, jamais le GPS du voyageur) |
| `estimated_fcfa` | le prix que SIRA annonçait : l'écart mesure son erreur |
| `incidents` | incidents confirmés sur le trajet à l'arrivée |
| `payments` | 1, ou 2 si la ligne a été coupée en route et payée deux fois ; vide si pas de réponse |

Limites connues : seul le premier véhicule du trajet est demandé ; le voyageur peut être monté ou descendu ailleurs que
prévu ; la rareté des véhicules (temps d'attente réel) et la pluie ne sont pas encore relevées.

## Prix affiché aux voyageurs

Médiane du dernier prix de chaque voyageur (chacun compte une fois), confirmée à partir de 3 avis à 50 F près et 60 %
d'accord. Les prix payés en deux fois n'y entrent pas. Ce prix est affiché à côté de l'estimation, **il n'entre pas encore
dans le calcul des trajets**.

## La suite : prix prévu = prix habituel du tronçon + supplément de la situation

1. Prix habituel : médiane des prix payés en temps normal sur ce tronçon, les plus récents comptant plus.
2. Supplément : écart médian dans la même situation (tranche horaire, fête, pluie, incident).
3. Trop peu de prix semblables : même ligne, puis lignes semblables, puis l'estimation actuelle.
4. Arrondi aux montants pratiqués, avec une fourchette et le nombre d'avis.

À ne mettre en service que si l'erreur, mesurée sur des prix mis de côté, est plus petite que celle de l'estimation.

## Sortir les prix (sans les voyageurs)

```sh
sudo docker exec sira-mvp-postgres-1 psql -U sira -d sira -c "\copy (SELECT line_id, mode, amount, payments, created_at, board_name, alight_name, distance_km, estimated_fcfa, incidents FROM community_fare_reports ORDER BY created_at) TO STDOUT WITH CSV HEADER" > prix.csv
```
