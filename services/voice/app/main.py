"""Service vocal SIRA (port 8200).

Voix → Silero VAD + Whisper → CamemBERTv2 (intent + entités) → correcteur de lieux → décision
→ SIRA-MORE (via l'API NestJS) → phrase de réponse → Piper → voix.
"""
from __future__ import annotations

import asyncio
import base64
import csv
import json
import logging
import threading
import time
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import FileResponse, Response, StreamingResponse
from pydantic import BaseModel, Field

from . import config
from .companion import COMPOSE_SYSTEM, Companion
from .dialog import FIXED_REPLIES, NOTHING_HEARD, VoiceDialog
from .knowledge import KnowledgeBase
from .lexicon import Lexicon, sira
from .llm import LocalLLM
from .resolver import PlaceResolver
from .short_answer import parse_amount, yes_no
from .sira_api import SiraApiClient
from .speech import ParakeetTranscriber, SpeechUnavailable, SpokenCache, Synthesizer, Transcriber, split_sentences, wav_to_mp3
from .trip import TripAnswers

log = logging.getLogger("sira.voice")
STATIC = Path(__file__).resolve().parent / "static"


class Position(BaseModel):
    lat: float = Field(ge=-90, le=90)
    lon: float = Field(ge=-180, le=180)
    name: str | None = Field(default=None, max_length=120)


class TextRequest(BaseModel):
    text: str = Field(min_length=1, max_length=500)
    position: Position | None = None
    context: dict[str, Any] | None = None
    trip: dict[str, Any] | None = None  # trajet suivi dans l'application (« je descends où ? »)
    places: list[dict[str, Any]] | None = None  # lieux du voyageur (Maison, Travail…), jamais gardés
    speak: bool = False


class ChatRequest(TextRequest):
    """« Discuter avec SIRA » : le message, les derniers échanges (l'application les garde, pas le serveur)."""
    history: list[dict[str, Any]] = Field(default_factory=list, max_length=12)
    spoken: bool = False  # message dit puis transcrit (/voice/hear) : « répète plus fort » plutôt que « reformule »


class TtsRequest(BaseModel):
    text: str = Field(min_length=1, max_length=600)
    tel_quel: bool = False  # page du dictionnaire : lire sans le dictionnaire, pour comparer


def build_state(app: FastAPI, nlu=None, planner=None, live=None):
    """Charge le répertoire de lieux, la FAQ et les modèles. Les tests passent un faux NLU, un faux moteur
    et de faux signalements (live)."""
    state = app.state
    state.errors = {}
    state.resolver = PlaceResolver(config.GAZETTEER_PATH, config.LIEUX_COMPLEMENTS)
    state.knowledge = KnowledgeBase.load(config.KNOWLEDGE_DIR)
    if nlu is None:
        try:
            from .nlu import CamembertNLU
            nlu = CamembertNLU(config.INTENT_MODEL_DIR, config.NER_MODEL_DIR)
        except Exception as error:  # modèles absents ou dépendances manquantes : le service reste joignable
            state.errors["nlu"] = str(error)
            log.error("NLU indisponible : %s", error)
    state.api = SiraApiClient(config.SIRA_API_URL, config.SIRA_API_TIMEOUT_S)
    plan, live = planner or state.api.plan, live or state.api
    trips = TripAnswers(state.resolver, plan, live.impact, live.reports)
    # LLM local seulement s'il est configuré (VOICE_LLM_URL) ; sinon les règles seules, comme avant.
    state.llm = LocalLLM(config.LLM_URL, config.LLM_TIMEOUT_S) if config.LLM_URL else None
    state.dialog = VoiceDialog(nlu, state.resolver, config.PLACE_THRESHOLD, config.PLACE_MARGIN,
                               config.INTENT_MIN_CONFIDENCE, plan, state.knowledge, trips, config.FAQ_THRESHOLD,
                               llm=state.llm if config.LLM_ROLE == "complet" else None) if nlu else None
    state.companion = Companion(state.dialog, state.llm, config.COMPANION_COMPOSE, config.COMPANION_TIMEOUT_S) if state.dialog else None
    state.asr = Transcriber(config.WHISPER_MODEL, config.WHISPER_DEVICE, config.WHISPER_COMPUTE,
                            state.resolver.place_names(kinds=("commune",)), config.MAX_AUDIO_SECONDS, config.WHISPER_BEAM,
                            config.WHISPER_TEMPERATURE, config.WHISPER_TOKENS_PER_S)
    # Parakeet d'abord (≈ 0,5 s), Whisper en secours ; Whisper seul si Parakeet n'est pas installé.
    fast = ParakeetTranscriber(config.PARAKEET_DIR, config.MAX_AUDIO_SECONDS)
    state.fast_asr = fast if config.ASR_MODE == "hybride" and fast.available else None
    state.tts = Synthesizer(config.PIPER_VOICE, config.SPEECH_RATE, config.PIPER_SPEAKER,
                            noise_scale=config.NOISE_SCALE, noise_w=config.NOISE_W)
    state.spoken = SpokenCache(lambda text: encode_audio(state.tts.synthesize(text)), speak_as=lambda text: sira().for_speech(text))
    if config.PRELOAD:
        # En arrière-plan : le service répond tout de suite, et la première phrase n'attend plus 10 à 20 s.
        threading.Thread(target=warm_speech, args=(state,), daemon=True, name="voice-warmup").start()
        if state.llm is not None:  # les consignes du LLM en cache : sa première réponse ne dépasse plus le délai
            system = COMPOSE_SYSTEM if config.LLM_ROLE == "reformuler" else None
            threading.Thread(target=state.llm.warm, kwargs={"system": system}, daemon=True, name="llm-warmup").start()


def warm_speech(state) -> None:
    for name, part in (("tts", state.tts), ("parakeet", state.fast_asr), ("asr", state.asr)):
        if part is None:
            continue
        try:
            part.warm()
        except Exception as error:  # modèle absent : il sera signalé à la première demande, comme avant
            log.warning("Préchargement %s impossible : %s", name, error)
            continue
        if name == "tts":  # les phrases fixes de SIRA, prêtes avant la première demande (en arrière-plan) :
            # phrase par phrase pour les réponses, entières pour l'application qui en redit certaines d'un bloc
            state.spoken.prepare([*(sentence for reply in FIXED_REPLIES for sentence in split_sentences(reply)), *FIXED_REPLIES])


TOO_MANY_VOICES = "Beaucoup de monde parle à SIRA en ce moment. Écris-moi ta demande, ou réessaie dans un instant."


class Listener:
    """Une phrase écoutée à la fois, quelques-unes en attente, jamais plus. Les transcriptions ont leur propre fil :
    sinon quarante voix en même temps bloqueraient aussi le chat écrit et la voix de SIRA pour tout le monde."""

    def __init__(self, places: int):
        self.places, self.present = places, 0  # lu et modifié seulement par la boucle asyncio
        self._ear = ThreadPoolExecutor(max_workers=1, thread_name_prefix="voice-ecoute")

    async def listen(self, *args) -> dict:
        if self.present >= self.places:
            raise HTTPException(503, detail=TOO_MANY_VOICES)
        self.present += 1
        try:
            return await asyncio.get_running_loop().run_in_executor(self._ear, lambda: hear(*args))
        finally:
            self.present -= 1


def hear(state, audio: bytes, unsure: Callable[[str], bool]) -> dict:
    """Parakeet d'abord ; Whisper quand Parakeet n'a rien entendu ou que `unsure(texte)` dit que ce n'est pas sûr.
    Le transcript dit quel moteur a été retenu et le temps de chacun."""
    times = {}
    quick = None
    if state.fast_asr is not None:
        start = time.perf_counter()
        try:
            quick = state.fast_asr.transcribe(audio)
        except SpeechUnavailable as error:
            log.warning("Parakeet indisponible, Whisper prend le relais : %s", error)
        times["parakeet_s"] = round(time.perf_counter() - start, 2)
        if quick and quick["text"] and not unsure(quick["text"]):
            return {**quick, "moteur": "parakeet", **times}
    start = time.perf_counter()
    result = state.asr.transcribe(audio)
    times["whisper_s"] = round(time.perf_counter() - start, 2)
    # Whisper n'a rien rendu, ou s'est mis à boucler : ce que Parakeet a entendu vaut mieux que rien ou qu'une boucle.
    if quick and quick["text"] and (not result.get("text") or result.get("repetitive")):
        log.warning("Whisper écarté (%s) : on garde Parakeet", "boucle" if result.get("repetitive") else "rien entendu")
        return {**quick, "moteur": "parakeet", "whisper_ecarte": True, **times}
    return {**result, "moteur": "whisper", "secours": state.fast_asr is not None, **times}


def encode_audio(wav: bytes) -> tuple[bytes, str]:
    """La voix au format envoyé à l'application (MP3 par défaut) ; le WAV tel quel si l'encodage échoue."""
    if config.AUDIO_FORMAT == "mp3":
        try:
            return wav_to_mp3(wav, config.AUDIO_BITRATE), "audio/mpeg"
        except Exception as error:  # FFmpeg absent ou audio inattendu : la voix part quand même
            log.warning("Encodage MP3 impossible, envoi en WAV : %s", error)
    return wav, "audio/wav"


def example_sentence(row: dict, words: Lexicon) -> str:
    """Le mot du dictionnaire dans une phrase que SIRA pourrait dire (on l'entend avec sa liaison et son article)."""
    word = row["mot"]
    if row.get("categorie") == "mode":
        return f"Prends le {word} ici."
    if row.get("categorie") == "mot":
        return f"Tu peux me dire « {word} », je comprends."
    return f"Pour aller {words.a(word)}, prends le gbaka."


def dictionary_entries(tts) -> dict:
    """Lignes du dictionnaire à écouter (sans les noms communs, qui ne servent qu'aux articles)."""
    words, path = sira(), config.DICTIONARY_PATH
    rows = []
    if path.exists():
        with open(path, encoding="utf-8-sig", newline="") as file:
            rows = [row for row in csv.DictReader(file, delimiter=";") if row.get("mot") and row.get("categorie") != "nom_commun"]
    for row in rows:
        row["phrase"] = example_sentence(row, words)
        try:
            row["phonemes_piper"] = tts.phonemes(words.for_speech(row["mot"]))
        except SpeechUnavailable:
            row["phonemes_piper"] = None
    return {"fichier": str(path), "entries": rows}


def ctx_raw_passthrough(context: str | None) -> dict | None:
    """Si rien n'a été entendu, la question en cours reste valable : on rend le contexte tel quel."""
    try:
        return json.loads(context) if context else None
    except json.JSONDecodeError:
        return None


def create_app(nlu=None, planner=None, live=None) -> FastAPI:
    @asynccontextmanager
    async def lifespan(app: FastAPI):
        build_state(app, nlu, planner, live)
        yield

    app = FastAPI(title="SIRA Voice", version="0.4.0", lifespan=lifespan,
                  description="Assistant vocal SIRA : comprendre les demandes de trajet en français ivoirien.")

    def dialog() -> VoiceDialog:
        if app.state.dialog is None:
            raise HTTPException(503, detail=f"Compréhension indisponible : {app.state.errors.get('nlu')}")
        return app.state.dialog

    def with_audio(payload: dict, speak: bool) -> dict:
        """SIRA parle phrase par phrase : `reply_audio` est la voix de la première phrase de `reply_parts`, envoyée
        sans attendre les autres ; l'application demande les suivantes à /voice/tts pendant qu'elle la joue, et le
        service les prépare déjà (une réponse de trajet : premier son ≈ 0,5 s au lieu de 3,4 s sur le PC de dev)."""
        payload["reply_audio"] = None
        parts = split_sentences(payload.get("reply_text") or "")
        payload["reply_parts"] = parts
        if speak and parts:
            try:
                audio, mime = app.state.spoken.get(parts[0])
                payload["reply_audio"] = {"mime": mime, "base64": base64.b64encode(audio).decode()}
                app.state.spoken.prepare(parts[1:])
            except SpeechUnavailable as error:
                payload["tts_error"] = str(error)
        return payload

    listener = Listener(config.MAX_LISTENING)

    @app.get("/health")
    @app.get("/voice/health")
    def health():
        s = app.state
        return {"status": "ok" if s.dialog else "degraded", "service": "sira-voice", "version": "0.4.0",
                "components": {"nlu": s.dialog is not None, "models_dir": str(config.MODELS_DIR), "places": len(s.resolver), "faq": len(s.knowledge),
                               "listening": {"now": listener.present, "max": listener.places},
                               "asr": {"model": config.WHISPER_NAME, "local": config.WHISPER_MODEL != config.WHISPER_NAME, "loaded": s.asr.loaded,
                                       "mode": "parakeet + whisper en secours" if s.fast_asr else "whisper",
                                       "parakeet_loaded": bool(s.fast_asr and s.fast_asr.loaded)},
                               "tts": {"voice": s.tts.voice_path.name, "available": s.tts.available, "loaded": s.tts.loaded,
                                       "speed": s.tts.speed, "speaker": s.tts.speaker_id, "format": config.AUDIO_FORMAT,
                                       "ready_sentences": len(s.spoken)},
                               "llm": {"url": config.LLM_URL or None, "actif": s.llm is not None, "role": config.LLM_ROLE,
                                       "reformule": bool(s.companion and s.companion.compose_on)},
                               "sira_api": config.SIRA_API_URL},
                "errors": s.errors}

    @app.get("/", include_in_schema=False)
    @app.get("/voice/page", include_in_schema=False)
    def test_page():
        return FileResponse(STATIC / "index.html")

    @app.post("/voice/understand")
    async def understand(request: TextRequest):
        position = request.position.model_dump() if request.position else None
        return (await run_in_threadpool(dialog().understand, request.text, position)).as_dict()

    @app.post("/voice/ask")
    async def ask(request: TextRequest):
        position = request.position.model_dump() if request.position else None
        # Question écrite : SIRA demande de reformuler, pas de « répéter plus fort ».
        payload = await run_in_threadpool(dialog().ask, request.text, position, request.context, request.trip, request.places,
                                          True)
        return await run_in_threadpool(with_audio, payload, request.speak)

    # Ce que SIRA a entendu, seul et tout de suite : « Discuter avec SIRA » l'affiche pendant qu'il prépare sa
    # réponse (/voice/chat, plusieurs secondes). Même écoute que /voice/query. Le micro de l'accueil garde
    # /voice/query, en un seul appel (mesuré le 2026-11-08 : deux appels y retardaient la réponse).
    @app.post("/voice/hear")
    async def hear_only(audio: UploadFile = File(...), lat: float | None = Form(None), lon: float | None = Form(None),
                        places: str | None = Form(None)):
        data = await audio.read(config.MAX_AUDIO_BYTES + 1)
        if len(data) > config.MAX_AUDIO_BYTES:
            raise HTTPException(413, detail="Audio trop volumineux.")
        if not data:
            raise HTTPException(400, detail="Audio vide.")
        position = {"lat": lat, "lon": lon} if lat is not None and lon is not None else None
        heard_places = ctx_raw_passthrough(places)
        unsure = (lambda text: dialog().needs_better_hearing(text, position, heard_places)) if app.state.dialog else (lambda text: False)
        try:
            transcript = await listener.listen(app.state, data, unsure)
        except HTTPException:  # trop de voix à la fois
            raise
        except SpeechUnavailable as error:
            raise HTTPException(503, detail=str(error)) from error
        except ValueError as error:
            raise HTTPException(400, detail=str(error)) from error
        except Exception as error:
            log.exception("Transcription impossible")
            raise HTTPException(400, detail="Audio illisible (formats acceptés : webm, ogg, m4a, mp3, wav).") from error
        del data  # jamais conservé
        return {"transcript": transcript}

    # « Discuter avec SIRA » (companion.py, docs/assistant-compagnon.md). stream=true : une ligne JSON par étape
    # réellement lancée (« trajets », « signalements »…), puis la réponse ; sinon la réponse seule.
    @app.post("/voice/chat")
    async def chat(request: ChatRequest, stream: bool = False):
        if app.state.companion is None:
            dialog()  # 503 avec la raison
        position = request.position.model_dump() if request.position else None

        def run(on_step=None) -> dict:
            payload = app.state.companion.chat(request.text, request.history, position, request.context, request.trip,
                                               request.places, request.spoken, on_step)
            return with_audio(payload, request.speak)

        if not stream:
            return await run_in_threadpool(run)
        loop = asyncio.get_running_loop()
        steps: asyncio.Queue = asyncio.Queue()

        async def events():
            on_step = lambda name: loop.call_soon_threadsafe(steps.put_nowait, name)  # noqa: E731
            task = asyncio.ensure_future(run_in_threadpool(run, on_step))
            while not task.done() or not steps.empty():
                try:
                    name = await asyncio.wait_for(steps.get(), timeout=0.2)
                except asyncio.TimeoutError:
                    continue
                yield json.dumps({"type": "step", "step": name}) + "\n"
            try:
                yield json.dumps({"type": "final", "payload": task.result()}) + "\n"
            except HTTPException as error:
                yield json.dumps({"type": "error", "message": str(error.detail)}) + "\n"
            except Exception:
                log.exception("Réponse du compagnon impossible")
                yield json.dumps({"type": "error", "message": "SIRA n'arrive pas à répondre pour le moment."}) + "\n"

        # X-Accel-Buffering : Nginx (serveur AWS) transmet chaque ligne aussitôt au lieu d'attendre la fin.
        return StreamingResponse(events(), media_type="application/x-ndjson", headers={"X-Accel-Buffering": "no"})

    @app.post("/voice/query")
    async def query(audio: UploadFile = File(...), lat: float | None = Form(None), lon: float | None = Form(None),
                    context: str | None = Form(None), trip: str | None = Form(None), places: str | None = Form(None),
                    speak: bool = Form(True)):
        data = await audio.read(config.MAX_AUDIO_BYTES + 1)
        if len(data) > config.MAX_AUDIO_BYTES:
            raise HTTPException(413, detail="Audio trop volumineux.")
        if not data:
            raise HTTPException(400, detail="Audio vide.")
        position = {"lat": lat, "lon": lon} if lat is not None and lon is not None else None
        heard_places = ctx_raw_passthrough(places)
        # Parakeet a-t-il bien entendu ? Pas sûr d'un lieu ou de l'intention : Whisper réécoute la même phrase.
        unsure = (lambda text: dialog().needs_better_hearing(text, position, heard_places)) if app.state.dialog else (lambda text: False)
        try:
            transcript = await listener.listen(app.state, data, unsure)
        except HTTPException:  # trop de voix à la fois
            raise
        except SpeechUnavailable as error:
            raise HTTPException(503, detail=str(error)) from error
        except ValueError as error:
            raise HTTPException(400, detail=str(error)) from error
        except Exception as error:
            log.exception("Transcription impossible")
            raise HTTPException(400, detail="Audio illisible (formats acceptés : webm, ogg, m4a, mp3, wav).") from error
        # L'audio n'est jamais conservé : il n'existe aucun consentement de collecte à ce stade.
        del data
        if not transcript["text"]:
            payload = {"understanding": None, "context": ctx_raw_passthrough(context), "journey_request": None, "journeys": None,
                       "error": None, "kind": "retry", "chosen_id": None, "sources": [],
                       "reply_text": NOTHING_HEARD}
        else:
            try:
                ctx = json.loads(context) if context else None
            except json.JSONDecodeError:
                ctx = None
            payload = await run_in_threadpool(dialog().ask, transcript["text"], position, ctx, ctx_raw_passthrough(trip),
                                              heard_places)
        payload["transcript"] = transcript
        return await run_in_threadpool(with_audio, payload, speak)

    # Réponse courte pendant le trajet (oui / non, prix payé) : transcription seule, sans NLU ni calcul.
    @app.post("/voice/answer")
    async def answer(audio: UploadFile = File(...)):
        data = await audio.read(config.MAX_AUDIO_BYTES + 1)
        if len(data) > config.MAX_AUDIO_BYTES:
            raise HTTPException(413, detail="Audio trop volumineux.")
        if not data:
            raise HTTPException(400, detail="Audio vide.")
        # « oui », « non », « deux cents francs » : Whisper seulement si Parakeet n'a compris ni oui/non ni un prix.
        unclear = lambda text: yes_no(text) is None and parse_amount(text) is None  # noqa: E731
        try:
            transcript = await listener.listen(app.state, data, unclear)
        except HTTPException:
            raise
        except SpeechUnavailable as error:
            raise HTTPException(503, detail=str(error)) from error
        except Exception as error:
            log.exception("Transcription impossible")
            raise HTTPException(400, detail="Audio illisible.") from error
        del data  # jamais conservé
        return {"transcript": transcript, "answer": yes_no(transcript["text"]), "amount": parse_amount(transcript["text"])}

    @app.post("/voice/tts")
    async def tts(request: TtsRequest):
        # Phrase fixe ou suite d'une réponse : souvent déjà prête (SpokenCache).
        try:
            if request.tel_quel:
                audio, mime = await run_in_threadpool(lambda: encode_audio(app.state.tts.synthesize(request.text)))
            else:
                audio, mime = await run_in_threadpool(app.state.spoken.get, request.text)
        except SpeechUnavailable as error:
            raise HTTPException(503, detail=str(error)) from error
        return Response(content=audio, media_type=mime)

    @app.get("/voice/dictionnaire/page", include_in_schema=False)
    def dictionary_page():
        return FileResponse(STATIC / "dictionnaire.html")

    @app.get("/voice/dictionnaire")
    async def dictionary():
        """Le dictionnaire SIRA à écouter : chaque mot dans une phrase de SIRA, et ce que Piper en prononce."""
        return await run_in_threadpool(dictionary_entries, app.state.tts)

    return app


app = create_app()
