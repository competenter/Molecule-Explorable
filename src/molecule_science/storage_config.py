"""Storage backend selection and fail-closed production configuration."""
from __future__ import annotations

import os
from urllib.parse import parse_qs, urlsplit


def backend_name() -> str:
    configured = os.environ.get("MOLECULE_STORAGE_BACKEND")
    production = os.environ.get("NODE_ENV", "").lower() == "production"
    if production:
        if configured not in (None, "postgres"):
            raise RuntimeError("Production requires PostgreSQL persistence; filesystem storage is disabled.")
        if not os.environ.get("DATABASE_URL"):
            raise RuntimeError("DATABASE_URL is required for production PostgreSQL persistence.")
        return "postgres"
    if configured is not None:
        if configured not in {"postgres", "filesystem"}:
            raise RuntimeError("MOLECULE_STORAGE_BACKEND must be 'postgres' or 'filesystem'.")
        if configured == "postgres" and not os.environ.get("DATABASE_URL"):
            raise RuntimeError("DATABASE_URL is required when PostgreSQL storage is selected.")
        return configured
    return "filesystem"


def database_url() -> str:
    value = os.environ.get("DATABASE_URL")
    if not value:
        raise RuntimeError("DATABASE_URL is required for PostgreSQL persistence.")
    parsed = urlsplit(value)
    if parsed.scheme not in {"postgres", "postgresql"} or not parsed.hostname:
        raise RuntimeError("DATABASE_URL must be a PostgreSQL connection URL.")
    local_hosts = {"localhost", "127.0.0.1", "::1", "postgres", "molecule-postgres"}
    if parsed.hostname.lower() not in local_hosts:
        query = parse_qs(parsed.query)
        sslmode = query.get("sslmode", [""])[-1].lower()
        if sslmode not in {"verify-ca", "verify-full"}:
            raise RuntimeError("Remote PostgreSQL DATABASE_URL must verify the server certificate: use sslmode=verify-full (or verify-ca).")
        if not (query.get("sslrootcert", [""])[-1] or os.environ.get("PGSSLROOTCERT")):
            raise RuntimeError("Remote PostgreSQL certificate verification needs a CA bundle: set sslrootcert in DATABASE_URL or PGSSLROOTCERT.")
    return value
