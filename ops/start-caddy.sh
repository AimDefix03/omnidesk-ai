#!/bin/sh
set -eu

fail() {
  printf '%s\n' "Caddy preflight failed: $1" >&2
  exit 78
}

auth_secret=${AUTH_PROXY_SECRET-}
booking_secret=${PUBLIC_BOOKING_PROXY_SECRET-}
site_address=${OMNIDESK_SITE_ADDRESS-}

[ -n "$site_address" ] || fail "OMNIDESK_SITE_ADDRESS is required"
case "$site_address" in
  *[!a-zA-Z0-9.:-]*) fail "OMNIDESK_SITE_ADDRESS contains unsupported characters" ;;
esac
[ "${#auth_secret}" -eq 64 ] || fail "AUTH_PROXY_SECRET must be 64 hexadecimal characters"
[ "${#booking_secret}" -eq 64 ] || fail "PUBLIC_BOOKING_PROXY_SECRET must be 64 hexadecimal characters"
case "$auth_secret" in
  *[!0-9a-fA-F]*) fail "AUTH_PROXY_SECRET must be hexadecimal" ;;
esac
case "$booking_secret" in
  *[!0-9a-fA-F]*) fail "PUBLIC_BOOKING_PROXY_SECRET must be hexadecimal" ;;
esac
[ "$auth_secret" != "$booking_secret" ] || fail "proxy secrets must differ"

if [ "${1-}" = "--check" ] && [ "$#" -eq 1 ]; then
  exit 0
fi
[ "$#" -eq 0 ] || fail "unexpected arguments"

exec caddy run --config /etc/caddy/Caddyfile --adapter caddyfile
