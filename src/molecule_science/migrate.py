"""Explicitly apply checked-in database migrations: python -m molecule_science.migrate"""
from .postgres_store import close_pool, migrate


if __name__ == "__main__":
    try:
        migrate()
    finally:
        close_pool()  # shut the connection pool down cleanly so the process exits at once
