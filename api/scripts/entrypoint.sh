#!/bin/bash

set -euo pipefail

echo "Entrypoint script starting..."

# If command arguments are passed, execute them instead
if [ "$#" -gt 0 ]; then
    exec "$@"
fi

# Check if we are in production or development
# If DJANGO_DEBUG is missing, default to False (Production behavior)
DEBUG=${DJANGO_DEBUG:-False}

if [ "$DEBUG" = "True" ] || [ "$DEBUG" = "true" ] || [ "$DEBUG" = "1" ]; then
    # Development settings
    echo "Running in development mode..."
    echo "Applying migrations..."
    python3 manage.py migrate

    echo "Starting Django development server..."
    exec python3 manage.py runserver 0.0.0.0:8000
else
    # Production settings: Co-located Nginx ($PORT) + Gunicorn (8002) + Centrifugo (8001)
    echo "Running in production mode (Nginx + Gunicorn + Centrifugo)..."

    LISTEN_PORT="${PORT:-8000}"
    DJANGO_PORT="${DJANGO_INTERNAL_PORT:-8002}"
    CENTRIFUGO_PORT="${CENTRIFUGO_INTERNAL_PORT:-8001}"
    GUNICORN_WORKERS="${GUNICORN_WORKERS:-2}"
    GUNICORN_THREADS="${GUNICORN_THREADS:-4}"

    # Render Nginx config with active Render $PORT
    sed "s/__PORT__/${LISTEN_PORT}/g" /app/nginx/render.conf.template > /tmp/nginx.conf

    # Internal loopback URLs for Django -> Centrifugo and Centrifugo -> Django
    export CENTRIFUGO_API_URL="${CENTRIFUGO_API_URL:-http://127.0.0.1:${CENTRIFUGO_PORT}/api}"
    export CENTRIFUGO_WS_URL="${CENTRIFUGO_WS_URL:-/connection/websocket}"

    PIDS=()
    cleanup() {
        echo "Shutting down child processes..."
        for pid in "${PIDS[@]}"; do
            kill -TERM "$pid" 2>/dev/null || true
        done
        wait || true
    }
    trap cleanup SIGTERM SIGINT

    echo "Starting Centrifugo on 127.0.0.1:${CENTRIFUGO_PORT}..."
    (
        export CENTRIFUGO_HTTP_SERVER_ADDRESS="127.0.0.1"
        export CENTRIFUGO_HTTP_SERVER_PORT="${CENTRIFUGO_PORT}"
        export CENTRIFUGO_HTTP_API_KEY="${CENTRIFUGO_API_KEY:-dev-centrifugo-api-key-change-me}"
        export CENTRIFUGO_CLIENT_TOKEN_HMAC_SECRET_KEY="${CENTRIFUGO_TOKEN_HMAC_SECRET_KEY:-dev-centrifugo-hmac-secret-key-32-bytes-minimum}"
        export CENTRIFUGO_RPC_PROXY_ENDPOINT="http://127.0.0.1:${DJANGO_PORT}/api/chat/centrifugo/rpc/"
        export CENTRIFUGO_CHANNEL_PROXY_SUBSCRIBE_ENDPOINT="http://127.0.0.1:${DJANGO_PORT}/api/chat/centrifugo/subscribe/"
        unset CENTRIFUGO_API_KEY CENTRIFUGO_TOKEN_HMAC_SECRET_KEY CENTRIFUGO_API_URL CENTRIFUGO_WS_URL CENTRIFUGO_ENABLED CENTRIFUGO_TOKEN_TTL_SECONDS CENTRIFUGO_PROXY_SECRET CENTRIFUGO_INTERNAL_PORT
        exec /usr/local/bin/centrifugo -c /app/centrifugo/config.json
    ) &
    PIDS+=($!)

    echo "Starting Gunicorn on 127.0.0.1:${DJANGO_PORT} (workers=${GUNICORN_WORKERS}, threads=${GUNICORN_THREADS})..."
    gunicorn config.wsgi:application \
        --bind "127.0.0.1:${DJANGO_PORT}" \
        --workers "${GUNICORN_WORKERS}" \
        --threads "${GUNICORN_THREADS}" \
        --timeout 120 \
        --access-logfile - \
        --error-logfile - &
    PIDS+=($!)

    echo "Starting Nginx on 0.0.0.0:${LISTEN_PORT}..."
    nginx -c /tmp/nginx.conf -g "daemon off;" &
    PIDS+=($!)

    # Exit if any managed process dies so Render restarts the container cleanly
    wait -n "${PIDS[@]}"
    EXIT_CODE=$?
    echo "A managed process exited with status ${EXIT_CODE}; stopping remaining processes..."
    cleanup
    exit "${EXIT_CODE}"
fi
