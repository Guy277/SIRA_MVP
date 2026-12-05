import os
import sys
import tempfile
import time
import unittest
from pathlib import Path

# Isolated database and demo mode before the app is imported.
_tmp = tempfile.mkdtemp()
os.environ["COMMUNITY_DATABASE_URL"] = f"sqlite:///{Path(_tmp, 'test.db').as_posix()}"
os.environ["COMMUNITY_OTP_DEMO"] = "true"
os.environ["COMMUNITY_JWT_SECRET"] = "test-secret-not-for-production-use-0123456789"
sys.path.insert(0, str(Path(__file__).resolve().parents[3]))

import jwt  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402
from fastapi import HTTPException  # noqa: E402

from services.community.app.main import app  # noqa: E402
from services.community.app.security import normalize_phone  # noqa: E402

client = TestClient(app)


def login(phone="07 08 09 10 11", name="Awa"):
    code = client.post("/auth/request-otp", json={"phone_number": phone}).json()["demo_code"]
    response = client.post("/auth/verify-otp", json={"phone_number": phone, "code": code, "full_name": name, "role": "STUDENT"})
    return response.json()["access_token"]


class PhoneTests(unittest.TestCase):
    def test_ivorian_formats_are_normalized(self):
        for raw in ("07 08 09 10 11", "0708091011", "+225 07 08 09 10 11", "002250708091011"):
            self.assertEqual(normalize_phone(raw), "+2250708091011")

    def test_invalid_numbers_are_rejected(self):
        for raw in ("12345", "7 08 09 10 11", "+33 6 12 34 56 78"):
            with self.assertRaises(HTTPException):
                normalize_phone(raw)


class AuthTests(unittest.TestCase):
    def test_login_creates_account_and_session(self):
        phone = "07 11 22 33 44"
        request = client.post("/auth/request-otp", json={"phone_number": phone}).json()
        self.assertEqual(len(request["demo_code"]), 6)
        verified = client.post("/auth/verify-otp", json={"phone_number": phone, "code": request["demo_code"], "full_name": "Koffi"}).json()
        self.assertTrue(verified["is_new_user"])
        me = client.get("/auth/me", headers={"Authorization": f"Bearer {verified['access_token']}"}).json()
        self.assertEqual((me["phone_number"], me["full_name"]), ("+2250711223344", "Koffi"))

    def test_wrong_code_is_rejected_and_attempts_are_limited(self):
        phone = "07 02 03 04 05"
        code = client.post("/auth/request-otp", json={"phone_number": phone}).json()["demo_code"]
        wrong = f"{(int(code) + 1) % 1_000_000:06d}"
        for _ in range(3):
            self.assertEqual(client.post("/auth/verify-otp", json={"phone_number": phone, "code": wrong}).status_code, 400)
        self.assertEqual(client.post("/auth/verify-otp", json={"phone_number": phone, "code": wrong}).status_code, 429)
        # Once blocked, even the right code needs a new request.
        self.assertEqual(client.post("/auth/verify-otp", json={"phone_number": phone, "code": code}).status_code, 429)

    def test_session_lasts_thirty_days(self):
        phone = "07 55 66 77 88"
        code = client.post("/auth/request-otp", json={"phone_number": phone}).json()["demo_code"]
        token = client.post("/auth/verify-otp", json={"phone_number": phone, "code": code}).json()["access_token"]
        claims = jwt.decode(token, options={"verify_signature": False})
        self.assertAlmostEqual(claims["exp"] - time.time(), 30 * 24 * 3600, delta=120)

    def test_code_cannot_be_reused(self):
        phone = "07 77 77 77 77"
        code = client.post("/auth/request-otp", json={"phone_number": phone}).json()["demo_code"]
        self.assertEqual(client.post("/auth/verify-otp", json={"phone_number": phone, "code": code}).status_code, 200)
        self.assertEqual(client.post("/auth/verify-otp", json={"phone_number": phone, "code": code}).status_code, 400)

    def test_code_requests_are_rate_limited(self):
        phone = "07 55 55 55 55"
        statuses = [client.post("/auth/request-otp", json={"phone_number": phone}).status_code for _ in range(4)]
        self.assertEqual(statuses, [200, 200, 200, 429])

    def test_only_orange_mobile_numbers_get_a_code(self):
        for raw, operator in (("05 11 22 33 44", "MTN"), ("01 11 22 33 44", "Moov"), ("27 22 33 44 55", "fixe Orange")):
            response = client.post("/auth/request-otp", json={"phone_number": raw})
            self.assertEqual(response.status_code, 400)
            self.assertIn(operator, response.json()["detail"])
            self.assertIn("07", response.json()["detail"])
        self.assertEqual(client.post("/auth/verify-otp", json={"phone_number": "05 11 22 33 44", "code": "123456"}).status_code, 400)

    def test_protected_routes_need_a_valid_token(self):
        self.assertEqual(client.get("/auth/me").status_code, 401)
        self.assertEqual(client.get("/auth/me", headers={"Authorization": "Bearer faux"}).status_code, 401)


class FareTests(unittest.TestCase):
    def test_fare_is_validated_after_three_matching_reports(self):
        line = "ligne-test-28"
        for index, amount in enumerate((200, 200, 225)):
            token = login(phone=f"07 00 00 00 0{index}", name=f"Usager {index}")
            summary = client.post("/fares/reports", json={"line_id": line, "mode": "sotra", "amount": amount}, headers={"Authorization": f"Bearer {token}"}).json()
        self.assertEqual((summary["reports"], summary["median_fcfa"], summary["validated"]), (3, 200, True))

    def test_a_traveller_counts_once_per_line(self):
        token = login(phone="07 12 12 12 12")
        for amount in (300, 350):
            summary = client.post("/fares/reports", json={"line_id": "ligne-unique", "mode": "gbaka", "amount": amount}, headers={"Authorization": f"Bearer {token}"}).json()
        self.assertEqual((summary["reports"], summary["median_fcfa"]), (1, 350))

    def test_every_price_is_kept_with_what_explains_it(self):
        from datetime import datetime, timedelta, timezone
        from services.community.app.models import FareReport, SessionLocal
        auth = {"Authorization": f"Bearer {login('0708091777')}"}
        stretch = {"board": {"name": "Siporex", "lat": 5.356, "lon": -4.074}, "alight": {"name": "Adjamé Liberté", "lat": 5.35, "lon": -4.025},
                   "distance_km": 7.4, "estimated_fcfa": 400, "incidents": 1}
        send = lambda amount, **more: client.post("/fares/reports", json={"line_id": "ligne-troncon", "mode": "gbaka", "amount": amount, **more}, headers=auth).json()
        send(250)
        first = send(300, **stretch)  # une correction dans les 5 minutes remplace
        with SessionLocal() as db:
            rows = db.query(FareReport).filter(FareReport.line_id == "ligne-troncon").all()
            self.assertEqual([(r.amount, r.board_name, r.alight_lon, r.distance_km, r.estimated_fcfa, r.incidents, r.payments) for r in rows],
                             [(300, "Siporex", -4.025, 7.4, 400, 1, None)])
            rows[0].created_at = datetime.now(timezone.utc) - timedelta(hours=6)
            db.commit()
        second = send(500, **stretch)  # le soir : un autre fait, les deux restent, le voyageur compte une fois
        self.assertEqual((second["reports"], second["median_fcfa"]), (1, 500))
        with SessionLocal() as db:
            self.assertEqual(db.query(FareReport).filter(FareReport.line_id == "ligne-troncon").count(), 2)
        # Payé en deux fois : gardé, mais ce n'est pas le prix habituel de la ligne.
        after = client.patch(f"/fares/reports/{second['report_id']}", json={"payments": 2}, headers=auth).json()
        self.assertEqual((after["reports"], after["median_fcfa"]), (1, 300))
        self.assertNotEqual(first["report_id"], second["report_id"])
        self.assertEqual(client.get("/users/me/privacy", headers=auth).json()["fare_reports"], 2)

    def test_only_its_author_completes_a_price(self):
        mine, other = ({"Authorization": f"Bearer {login(number)}"} for number in ("0708091778", "0708091779"))
        report = client.post("/fares/reports", json={"line_id": "ligne-auteur", "mode": "woro", "amount": 200}, headers=mine).json()["report_id"]
        self.assertEqual(client.patch(f"/fares/reports/{report}", json={"payments": 2}, headers=other).status_code, 404)
        self.assertEqual(client.patch(f"/fares/reports/{report}", json={"payments": 2}).status_code, 401)
        self.assertEqual(client.patch(f"/fares/reports/{report}", json={"payments": 3}, headers=mine).status_code, 422)

    def test_a_stop_outside_the_covered_area_is_refused(self):
        auth = {"Authorization": f"Bearer {login('0708091780')}"}
        body = {"line_id": "ligne-paris", "mode": "gbaka", "amount": 200, "board": {"name": "Paris", "lat": 48.8, "lon": 2.3}}
        self.assertEqual(client.post("/fares/reports", json=body, headers=auth).status_code, 422)

    def test_a_table_made_before_the_context_gets_its_columns_and_keeps_its_rows(self):
        from sqlalchemy import create_engine, text
        from services.community.app.models import Base, add_missing_columns
        old = create_engine("sqlite://")
        Base.metadata.create_all(old)
        with old.begin() as db:
            db.execute(text("DROP TABLE community_fare_reports"))
            db.execute(text("CREATE TABLE community_fare_reports (id VARCHAR(36) PRIMARY KEY, user_id VARCHAR(36), line_id VARCHAR(64), mode VARCHAR(20), amount FLOAT, created_at DATETIME)"))
            db.execute(text("INSERT INTO community_fare_reports (id, amount) VALUES ('a', 300)"))
        self.assertEqual(len(add_missing_columns(old)), 10)
        self.assertEqual(add_missing_columns(old), [])
        with old.begin() as db:
            self.assertEqual(db.execute(text("SELECT amount, board_name, payments FROM community_fare_reports")).one(), (300, None, None))

    def test_reporting_a_fare_needs_an_account(self):
        self.assertEqual(client.post("/fares/reports", json={"line_id": "x", "mode": "taxi", "amount": 1000}).status_code, 401)

    def test_unknown_line_has_no_fare_yet(self):
        self.assertEqual(client.get("/fares", params={"line_id": "inconnue"}).json()[0]["validated"], False)


class TripRatingTests(unittest.TestCase):
    """« Comment s'est passé ton trajet ? » : la note de l'arrivée est vraiment gardée, avec les lignes."""

    def test_rating_is_kept_with_the_lines(self):
        token = login(phone="07 41 41 41 41", name="Koffi")
        rating = {"rating": 4, "line_ids": ["Line:relation:123", " "], "modes": ["walk", "gbaka"]}
        response = client.post("/trips/ratings", json=rating, headers={"Authorization": f"Bearer {token}"})
        self.assertEqual(response.status_code, 201)
        self.assertEqual(response.json(), {"rating": 4, "line_ids": ["Line:relation:123"]})
        from services.community.app.models import SessionLocal, TripRating
        with SessionLocal() as db:
            kept = db.query(TripRating).filter(TripRating.line_ids == "Line:relation:123").one()
            self.assertEqual((kept.rating, kept.modes), (4, "walk,gbaka"))

    def test_rating_needs_an_account(self):
        self.assertEqual(client.post("/trips/ratings", json={"rating": 5}).status_code, 401)

    def test_rating_is_one_to_five_stars(self):
        auth = {"Authorization": f"Bearer {login(phone='07 42 42 42 42')}"}
        for stars in (0, 6):
            self.assertEqual(client.post("/trips/ratings", json={"rating": stars}, headers=auth).status_code, 422)


class DevSecretTests(unittest.TestCase):
    def test_development_key_survives_restarts(self):
        # Bug observé : une clé neuve à chaque redémarrage déconnectait tout le monde
        # (et « Supprimer mon compte » échouait avec « Connexion requise »).
        from services.community.app.config import dev_secret
        path = Path(tempfile.mkdtemp(), "dev-jwt-secret")
        first = dev_secret(path)
        self.assertGreaterEqual(len(first), 32)
        self.assertEqual(dev_secret(path), first)


class PrivacyTests(unittest.TestCase):
    """Écran Confidentialité : ce que SIRA garde, suppression réelle du compte, codes SMS effacés."""

    def test_summary_of_kept_data(self):
        token = login(phone="07 31 31 31 31", name="Adjoua")
        auth = {"Authorization": f"Bearer {token}"}
        client.post("/fares/reports", json={"line_id": "ligne-privacy", "mode": "woro", "amount": 300}, headers=auth)
        client.post("/trips/ratings", json={"rating": 5, "line_ids": ["ligne-privacy"]}, headers=auth)
        data = client.get("/users/me/privacy", headers=auth).json()
        self.assertEqual((data["phone_number"], data["full_name"], data["fare_reports"], data["trip_ratings"]),
                         ("+2250731313131", "Adjoua", 1, 1))
        self.assertIn("created_at", data)
        self.assertEqual(client.get("/users/me/privacy").status_code, 401)

    def test_account_deletion_erases_everything(self):
        token = login(phone="07 32 32 32 32", name="Yao")
        auth = {"Authorization": f"Bearer {token}"}
        client.post("/fares/reports", json={"line_id": "ligne-effacee", "mode": "gbaka", "amount": 500}, headers=auth)
        client.post("/trips/ratings", json={"rating": 2, "line_ids": ["ligne-effacee"]}, headers=auth)
        self.assertEqual(client.delete("/users/me", headers=auth).status_code, 204)
        # Le jeton ne sert plus, le prix partagé ne compte plus, le numéro n'a plus de code en base.
        self.assertEqual(client.get("/auth/me", headers=auth).status_code, 401)
        self.assertEqual(client.get("/fares", params={"line_id": "ligne-effacee"}).json()[0]["reports"], 0)
        from services.community.app.models import OtpCode, SessionLocal, TripRating
        with SessionLocal() as db:
            self.assertEqual(db.query(OtpCode).filter(OtpCode.phone_number == "+2250732323232").count(), 0)
            self.assertEqual(db.query(TripRating).filter(TripRating.line_ids == "ligne-effacee").count(), 0)
        # Le même numéro peut recréer un compte, comme un nouveau voyageur.
        again = client.post("/auth/verify-otp", json={"phone_number": "07 32 32 32 32", "code": client.post(
            "/auth/request-otp", json={"phone_number": "07 32 32 32 32"}).json()["demo_code"]}).json()
        self.assertTrue(again["is_new_user"])

    def test_deletion_needs_an_account(self):
        self.assertEqual(client.delete("/users/me").status_code, 401)

    def test_old_codes_are_erased_after_a_day(self):
        from datetime import datetime, timedelta, timezone
        from services.community.app.models import OtpCode, SessionLocal
        with SessionLocal() as db:
            db.add(OtpCode(phone_number="+2250733333333", code_hash="x", expires_at=datetime.now(timezone.utc),
                           created_at=datetime.now(timezone.utc) - timedelta(hours=25)))
            db.commit()
        client.post("/auth/request-otp", json={"phone_number": "07 34 34 34 34"})
        with SessionLocal() as db:
            self.assertEqual(db.query(OtpCode).filter(OtpCode.phone_number == "+2250733333333").count(), 0)


if __name__ == "__main__":
    unittest.main()
