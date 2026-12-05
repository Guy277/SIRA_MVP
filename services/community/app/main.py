"""SIRA community service: phone accounts, community fares and trip ratings.

Built from the AKA branch (Aka Abraham): OTP login through Orange, JWT
sessions and crowd-validated fares (validated after 3 matching reports).
It sits behind the NestJS API, which forwards /auth, /users, /fares and /trips.
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from statistics import median
from typing import Literal

from fastapi import Depends, FastAPI, HTTPException, Query, Response
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from .models import FareReport, OtpCode, TripRating, User, get_db, init_db
from .security import OTP_DIGITS, current_user, request_otp, user_payload, verify_otp

Role = Literal["STUDENT", "WORKER", "TRADER", "DRIVER", "TOURIST"]
Mode = Literal["walk", "wait", "transfer", "sotra", "gbaka", "woro", "taxi", "boat"]
FARE_TOLERANCE_FCFA = 50
FARE_VALIDATION_COUNT = 3
# The same traveller giving another price for the same line within this time corrects the first one.
FARE_CORRECTION = timedelta(minutes=5)

app = FastAPI(title="SIRA Community", version="1.0.0", description="Comptes par téléphone et tarifs communautaires.")
init_db()


class OtpRequest(BaseModel):
    phone_number: str = Field(examples=["07 08 09 10 11"])


class OtpVerify(BaseModel):
    phone_number: str
    code: str = Field(pattern=rf"^\s*\d{{{OTP_DIGITS}}}\s*$")
    full_name: str | None = Field(default=None, max_length=100)
    role: Role | None = None


class ProfileUpdate(BaseModel):
    full_name: str | None = Field(default=None, max_length=100)
    role: Role | None = None


class StopIn(BaseModel):
    """A stop of the line (never the traveller's own position), in the area SIRA covers."""

    name: str | None = Field(default=None, max_length=120)
    lat: float = Field(ge=4.9, le=5.9)
    lon: float = Field(ge=-4.7, le=-3.4)


class FareReportIn(BaseModel):
    line_id: str = Field(min_length=1, max_length=64)
    mode: Literal["sotra", "gbaka", "woro", "taxi", "boat"]
    amount: float = Field(gt=0, le=20_000)
    # Optional: what explains the price (FareReport). An app not yet up to date sends the price alone.
    board: StopIn | None = None
    alight: StopIn | None = None
    distance_km: float | None = Field(default=None, ge=0, le=100)
    estimated_fcfa: float | None = Field(default=None, ge=0, le=20_000)
    incidents: int | None = Field(default=None, ge=0, le=50)


class FarePaymentsIn(BaseModel):
    payments: Literal[1, 2]


class TripRatingIn(BaseModel):
    rating: int = Field(ge=1, le=5)
    line_ids: list[str] = Field(default=[], max_length=10)
    modes: list[Mode] = Field(default=[], max_length=12)


@app.get("/health")
def health():
    return {"status": "ok", "service": "sira-community"}


@app.post("/auth/request-otp")
def auth_request_otp(payload: OtpRequest, db: Session = Depends(get_db)):
    return request_otp(db, payload.phone_number)


@app.post("/auth/verify-otp")
def auth_verify_otp(payload: OtpVerify, db: Session = Depends(get_db)):
    return verify_otp(db, payload.phone_number, payload.code, payload.full_name, payload.role)


@app.get("/auth/me")
def auth_me(user: User = Depends(current_user)):
    return user_payload(user)


@app.patch("/users/me")
def update_me(payload: ProfileUpdate, user: User = Depends(current_user), db: Session = Depends(get_db)):
    if payload.full_name is not None:
        user.full_name = payload.full_name.strip() or None
    if payload.role is not None:
        user.role = payload.role
    db.add(user)
    db.commit()
    return user_payload(user)


@app.get("/users/me/privacy")
def my_data(user: User = Depends(current_user), db: Session = Depends(get_db)):
    """Tout ce que SIRA garde sur le voyageur (écran Confidentialité de l'application)."""
    return {**user_payload(user), "created_at": user.created_at.isoformat(),
            "fare_reports": db.query(FareReport).filter(FareReport.user_id == user.id).count(),
            "trip_ratings": db.query(TripRating).filter(TripRating.user_id == user.id).count()}


@app.delete("/users/me", status_code=204)
def delete_me(user: User = Depends(current_user), db: Session = Depends(get_db)):
    """Suppression définitive (loi n° 2013-450) : compte, prix partagés, notes de trajet et codes SMS de ce numéro."""
    db.query(FareReport).filter(FareReport.user_id == user.id).delete()
    db.query(TripRating).filter(TripRating.user_id == user.id).delete()
    db.query(OtpCode).filter(OtpCode.phone_number == user.phone_number).delete()
    db.delete(user)
    db.commit()
    return Response(status_code=204)


def line_fares(db: Session, line_id: str) -> list[FareReport]:
    return db.query(FareReport).filter(FareReport.line_id == line_id).order_by(FareReport.created_at).all()


def fare_summary(line_id: str, reports: list[FareReport]) -> dict:
    """Usual price: the median of what travellers last paid; validated once enough agree with it.
    Each traveller counts once. A line cut in two and paid twice is kept to learn from, but is not its usual price."""
    latest: dict[str, FareReport] = {}
    for report in reports:  # oldest first (line_fares)
        if report.payments != 2:
            latest[report.user_id] = report
    reports = list(latest.values())
    if not reports:
        return {"line_id": line_id, "reports": 0, "median_fcfa": None, "validated": False}
    amounts = [report.amount for report in reports]
    middle = median(amounts)
    agreeing = sum(1 for amount in amounts if abs(amount - middle) <= FARE_TOLERANCE_FCFA)
    return {
        "line_id": line_id,
        "reports": len(amounts),
        "median_fcfa": round(middle / 25) * 25,
        "agreeing": agreeing,
        "validated": agreeing >= FARE_VALIDATION_COUNT and agreeing / len(amounts) >= 0.6,
    }


@app.post("/fares/reports", status_code=201)
def report_fare(payload: FareReportIn, user: User = Depends(current_user), db: Session = Depends(get_db)):
    # Every price is kept: the same line at noon and at rush hour are two facts. Only a correction replaces the last one.
    db.query(FareReport).filter(FareReport.user_id == user.id, FareReport.line_id == payload.line_id,
                                FareReport.created_at >= datetime.now(timezone.utc) - FARE_CORRECTION).delete()
    report = FareReport(user_id=user.id, line_id=payload.line_id, mode=payload.mode, amount=payload.amount,
                        distance_km=payload.distance_km, estimated_fcfa=payload.estimated_fcfa, incidents=payload.incidents)
    if payload.board:
        report.board_name, report.board_lat, report.board_lon = payload.board.name, payload.board.lat, payload.board.lon
    if payload.alight:
        report.alight_name, report.alight_lat, report.alight_lon = payload.alight.name, payload.alight.lat, payload.alight.lon
    db.add(report)
    db.commit()
    return {**fare_summary(payload.line_id, line_fares(db, payload.line_id)), "report_id": report.id}


@app.patch("/fares/reports/{report_id}")
def complete_fare(report_id: str, payload: FarePaymentsIn, user: User = Depends(current_user), db: Session = Depends(get_db)):
    """« Tu as payé en une ou deux fois ? », asked once the price is sent. Its author only."""
    report = db.query(FareReport).filter(FareReport.id == report_id, FareReport.user_id == user.id).first()
    if report is None:
        raise HTTPException(status_code=404, detail="Prix introuvable.")
    report.payments = payload.payments
    db.commit()
    return fare_summary(report.line_id, line_fares(db, report.line_id))


@app.get("/fares")
def fares(line_id: list[str] = Query(default=[], max_length=20), db: Session = Depends(get_db)):
    if not line_id:
        raise HTTPException(status_code=400, detail="Indique au moins une ligne (line_id).")
    return [fare_summary(line, line_fares(db, line)) for line in line_id]


@app.post("/trips/ratings", status_code=201)
def rate_trip(payload: TripRatingIn, user: User = Depends(current_user), db: Session = Depends(get_db)):
    """Note donnée à l'arrivée (écran « Comment s'est passé ton trajet ? »), gardée avec les lignes empruntées."""
    line_ids = [line.strip()[:64] for line in payload.line_ids if line.strip()]
    db.add(TripRating(user_id=user.id, rating=payload.rating, line_ids=",".join(line_ids), modes=",".join(payload.modes)))
    db.commit()
    return {"rating": payload.rating, "line_ids": line_ids}
