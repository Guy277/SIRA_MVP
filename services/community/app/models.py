"""Persistence of accounts, one-time codes, community fare reports and trip ratings."""

from __future__ import annotations

import uuid
from datetime import datetime, timezone
from pathlib import Path

from sqlalchemy import Boolean, DateTime, Float, ForeignKey, Integer, String, create_engine, inspect, text
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column, sessionmaker

from .config import settings


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _id() -> str:
    return str(uuid.uuid4())


class Base(DeclarativeBase):
    pass


class User(Base):
    __tablename__ = "community_users"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_id)
    phone_number: Mapped[str] = mapped_column(String(20), unique=True, index=True)
    full_name: Mapped[str | None] = mapped_column(String(100), nullable=True)
    # Profile from the specification's targets: STUDENT, WORKER, TRADER, DRIVER, TOURIST.
    role: Mapped[str] = mapped_column(String(20), default="WORKER")
    is_active: Mapped[bool] = mapped_column(Boolean, default=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_now)


class OtpCode(Base):
    __tablename__ = "community_otp_codes"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_id)
    phone_number: Mapped[str] = mapped_column(String(20), index=True)
    # Only a salted hash of the code is stored.
    code_hash: Mapped[str] = mapped_column(String(128))
    attempts: Mapped[int] = mapped_column(Integer, default=0)
    used: Mapped[bool] = mapped_column(Boolean, default=False)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_now)


class FareReport(Base):
    """Price a traveller actually paid on a line (cahier des charges : confirmer ou corriger le prix payé).

    Every price is kept, with what explains it, to learn the usual price of a stretch and what makes it move
    (docs/prix-terrain.md). The hour, the day and the holidays come from created_at. Never the traveller's position:
    only the line's own stops.
    """

    __tablename__ = "community_fare_reports"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_id)
    user_id: Mapped[str] = mapped_column(String(36), ForeignKey("community_users.id", ondelete="CASCADE"), index=True)
    # Line ids of the SIRA transport graph (open data line ids) or "taxi".
    line_id: Mapped[str] = mapped_column(String(64), index=True)
    mode: Mapped[str] = mapped_column(String(20))
    amount: Mapped[float] = mapped_column(Float)  # en tout, même payé en deux fois
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_now)
    # Le tronçon prévu par SIRA : où monter, où descendre.
    board_name: Mapped[str | None] = mapped_column(String(120), nullable=True)
    board_lat: Mapped[float | None] = mapped_column(Float, nullable=True)
    board_lon: Mapped[float | None] = mapped_column(Float, nullable=True)
    alight_name: Mapped[str | None] = mapped_column(String(120), nullable=True)
    alight_lat: Mapped[float | None] = mapped_column(Float, nullable=True)
    alight_lon: Mapped[float | None] = mapped_column(Float, nullable=True)
    distance_km: Mapped[float | None] = mapped_column(Float, nullable=True)
    # Ce que SIRA annonçait : l'écart avec le prix payé mesure son erreur.
    estimated_fcfa: Mapped[float | None] = mapped_column(Float, nullable=True)
    # Incidents confirmés sur le trajet à l'arrivée (embouteillage, inondation…).
    incidents: Mapped[int | None] = mapped_column(Integer, nullable=True)
    # 2 : la ligne a été coupée en route et payée deux fois. Vide : le voyageur n'a pas répondu.
    payments: Mapped[int | None] = mapped_column(Integer, nullable=True)


class TripRating(Base):
    """Note de 1 à 5 donnée à l'arrivée d'un trajet guidé par SIRA, avec les lignes empruntées."""

    __tablename__ = "community_trip_ratings"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_id)
    user_id: Mapped[str] = mapped_column(String(36), ForeignKey("community_users.id", ondelete="CASCADE"), index=True)
    rating: Mapped[int] = mapped_column(Integer)
    # Lignes du graphe SIRA et modes du trajet, séparés par des virgules.
    line_ids: Mapped[str] = mapped_column(String(700), default="")
    modes: Mapped[str] = mapped_column(String(100), default="")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_now)


if settings.database_url.startswith("sqlite:///"):
    Path(settings.database_url.removeprefix("sqlite:///")).parent.mkdir(parents=True, exist_ok=True)

engine = create_engine(
    settings.database_url,
    connect_args={"check_same_thread": False} if settings.database_url.startswith("sqlite") else {},
)
SessionLocal = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)


def add_missing_columns(bind) -> list[str]:
    """create_all() crée les tables, pas les colonnes ajoutées ensuite à une table déjà là. Seulement des colonnes
    facultatives : rien n'est jamais modifié ni supprimé."""
    added = []
    inspector = inspect(bind)
    for table in Base.metadata.sorted_tables:
        known = {column["name"] for column in inspector.get_columns(table.name)}
        for column in table.columns:
            if column.name in known:
                continue
            if not column.nullable:
                raise RuntimeError(f"Colonne obligatoire à ajouter à la main : {table.name}.{column.name}")
            with bind.begin() as connection:
                connection.execute(text(f"ALTER TABLE {table.name} ADD COLUMN {column.name} {column.type.compile(bind.dialect)}"))
            added.append(f"{table.name}.{column.name}")
    return added


def init_db() -> None:
    Base.metadata.create_all(engine)
    add_missing_columns(engine)


def get_db():
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()
