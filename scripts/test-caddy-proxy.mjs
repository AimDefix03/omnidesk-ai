import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { isIP } from "node:net";
import { promisify } from "node:util";

const exec = promisify(execFile);
const name = `omnidesk-caddy-${randomBytes(5).toString("hex")}`;
const volume = `${name}-socket`;
const origin = `${name}-origin`;
const proxy = `${name}-proxy`;
const authSecret = randomBytes(32).toString("hex");
const bookingSecret = randomBytes(32).toString("hex");
const token = randomBytes(24).toString("hex");
const caddyfile = new URL("../ops/Caddyfile.example", import.meta.url).pathname;
const startScript = new URL("../ops/start-caddy.sh", import.meta.url).pathname;

async function docker(...args) {
  const { stdout, stderr } = await exec("docker", args, { timeout: 60_000 });
  return (args[0] === "logs" ? `${stdout}${stderr}` : stdout).trim();
}

async function waitFor(check, label) {
  let lastError;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      const result = await check();
      if (result) return result;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`Timed out waiting for ${label}: ${lastError?.message ?? "not ready"}`);
}

const originCode = `
const fs = require('node:fs');
const http = require('node:http');
const socket = '/run/omnidesk/origin.sock';
const server = http.createServer((req, res) => {
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify({ headers: req.headers, url: req.url }));
});
server.listen(socket, () => fs.chmodSync(socket, 0o600));
`;

async function checkPreflight(environment, shouldPass) {
  const args = ["run", "--rm", "--entrypoint", "/bin/sh",
    "-v", `${startScript}:/etc/caddy/start-caddy.sh:ro`];
  for (const [key, value] of Object.entries(environment)) args.push("-e", `${key}=${value}`);
  args.push("caddy:2.10.2-alpine", "/etc/caddy/start-caddy.sh", "--check");
  try {
    await docker(...args);
    assert(shouldPass, "Preflight accepted invalid configuration");
  } catch (error) {
    if (shouldPass) throw error;
    assert.equal(error.code, 78);
    const output = `${error.stdout ?? ""}${error.stderr ?? ""}`;
    assert(output.includes("Caddy preflight failed"));
    assert(!output.includes(authSecret) && !output.includes(bookingSecret), "Preflight leaked a secret");
  }
}

try {
  const validEnvironment = {
    OMNIDESK_SITE_ADDRESS: ":8080",
    AUTH_PROXY_SECRET: authSecret,
    PUBLIC_BOOKING_PROXY_SECRET: bookingSecret,
  };
  await checkPreflight(validEnvironment, true);
  await checkPreflight({ ...validEnvironment, AUTH_PROXY_SECRET: "" }, false);
  await checkPreflight({ ...validEnvironment, AUTH_PROXY_SECRET: "a".repeat(63) }, false);
  await checkPreflight({ ...validEnvironment, AUTH_PROXY_SECRET: `${"a".repeat(63)}z` }, false);
  await checkPreflight({ ...validEnvironment, PUBLIC_BOOKING_PROXY_SECRET: "" }, false);
  await checkPreflight({ ...validEnvironment, PUBLIC_BOOKING_PROXY_SECRET: "b".repeat(63) }, false);
  await checkPreflight({ ...validEnvironment, PUBLIC_BOOKING_PROXY_SECRET: authSecret }, false);
  await checkPreflight({ ...validEnvironment, OMNIDESK_SITE_ADDRESS: "" }, false);
  await checkPreflight({ ...validEnvironment, OMNIDESK_SITE_ADDRESS: "example.com\nrespond bad" }, false);
  await checkPreflight({ ...validEnvironment, OMNIDESK_CADDY_INGRESS: "unknown" }, false);
  await checkPreflight({ ...validEnvironment, OMNIDESK_CADDY_INGRESS: "loopback" }, false);
  await checkPreflight({ ...validEnvironment, OMNIDESK_CADDY_INGRESS: "loopback", OMNIDESK_SITE_ADDRESS: "localhost:8443" }, true);

  await docker("volume", "create", volume);
  await docker("run", "-d", "--name", origin, "-v", `${volume}:/run/omnidesk`,
    "node:24-alpine", "node", "-e", originCode);
  await waitFor(async () => (await docker("exec", origin, "node", "-e",
    "process.exit(require('node:fs').existsSync('/run/omnidesk/origin.sock') ? 0 : 1)")) === "", "origin socket");

  await docker("run", "-d", "--name", proxy, "--user", "0:0", "--entrypoint", "/bin/sh",
    "-p", "127.0.0.1::8080", "-v", `${volume}:/run/omnidesk`,
    "-v", `${caddyfile}:/etc/caddy/Caddyfile:ro`,
    "-v", `${startScript}:/etc/caddy/start-caddy.sh:ro`,
    "-e", "OMNIDESK_SITE_ADDRESS=:8080", "-e", `AUTH_PROXY_SECRET=${authSecret}`,
    "-e", `PUBLIC_BOOKING_PROXY_SECRET=${bookingSecret}`,
    "caddy:2.10.2-alpine", "/etc/caddy/start-caddy.sh");
  const mappedPort = await docker("port", proxy, "8080/tcp");
  const port = Number(mappedPort.match(/:(\d+)$/)?.[1]);
  assert(Number.isInteger(port) && port > 0, `Invalid mapped port: ${mappedPort}`);
  const base = `http://127.0.0.1:${port}`;

  await waitFor(async () => (await fetch(`${base}/health`)).ok, "Caddy proxy");
  const response = await fetch(`${base}/book/${token}?secret=${token}`, {
    headers: {
      "x-auth-client-ip": "198.51.100.99",
      "x-auth-proxy-secret": "spoofed",
      "x-booking-client-ip": "198.51.100.99",
      "x-booking-proxy-secret": "spoofed",
      "x-forwarded-for": "198.51.100.99",
      "x-real-ip": "198.51.100.99",
      forwarded: "for=198.51.100.99",
    },
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("referrer-policy"), "no-referrer");
  const body = await response.json();
  assert.equal(body.url, `/book/${token}?secret=${token}`);
  assert.equal(body.headers["x-auth-proxy-secret"], authSecret);
  assert.equal(body.headers["x-booking-proxy-secret"], bookingSecret);
  assert(isIP(body.headers["x-auth-client-ip"]));
  assert.equal(body.headers["x-auth-client-ip"], body.headers["x-booking-client-ip"]);
  assert.notEqual(body.headers["x-auth-client-ip"], "198.51.100.99");
  assert.equal(body.headers["x-forwarded-for"], body.headers["x-auth-client-ip"]);
  assert.equal(body.headers["x-forwarded-proto"], "http");
  assert.equal(body.headers["x-real-ip"], undefined);
  assert.equal(body.headers.forwarded, undefined);

  const apiResponse = await fetch(`${base}/api/v1/public/booking/${token}/availability`);
  assert.equal(apiResponse.headers.get("cache-control"), "no-store");
  assert.equal(apiResponse.headers.get("referrer-policy"), "no-referrer");
  await apiResponse.arrayBuffer();
  await docker("stop", origin);
  const failureResponse = await fetch(`${base}/book/${token}`);
  assert.equal(failureResponse.status, 502);
  await failureResponse.arrayBuffer();
  const logs = await docker("logs", proxy);
  assert(logs.includes('"status":200') && logs.includes('"status":502'), "Expected success and failure access logs");
  assert(!logs.includes(token), "Caddy log contains a booking token");
  assert(!logs.includes(authSecret) && !logs.includes(bookingSecret), "Caddy log contains a proxy secret");
  assert(!logs.includes("198.51.100.99"), "Caddy log contains a spoofed IP");
  console.log("Caddy proxy passed: preflight, Unix socket, header replacement, booking headers and redacted logs");
} finally {
  await docker("rm", "-f", proxy, origin).catch(() => undefined);
  await docker("volume", "rm", volume).catch(() => undefined);
}
