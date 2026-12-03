"""Beaucoup de monde à la fois : la file d'écoute et le petit LLM ne bloquent jamais les autres."""
import asyncio
import threading
import unittest
from unittest import mock

from fastapi import HTTPException

from services.voice.app import main
from services.voice.app.llm import LocalLLM


class Foule(unittest.TestCase):
    def test_une_phrase_a_la_fois_et_la_file_pleine_repond_tout_de_suite(self):
        together, most, order = 0, 0, []
        release = threading.Event()

        def slow(_state, audio, _unsure):
            nonlocal together, most
            together += 1
            most = max(most, together)
            release.wait(5)
            together -= 1
            order.append(audio)
            return {"text": audio}

        async def crowd():
            listener = main.Listener(3)
            waiting = [asyncio.ensure_future(listener.listen(None, name, None)) for name in "abc"]
            await asyncio.sleep(0.05)
            with self.assertRaises(HTTPException) as refused:
                await asyncio.wait_for(listener.listen(None, "d", None), 0.5)
            self.assertEqual((refused.exception.status_code, refused.exception.detail), (503, main.TOO_MANY_VOICES))
            release.set()
            self.assertEqual([answer["text"] for answer in await asyncio.gather(*waiting)], ["a", "b", "c"])
            self.assertEqual(listener.present, 0)
            self.assertEqual((await listener.listen(None, "e", None))["text"], "e")  # la place est rendue

        with mock.patch.object(main, "hear", slow):
            asyncio.run(crowd())
        self.assertEqual((most, order), (1, ["a", "b", "c", "e"]))

    def test_une_ecoute_qui_echoue_rend_sa_place(self):
        async def one():
            listener = main.Listener(1)
            for _ in range(2):
                with self.assertRaises(ValueError):
                    await listener.listen(None, b"", None)
            self.assertEqual(listener.present, 0)

        with mock.patch.object(main, "hear", side_effect=ValueError("audio")):
            asyncio.run(one())

    def test_le_llm_deja_pris_rend_la_main_aussitot(self):
        started, release = threading.Event(), threading.Event()

        def post(_url, _payload, _timeout):
            started.set()
            release.wait(5)
            return {"choices": [{"message": {"content": "Réponse."}}]}

        llm, answers = LocalLLM("http://llm", post=post), []
        first = threading.Thread(target=lambda: answers.append(llm.write("s", "u")))
        first.start()
        self.assertTrue(started.wait(2))
        self.assertIsNone(llm.write("s", "u"))
        release.set()
        first.join(5)
        self.assertEqual(answers, ["Réponse."])
        self.assertEqual(llm.write("s", "u"), "Réponse.")


if __name__ == "__main__":
    unittest.main()
