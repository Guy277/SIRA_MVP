# L'intelligence artificielle dans SIRA

Comment l'IA a été mise en place dans SIRA, où elle intervient, et où elle n'intervient pas.
Rédigé le 9 décembre 2026 à partir du code de la branche `SIRA` (commit `5f4b696`) et des mesures faites sur SIRA.

---

## 1. En une phrase

**Dans SIRA, l'IA comprend ; le calcul décide.** Une petite équipe de modèles spécialisés écoute, comprend et répond
en français d'Abidjan. Les trajets, les prix et les durées viennent toujours du moteur de calcul et des données,
jamais de l'imagination d'un modèle.

---

## 2. Où est l'IA, et où elle n'est pas

| Partie de SIRA | IA ? | Ce qui la fait |
|---|---|---|
| Écouter la voix | **Oui** | Whisper (affiné sur des voix d'Abidjan), Parakeet en local |
| Comprendre la demande | **Oui** | CamemBERTv2 affiné (intention + informations) |
| Retrouver un lieu | En partie | Comparaison floue + phonétique sur le répertoire des lieux d'Abidjan, Photon en secours |
| Répondre à une question libre | **Oui** (en local) | Ministral 3 3B, encadré par un garde-fou |
| Parler | **Oui** | Piper, voix française « pierre » |
| Calculer et classer les trajets | **Non** | SIRA-MORE : calcul multicritère, explicable |
| Prix, durées, lignes, pharmacies | **Non** | Données sourcées (OpenStreetMap, SOTRA, UNPPCI…) et signalements des voyageurs |

---

## 3. Le parcours d'une demande vocale

Exemple : *« Je quitte Abobo, je vais au Plateau. »*

```mermaid
flowchart LR
  A["🎤 Voix"] --> B["Whisper<br/>voix → texte"]
  B --> C["CamemBERT<br/>intention + départ/arrivée"]
  C --> D["Lieux<br/>Abobo, Plateau sur la carte"]
  D --> E["Moteur de trajets<br/>toutes les combinaisons"]
  E --> F["SIRA-MORE<br/>Coulé · Debout · Suspendu"]
  F --> G["Piper<br/>réponse à voix haute"]
```

1. **Whisper** transforme la voix en texte.
2. **CamemBERT** comprend que c'est une demande de trajet et repère le départ (Abobo) et l'arrivée (Plateau).
3. **La résolution des lieux** retrouve ces lieux sur la carte, même mal prononcés ou mal écrits. Si c'est douteux,
   SIRA demande : « Tu veux dire… ? »
4. **Le moteur de trajets** (API) combine marche, gbaka, wôrô-wôrô, bus SOTRA, bateau-bus et taxi.
5. **SIRA-MORE** classe les trajets et en propose trois.
6. **Piper** lit la réponse ; l'écran montre les trajets.

Si la voix est indisponible, tout reste faisable à l'écrit ou sur la carte : l'IA ne bloque jamais l'appli.

---

## 4. Les briques, une par une

| Brique | Rôle | Modèle | Comment il a été préparé | Résultat mesuré |
|---|---|---|---|---|
| **Oreille** | voix → texte | Whisper small (faster-whisper, int8) | Affiné sur **275 phrases** de mobilité lues par plusieurs voix d'Abidjan (notebook Colab `services/voice/outils/entrainement_whisper_sira.ipynb`) | Mots faux : **≈ 20 % → 6,5 %**, lieux **15/15** (20 phrases, un seul locuteur) |
| **Oreille rapide** (local) | voix → texte | Parakeet TDT 0.6B v3 | Utilisé tel quel ; Whisper reprend quand ce n'est pas sûr | Mis de côté sur le serveur de démo |
| **Compréhension** | intention + informations | CamemBERTv2 base, 2 modèles affinés (`sira-intent-fr-ci`, `sira-ner-fr-ci`) | Entraîné sur des demandes de trajet **synthétiques** écrites à la manière d'Abidjan (v0.4, 26 septembre 2026) | Intention **88,1 %** (macro-F1), informations **97,1 %** (F1), destination juste de bout en bout **92,8 %** |
| **Lieux** | texte → point sur la carte | Règles phonétiques + comparaison floue | Répertoire de 2 259 lieux (v0.4), complété par l'annuaire des lieux de SIRA | Lieux retrouvés : **97,5 %** sur texte bruité (contre 46,2 % en recherche exacte) |
| **Conversation** | questions libres | Ministral 3 3B (llama.cpp) | Utilisé tel quel, avec des consignes courtes et les faits de SIRA | 22 à 40 s par réponse sur le serveur sans carte graphique → **désactivé en démo** |
| **Voix** | texte → voix | Piper, `fr_FR-upmc-medium` (« pierre ») | Dictionnaire de prononciation `services/voice/knowledge/dictionnaire.csv` (gbaka, wôrô-wôrô, noms de lieux…) | Une seule voix partout, vitesse 1,0 |
| **Classement** | trier les trajets | SIRA-MORE (pas un modèle d'IA) | 8 critères pondérés, choisis par l'équipe (`services/engine/app/engine.py`) | Voir partie 6 |

Les chiffres de CamemBERT viennent de `services/models/voice/sira_models_v0.4/RESULTS.json` : phrases de test jamais
vues à l'entraînement, avec et sans bruit simulé.

---

## 5. Comment l'IA a été mise en place, étape par étape

1. **Des données à notre image.** Aucun jeu de données de demandes de trajet en français ivoirien n'existait : nous
   avons généré des phrases avec nos quartiers, nos repères et nos modes de transport.
2. **CamemBERT affiné** sur ces phrases (Colab), testé sur des phrases jamais vues, avec et sans bruit.
3. **La résolution des lieux** : un répertoire des lieux d'Abidjan, une comparaison qui tolère les fautes, et des
   règles phonétiques pour les mots mal entendus.
4. **Whisper affiné** sur de vraies voix d'Abidjan, parce que le modèle de base se trompait sur un mot sur cinq.
5. **Piper et son dictionnaire**, pour que SIRA prononce bien nos mots.
6. **SIRA-MORE**, pour que la recommandation soit un calcul explicable, pas une devinette.
7. **Un LLM local en renfort (Ministral)**, branché après tout le reste et entouré d'un garde-fou.
8. **Tout héberger nous-mêmes** : sur notre serveur (AWS, sans carte graphique) ou sur un PC, sans service d'IA payant
   à l'étranger. L'audio sert seulement à comprendre la demande, puis il est effacé.

---

## 6. SIRA-MORE : le classement des trajets

SIRA-MORE note chaque trajet sur **8 critères** : durée, prix, distance à pied, correspondances, risque d'incident,
incertitude des données, manque de fiabilité, inconfort. Puis il propose trois choix :

| Choix | Correspond à | Ce qui pèse le plus |
|---|---|---|
| **Coulé** | le moins cher | prix 51 % |
| **Debout** | le juste milieu | durée 27 %, prix 23 % ; n'apparaît que s'il fait gagner au moins 5 min ou 500 m de marche sur Coulé |
| **Suspendu** | le plus confortable | inconfort 25 %, fiabilité 12 % |

Les poids sont écrits dans le code : chaque recommandation peut être expliquée.

---

## 7. La règle d'or : l'IA n'invente rien

- Les prix, les durées et les trajets viennent **toujours** du calcul de SIRA.
- Quand le LLM rédige une réponse, elle est **rejetée si elle contient un chiffre ou un nom absent des faits** donnés
  par SIRA (`checked()` dans `services/voice/app/companion.py`). SIRA répond alors avec ses règles.
- Nos tests (`services/voice/benchmarks/2026-11-30_llm-legers-aws.md`) l'ont montré : un petit LLM répond bien quand les
  faits contiennent la réponse, et invente quand ils ne la contiennent pas. D'où ce garde-fou.

---

## 8. Où sont les choses

```
services/
├── voice/                 assistant vocal (Python, FastAPI, port 8200)
│   ├── app/               écoute, compréhension, lieux, dialogue, garde-fou, voix
│   ├── knowledge/         FAQ (61 fiches), dictionnaire de prononciation, lieux complémentaires
│   ├── outils/            notebooks d'entraînement (Whisper, voix), phrases d'entraînement et de test
│   └── benchmarks/        mesures (latence, qualité, LLM)
├── engine/                SIRA-MORE (Python, FastAPI, port 8000)
├── api/                   API principale (NestJS, port 4000) : trajets, lieux ; relaie /voice vers la voix
└── models/                modèles d'IA (hors GitHub, trop lourds : voir services/models/README.md)
    ├── voice/             sira_models_v0.4 (CamemBERT), whisper/small, whisper/sira-small-ft, parakeet, piper
    └── llm/               Ministral 3 3B + llama.cpp (port 8300)
```

Les modèles ne sont pas dans GitHub : ils se partagent à part (zips `SIRA_modeles_1_voix_et_lieux.zip`, obligatoire,
et `SIRA_modeles_2_llm.zip`, facultatif), à dézipper à la racine du dépôt.

---

## 9. Lancer et vérifier

```bash
npm install
npm install --prefix mobile
npm run voice:setup      # une fois : dépendances Python de la voix
npm run dev:stack        # API, SIRA-MORE, comptes, voix, LLM (s'il est là) et appli
```

État de chaque modèle : `http://127.0.0.1:8200/health`. On y lit `nlu` (CamemBERT), `asr` (Whisper / Parakeet),
`tts` (Piper) et `llm` (Ministral).

| Réglage (variable d'environnement) | Effet |
|---|---|
| `VOICE_ASR=whisper` | Whisper seul, comme sur le serveur de démo (sinon : Parakeet puis Whisper) |
| `VOICE_WHISPER_MODEL=sira-small-ft` | Le Whisper affiné (pris par défaut s'il est présent) |
| `SIRA_LLM=false` | Sans Ministral, comme sur le serveur de démo |
| `VOICE_MAX_LISTENING` | Demandes vocales traitées en même temps (3 par défaut) |

---

## 10. Serveur de démonstration et PC : les différences

| | Serveur AWS (démo) | PC (développement, plan B) |
|---|---|---|
| Écoute | Whisper affiné seul | Parakeet, puis Whisper affiné en secours |
| Compréhension, lieux, voix | identiques | identiques |
| Ministral (LLM) | désactivé (trop lent sans carte graphique) | actif s'il est installé |
| Réponse vocale complète | 9 à 12 s | 6 à 17 s selon la phrase |

---

## 11. Limites actuelles et prochaines étapes

- **Données de compréhension synthétiques** : à compléter avec de vraies phrases d'utilisateurs, relues par des
  locuteurs.
- **Voix testée sur peu de locuteurs** : élargir les enregistrements (femmes, hommes, âges, communes).
- **Nouchi** : compris en partie seulement.
- **LLM trop lent sans carte graphique** : une machine avec GPU rendrait la conversation libre utilisable en démo.
- **Temps de réponse vocal** (environ 10 s) : à réduire avec une machine plus puissante.
