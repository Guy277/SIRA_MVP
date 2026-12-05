import { BadRequestException, Body, Controller, Get, Header, Headers, HttpException, Param, Post, Query, Req, StreamableFile } from "@nestjs/common";
import { Travellers } from "../community/travellers";
import { RateLimiter } from "../rate-limit";
import { ClassementService } from "./classement.service";
import { PharmaciesDeGardeService } from "./garde/pharmacies-de-garde.service";
import { CATEGORIES, type Categorie } from "./lieux.repository";
import type { EntreeSignalement } from "./lieux-voyageurs";
import { LieuxService, SPECIALITES, type RechercheProches } from "./lieux.service";

// Même emprise que les signalements (reports.service.ts).
const GRAND_ABIDJAN = { minLat: 5.1, maxLat: 5.65, minLon: -4.35, maxLon: -3.7 };
// Une réponse « Encore là ? » change l'ordre des lieux pour les autres : un compte, un nombre limité de réponses.
const reponsesParVoyageur = new RateLimiter(Number(process.env.SIRA_LIEUX_CONFIRMATIONS_PAR_HEURE ?? 30), 60 * 60_000);
// Lieux signalés et témoignages : un lieu créé se voit de tous, donc peu par jour et par compte.
const signalementsParVoyageur = new RateLimiter(Number(process.env.SIRA_LIEUX_SIGNALEMENTS_PAR_JOUR ?? 10), 24 * 60 * 60_000);
const photosParVoyageur = new RateLimiter(Number(process.env.SIRA_LIEUX_PHOTOS_PAR_JOUR ?? 10), 24 * 60 * 60_000);
const contenusParVoyageur = new RateLimiter(Number(process.env.SIRA_LIEUX_CONTENUS_PAR_JOUR ?? 20), 24 * 60 * 60_000);

// Position d'arrivée envoyée avec « Tu l'as trouvé ? » ({ lat, lng }), ou null.
export function lireArrivee(valeur: unknown): { lat: number; lon: number } | null {
  if (valeur === undefined || valeur === null) return null;
  const point = valeur as { lat?: unknown; lng?: unknown; lon?: unknown };
  const lat = Number(point.lat);
  const lon = Number(point.lng ?? point.lon);
  if (typeof valeur !== "object" || !Number.isFinite(lat) || !Number.isFinite(lon)) throw new BadRequestException("arrivee vaut { lat, lng }.");
  return { lat, lon };
}

// Paramètres de GET /lieux/proches, vérifiés un par un (messages en français pour l'appli).
export function lireRecherche(query: Record<string, string | undefined>): RechercheProches {
  const lat = Number(query.lat);
  const lon = Number(query.lng ?? query.lon);
  if (!query.lat || !(query.lng ?? query.lon) || !Number.isFinite(lat) || !Number.isFinite(lon)
    || lat < GRAND_ABIDJAN.minLat || lat > GRAND_ABIDJAN.maxLat || lon < GRAND_ABIDJAN.minLon || lon > GRAND_ABIDJAN.maxLon) {
    throw new BadRequestException("La position (lat, lng) doit se trouver dans le Grand Abidjan.");
  }
  const categorie = query.categorie || "autour";
  if (categorie !== "autour" && !(CATEGORIES as readonly string[]).includes(categorie)) {
    throw new BadRequestException(`Catégorie inconnue : ${categorie}.`);
  }
  const specialite = query.specialite || null;
  if (specialite && (categorie !== "saveurs" || !SPECIALITES.includes(specialite))) {
    throw new BadRequestException(`Spécialité inconnue pour cette catégorie : ${specialite}.`);
  }
  let rayonM: number | null = null;
  if (query.rayon) {
    rayonM = Number(query.rayon);
    if (!Number.isInteger(rayonM) || rayonM < 100 || rayonM > 10_000) throw new BadRequestException("Le rayon va de 100 à 10 000 mètres.");
  }
  const q = (query.q ?? "").trim();
  if (q.length > 60) throw new BadRequestException("Recherche trop longue (60 caractères au plus).");
  if (query.garde && !["true", "false"].includes(query.garde)) throw new BadRequestException("garde vaut true ou false.");
  const garde = query.garde === "true";
  if (garde && categorie !== "pharmacie") throw new BadRequestException("garde=true ne concerne que categorie=pharmacie.");
  return { lat, lon, categorie: categorie as Categorie | "autour", specialite, q: q || null, rayonM, garde };
}

@Controller("lieux")
export class LieuxController {
  constructor(
    private readonly lieux: LieuxService,
    private readonly classementService: ClassementService,
    private readonly garde: PharmaciesDeGardeService,
    private readonly travellers: Travellers,
  ) {}

  // Rangée de la carte : catégories, libellés, icônes, sous-filtres ; et l'attribution des sources.
  @Get("categories")
  categories() {
    return this.lieux.categories();
  }

  // Lieux autour d'une position : ?lat=&lng=&categorie=&specialite=&q=&rayon=&garde=true
  @Get("proches")
  proches(@Query() query: Record<string, string | undefined>) {
    return this.lieux.proches(lireRecherche(query));
  }

  // Liste sous la carte : les 5 plus proches à vol d'oiseau, avec le résumé de leur vrai trajet, classés
  // (ouvert, moment de la journée, durée, sources, confirmation). Mêmes paramètres que /proches.
  // complet=false : des trajets se calculent encore, un nouvel appel les donnera.
  @Get("classement")
  classement(@Query() query: Record<string, string | undefined>) {
    return this.classementService.classement(lireRecherche(query));
  }

  // Semaine de garde : chaque pharmacie avec son lieu sur la carte (lieuId), ou sans position
  // (adresse et téléphones seulement, bouton « Appeler » dans l'appli).
  @Get("pharmacies-de-garde")
  pharmaciesDeGarde() {
    return this.garde.semaineCourante();
  }

  // « Signaler un lieu » (voyageur connecté). { cree: false, doublons } : un lieu semblable existe tout près,
  // l'appli demande « C'est bien celui-ci ? » puis renvoie avec forcer: true si c'est un autre lieu.
  @Post("signalements")
  async signaler(@Headers("authorization") authorization: string | undefined, @Body() corps: EntreeSignalement) {
    const voyageurId = await this.travellers.idFrom(authorization);
    if (!signalementsParVoyageur.allow(voyageurId)) throw new HttpException("Tu as déjà signalé beaucoup de lieux aujourd'hui. Réessaie demain.", 429);
    return this.lieux.signaler(corps ?? {}, voyageurId);
  }

  @Get(":id")
  fiche(@Param("id") id: string) {
    return this.lieux.fiche(id);
  }

  // « Encore là ? » : { encoreLa: true | false }, voyageur connecté. Avec arrivee: { lat, lng } (arrivé avec
  // « Y aller », à moins de 150 m) : « Tu l'as trouvé ? », compté à part comme « trouvé avec SIRA ».
  @Post(":id/confirmation")
  async confirmation(@Headers("authorization") authorization: string | undefined, @Param("id") id: string, @Body() corps: { encoreLa?: unknown; arrivee?: unknown }) {
    if (typeof corps?.encoreLa !== "boolean") throw new BadRequestException("encoreLa vaut true ou false.");
    const arrivee = lireArrivee(corps.arrivee);
    const voyageurId = await this.travellers.idFrom(authorization);
    if (!reponsesParVoyageur.allow(voyageurId)) throw new HttpException("Tu as déjà beaucoup répondu. Réessaie plus tard.", 429);
    return this.lieux.repondreEncoreLa(id, voyageurId, corps.encoreLa, arrivee);
  }

  // « Moi aussi je l'ai vu » : étiquettes, moments, prix vu et commentaire (même corps que /signalements).
  @Post(":id/temoignage")
  async temoignage(@Headers("authorization") authorization: string | undefined, @Param("id") id: string, @Body() corps: EntreeSignalement) {
    const voyageurId = await this.travellers.idFrom(authorization);
    if (!signalementsParVoyageur.allow(voyageurId)) throw new HttpException("Tu as déjà beaucoup témoigné aujourd'hui. Réessaie demain.", 429);
    return this.lieux.temoigner(id, corps ?? {}, voyageurId);
  }

  // Photo d'un lieu signalé par les voyageurs : le corps est le JPEG lui-même (image/jpeg, lu par main.ts).
  @Post(":id/photos")
  async ajouterPhoto(@Headers("authorization") authorization: string | undefined, @Param("id") id: string, @Req() requete: { body?: unknown }) {
    const voyageurId = await this.travellers.idFrom(authorization);
    if (!photosParVoyageur.allow(voyageurId)) throw new HttpException("Tu as déjà envoyé beaucoup de photos aujourd'hui. Réessaie demain.", 429);
    return this.lieux.ajouterPhoto(id, voyageurId, requete.body);
  }

  // Une photo ne change jamais à son rang ; gardée peu de temps par le navigateur, car un lieu masqué ne la montre plus.
  @Get(":id/photos/:rang")
  @Header("content-type", "image/jpeg") @Header("cache-control", "public, max-age=600") @Header("x-content-type-options", "nosniff")
  photo(@Param("id") id: string, @Param("rang") rang: string) {
    return new StreamableFile(this.lieux.photo(id, Number(rang)));
  }

  // « Signaler ce contenu » : { raison: "faux" | "choquant" | "publicite" | "commercant" }.
  @Post(":id/contenu")
  async contenu(@Headers("authorization") authorization: string | undefined, @Param("id") id: string, @Body() corps: { raison?: unknown }) {
    const voyageurId = await this.travellers.idFrom(authorization);
    if (!contenusParVoyageur.allow(voyageurId)) throw new HttpException("Tu as déjà beaucoup signalé aujourd'hui. Réessaie demain.", 429);
    return this.lieux.signalerContenu(id, voyageurId, corps?.raison);
  }
}
