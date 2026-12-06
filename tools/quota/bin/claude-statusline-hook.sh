#!/usr/bin/env bash
# Throttled (>=15s) Claude Code statusLine hook posting rate_limits to local quota HTTP server.
set -euo pipefail

PORT="${QUOTA_PORT:-6771}"
while [ $# -gt 0 ]; do
  case "$1" in
    --port)
      PORT="${2:-}"
      shift 2 || exit 0
      ;;
    --port=*)
      PORT="${1#--port=}"
      shift
      ;;
    *)
      shift
      ;;
  esac
done

case "$PORT" in
  ''|*[!0-9]*) exit 0 ;;
esac
if [ "$PORT" -lt 1 ] || [ "$PORT" -gt 65535 ]; then
  exit 0
fi

STATE_DIR="${QUOTA_STATE:-$HOME/.config/quota}"
if [ -L "$STATE_DIR" ]; then
  exit 0
fi
if [ ! -d "$STATE_DIR" ]; then
  mkdir -p "$STATE_DIR" 2>/dev/null || exit 0
  chmod 700 "$STATE_DIR" 2>/dev/null || true
fi

STAMP_FILE="$STATE_DIR/claude-statusline.last_post"
if [ -L "$STAMP_FILE" ]; then
  exit 0
fi

NOW_SEC="$(date +%s 2>/dev/null || echo 0)"
case "$NOW_SEC" in
  ''|*[!0-9]*) exit 0 ;;
esac

if [ -f "$STAMP_FILE" ]; then
  PREV_SEC="$(head -c 32 "$STAMP_FILE" 2>/dev/null | tr -d '\r\n ' || true)"
  case "$PREV_SEC" in
    ''|*[!0-9]*) PREV_SEC=0 ;;
  esac
  if [ "$NOW_SEC" -ge "$PREV_SEC" ] && [ $((NOW_SEC - PREV_SEC)) -lt 15 ]; then
    exit 0
  fi
fi

PAYLOAD="$(head -c 65536 2>/dev/null || true)"
if [ -z "$PAYLOAD" ]; then
  exit 0
fi

case "$PAYLOAD" in
  *rate_limits*|*five_hour*|*seven_day*|*fable_weekly*|*extra_usage*) ;;
  *) exit 0 ;;
esac

if ! command -v curl >/dev/null 2>&1; then
  exit 0
fi

TMP_STAMP=""
(
  umask 077
  TMP_STAMP="$(mktemp "$STATE_DIR/.claude-statusline.last_post.tmp.XXXXXX" 2>/dev/null || true)"
  if [ -n "$TMP_STAMP" ] && [ ! -L "$STAMP_FILE" ]; then
    if printf '%s\n' "$NOW_SEC" > "$TMP_STAMP" 2>/dev/null; then
      mv -f "$TMP_STAMP" "$STAMP_FILE" 2>/dev/null || rm -f "$TMP_STAMP" 2>/dev/null || true
    else
      rm -f "$TMP_STAMP" 2>/dev/null || true
    fi
  elif [ -n "$TMP_STAMP" ]; then
    rm -f "$TMP_STAMP" 2>/dev/null || true
  fi
) || true

printf '%s' "$PAYLOAD" | curl -sS --connect-timeout 0.5 --max-time 1 \
  -X POST -H "Content-Type: application/json" \
  --data-binary @- \
  "http://127.0.0.1:${PORT}/statusline/claude" >/dev/null 2>&1 || true

exit 0
