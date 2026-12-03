#!/usr/bin/env bash
set -euo pipefail
export XARCHIVE_IMAGE="${1:?provide the release image}"
test "$(docker compose -f compose.yaml config --images)" = "$XARCHIVE_IMAGE"
test "$(docker compose -f compose.nas.yaml config --images)" = "$XARCHIVE_IMAGE"
test "$(docker compose -f compose.yaml -f compose.build.yaml config --images)" = xarchive:local
