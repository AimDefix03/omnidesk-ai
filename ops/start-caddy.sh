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

case "${OMNIDESK_CADDY_INGRESS-direct}" in
  direct) OMNIDESK_CADDY_INGRESS_OPTIONS='' ;;
  loopback)
    [ "$site_address" = "localhost:8443" ] || fail "loopback ingress requires OMNIDESK_SITE_ADDRESS=localhost:8443"
    OMNIDESK_CADDY_INGRESS_OPTIONS='default_bind 127.0.0.1
    auto_https disable_redirects
    skip_install_trust
    servers {
      protocols h1 h2
    }'
    ;;
  *) fail "OMNIDESK_CADDY_INGRESS must be direct or loopback" ;;
esac
export OMNIDESK_CADDY_INGRESS_OPTIONS

case "$#:${1-}" in
  0:) action=run ;;
  1:--check) exit 0 ;;
  1:--reload) action=reload ;;
  *) fail "unexpected arguments" ;;
esac
exec caddy "$action" --config /etc/caddy/Caddyfile --adapter caddyfile
