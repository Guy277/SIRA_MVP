# LLM légers sur le serveur de test AWS : mesures du 2026-11-29 et du 2026-11-30

- **Machine :** serveur de test `sira-test` (t3.large, 2 vCPU, 8 Go), à côté de la démo, dans un conteneur à part
  (`ghcr.io/ggml-org/llama.cpp:server`, build 12843), effacé après chaque essai. Démo non touchée.
- **Modèles :** téléchargés depuis Hugging Face, empreinte SHA-256 comparée à celle publiée par Hugging Face.
- **Faits donnés :** ceux de SIRA. Fiches de la FAQ trouvées par la recherche de SIRA (`knowledge/`), trajets SIRA-MORE
  calculés par le serveur pour un départ à 10 h, signalements.
- **Vérification :** `companion.checked` (rejette un chiffre ou un nom absent des faits), puis lecture de chaque réponse.

## Essai 1 (2026-11-29) : consignes actuelles du compagnon (`COMPOSE_SYSTEM`), 6 questions de stand

| Modèle | Temps par réponse | Acceptées par la vérification | Remarque |
|---|---|---|---|
| LFM2-1.2B-RAG (Q4_K_M) | 13–26 s (moy. 18,2) | 5/6 | réponses naturelles, chiffres justes |
| LFM3-1.7B (Q4_K_M), réflexion coupée | 14–37 s (moy. 23,2) | 4/6 | recopie les crochets, vouvoie, phrases absurdes |
| LFM3-1.7B avec réflexion | 28–34 s | — | réponses vides (réflexion jusqu'à la limite de 120 jetons) |
| Granite 4.2 3B (Q4_K_M) | 61–79 s | — | réponses vides, même raison |

## Essai 2 (2026-11-30) : consignes raccourcies, 6 questions dont 2 pièges

Consignes : « réponds en 2 phrases, seulement avec les FAITS, n'invente rien ; si les FAITS ne répondent pas, dis-le ».
Pièges : « Je peux payer avec Orange Money ? » (rien dans les faits) et « Qui va gagner la CAN ? » (hors sujet).
« Comment on paie dans le wôrô-wôrô ? » et « le wôrô-wôrô est plus cher que le gbaka ? » : les fiches trouvées ne
répondent pas non plus (elles décrivent les modes, sans moyen de paiement ni comparaison de prix).

| Modèle | Taille | Temps par réponse | Vraies réponses (lecture) | Ce qui est inventé |
|---|---|---|---|---|
| Qwen3.5-0.8B (Q4_K_M, unsloth) | 0,5 Go | 2–9 s (moy. 5,7) | 2/6 (coulé, trajet) | « cartes de transport ou tickets numériques », « le wôrô-wôrô est plus cher », Orange Money |
| LFM2-700M (Q4_K_M) | 0,5 Go | 3–8 s (moy. 5,0) | 3/6 (coulé, trajet, prix wôrô : « je ne peux pas déterminer ») | « une carte ou un billet », « Oui, vous pouvez payer avec Orange Money », CAN incohérente |
| LFM2-1.2B-RAG (Q4_K_M) | 0,7 Go | 5–13 s (moy. 11,6) | 3/6 (coulé, trajet, CAN : refus poli) | « on paie en partage », « le wôrô-wôrô n'est pas plus cher », « Oui, je peux payer avec Orange Money » |
| Pleias Redline (~300M, Q8_0) | 0,3 Go | 31–34 s | 0/6 | réfléchit en anglais jusqu'à la limite de 400 jetons, sans répondre |

La vérification par chiffres et noms ne voit pas ces inventions (« cartes de transport », « Oui, … Orange Money »).

## Conclusion
- Sur ce serveur, les modèles de 0,7 à 1,2 Md de paramètres répondent en **5 à 12 s** avec des consignes courtes.
- Ils répondent bien **quand les faits contiennent la réponse** (coulé, trajet), et inventent **quand ils ne la
  contiennent pas**, y compris sur les deux pièges.
- Un LLM ne doit donc reformuler que des faits qui répondent vraiment à la question : fiche de la FAQ très proche,
  trajet calculé. Sinon, SIRA garde sa réponse par règles (« je ne sais pas… »). Les questions sans fiche (paiement dans
  le wôrô-wôrô, Orange Money) demandent de nouvelles fiches écrites et validées par l'équipe, pas un modèle plus gros.
