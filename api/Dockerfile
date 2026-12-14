########## Base (unchanged) ##########
ARG PY_TAG=3.13
FROM python:${PY_TAG}-slim-bookworm AS base
ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    VENV_PATH=/opt/venv \
    PATH="/opt/venv/bin:$PATH"

RUN python -m venv $VENV_PATH && \
    mkdir -p /src

########## Builder ###############
FROM base AS builder

# 1. OS deps for compiling Python wheels
RUN apt-get update && apt-get install -y --no-install-recommends \
      build-essential libpq-dev \
  && rm -rf /var/lib/apt/lists/*

# 2. Install uv **inside** the venv
RUN $VENV_PATH/bin/pip install --no-cache-dir --upgrade pip uv

WORKDIR /src
COPY pyproject.toml poetry.lock* /src/

# 3. Install project deps *into the venv* (drop --system)
RUN uv pip install --no-cache -r pyproject.toml

########## Runtime ###############
FROM base AS runtime

RUN apt-get update && apt-get install -y --no-install-recommends \
      netcat-openbsd libpq5 nginx \
  && rm -rf /var/lib/apt/lists/*

# Copy the populated venv
COPY --from=builder $VENV_PATH $VENV_PATH

# Copy static Centrifugo v6 binary for co-located WebSocket handling on Render
COPY --from=centrifugo/centrifugo:v6 /usr/local/bin/centrifugo /usr/local/bin/centrifugo

WORKDIR /app
COPY . /app

RUN chmod +x /app/scripts/*.sh /app/scripts/production/*.sh
EXPOSE 8000
ENTRYPOINT ["./scripts/entrypoint.sh"]
