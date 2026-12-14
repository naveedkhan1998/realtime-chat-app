#!/bin/bash

set -euo pipefail

export DJANGO_DEBUG=False
exec /app/scripts/entrypoint.sh "$@"
