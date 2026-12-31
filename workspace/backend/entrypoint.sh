#!/bin/sh
set -e

# RUN_MIGRATIONS=1 brings the database schema up to date before the server
# starts. The docker-compose files set it, so a fresh `docker compose up` has
# its tables. Leave it unset when several replicas start at once and run
# `alembic upgrade head` once from your deploy step instead.
if [ "${RUN_MIGRATIONS:-0}" = "1" ]; then
    alembic upgrade head
fi

# A command given to the container replaces the default server start
# (docker-compose.yml uses this for --reload).
if [ "$#" -gt 0 ]; then
    exec "$@"
fi

# Two workers keep /health responsive while the other worker is busy. Each
# worker holds its own database pool (pool_size=40 + max_overflow=8, see
# app/database.py), so size your database's max_connections for
# replicas x workers x 48.
#
# We intentionally do NOT use --limit-concurrency: uvicorn's 503s for
# that limit are sent before the Starlette CORS middleware runs, so
# browsers see them as CORS errors instead of clean 503s. Back-pressure
# is handled by pool_timeout in database.py.
exec uvicorn app.main:app --host 0.0.0.0 --port "${PORT:-8000}" \
    --workers "${WEB_CONCURRENCY:-2}"
