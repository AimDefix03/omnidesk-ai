import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { promisify } from "node:util";

const exec = promisify(execFile);
const name = `omnidesk-caddy-tls-${randomBytes(5).toString("hex")}`;
const volume = `${name}-socket`;
const origin = `${name}-origin`;
const proxy = `${name}-proxy`;
const loopbackProxy = `${name}-loopback`;
const authSecret = randomBytes(32).toString("hex");
const bookingSecret = randomBytes(32).toString("hex");
const token = randomBytes(24).toString("hex");
const caddyfile = new URL("../ops/Caddyfile.example", import.meta.url).pathname;
const startScript = new URL("../ops/start-caddy.sh", import.meta.url).pathname;
let port;
let redirectPort;

async function docker(...args) {
  const { stdout, stderr } = await exec("docker", args, { timeout: 60_000 });
  return (args[0] === "logs" ? `${stdout}${stderr}` : stdout).trim();
}
async function waitFor(check, label) {
  let lastError;
  for (let attempt = 0; attempt < 80; attempt += 1) {
    try {
      const result = await check();
      if (result) return result;
    } catch (error) { lastError = error; }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`Timed out waiting for ${label}: ${lastError?.message ?? "not ready"}`);
}
function request(path, ca, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = httpsRequest({ hostname: "127.0.0.1", port, servername: "localhost", path,
      ca, rejectUnauthorized: true, headers: { host: "localhost:8080", ...headers },
      timeout: 5000 }, (response) => {
      const tlsSocket = response.socket;
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => resolve({ status: response.statusCode, headers: response.headers,
        body: Buffer.concat(chunks).toString(), authorized: tlsSocket.authorized,
        protocol: tlsSocket.getProtocol() }));
    });
    req.on("error", reject);
    req.on("timeout", () => req.destroy(new Error("HTTPS request timed out")));
    req.end();
  });
}
function httpRedirect(path) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ hostname: "127.0.0.1", port: redirectPort, path,
      headers: { host: "localhost:8080" }, timeout: 5000 }, (response) => {
      response.resume();
      response.on("end", () => resolve({ status: response.statusCode, location: response.headers.location }));
    });
    req.on("error", reject);
    req.on("timeout", () => req.destroy(new Error("HTTP redirect request timed out")));
    req.end();
  });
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

const loopbackClientCode = `
const https = require('node:https');
const request = https.get({
  hostname: '127.0.0.1', port: 8443, servername: 'localhost',
  path: '/health', headers: { host: 'localhost:8443' },
  ca: process.argv[1], rejectUnauthorized: true, timeout: 3000,
}, (response) => {
  if (response.statusCode !== 200 || !response.socket.authorized || response.headers['alt-svc']?.includes('h3=')) {
    process.exitCode = 1;
  }
  response.resume();
});
request.on('timeout', () => request.destroy(new Error('Loopback HTTPS request timed out')));
request.on('error', (error) => { console.error(error.message); process.exitCode = 1; });
`;

const expectClosedPortCode = `
const net = require('node:net');
const socket = net.connect({ host: process.argv[1], port: Number(process.argv[2]), timeout: 3000 });
socket.on('connect', () => { socket.destroy(new Error('Unexpected open TCP listener')); });
socket.on('timeout', () => socket.destroy(new Error('Expected a refused TCP connection')));
socket.on('error', (error) => {
  if (error.code !== 'ECONNREFUSED') { console.error(error.message); process.exitCode = 1; }
});
`;

async function verifyLoopbackIngress(ca, bridgeIp) {
  await docker("run", "--rm", "--network", `container:${loopbackProxy}`, "node:24-alpine", "node", "-e",
    loopbackClientCode, "--", ca);
  await docker("run", "--rm", "--network", `container:${loopbackProxy}`, "node:24-alpine", "node", "-e",
    expectClosedPortCode, "127.0.0.1", "80");
  await docker("run", "--rm", "node:24-alpine", "node", "-e", expectClosedPortCode, bridgeIp, "8443");
  await docker("run", "--rm", "node:24-alpine", "node", "-e", expectClosedPortCode, bridgeIp, "80");
}

try {
  await docker("volume", "create", volume);
  await docker("run", "-d", "--name", origin, "-v", `${volume}:/run/omnidesk`,
    "node:24-alpine", "node", "-e", originCode);
  await waitFor(async () => (await docker("exec", origin, "node", "-e",
    "process.exit(require('node:fs').existsSync('/run/omnidesk/origin.sock') ? 0 : 1)")) === "", "origin socket");

  await docker("run", "-d", "--name", proxy, "--user", "0:0",
    "-p", "127.0.0.1::8080", "-p", "127.0.0.1::80", "-v", `${volume}:/run/omnidesk`,
    "-v", `${caddyfile}:/etc/caddy/Caddyfile:ro`,
    "-v", `${startScript}:/etc/caddy/start-caddy.sh:ro`,
    "-e", "OMNIDESK_SITE_ADDRESS=localhost:8080", "-e", `AUTH_PROXY_SECRET=${authSecret}`,
    "-e", `PUBLIC_BOOKING_PROXY_SECRET=${bookingSecret}`,
    "caddy:2.10.2-alpine", "/etc/caddy/start-caddy.sh");
  const mappedPort = await docker("port", proxy, "8080/tcp");
  port = Number(mappedPort.match(/:(\d+)$/)?.[1]);
  assert(Number.isInteger(port) && port > 0, `Invalid mapped port: ${mappedPort}`);
  const mappedRedirectPort = await docker("port", proxy, "80/tcp");
  redirectPort = Number(mappedRedirectPort.match(/:(\d+)$/)?.[1]);
  assert(Number.isInteger(redirectPort) && redirectPort > 0, `Invalid HTTP port: ${mappedRedirectPort}`);

  const ca = await waitFor(async () => {
    const pem = await docker("exec", proxy, "cat", "/data/caddy/pki/authorities/local/root.crt");
    return pem.includes("BEGIN CERTIFICATE") ? pem : undefined;
  }, "Caddy local CA");
  const healthy = await waitFor(async () => (await request("/health", ca)).status === 200, "HTTPS Caddy proxy");
  assert(healthy);
  const redirect = await httpRedirect("/health");
  assert([301, 308].includes(redirect.status), `Expected HTTP to HTTPS redirect, got ${redirect.status}`);
  assert.equal(redirect.location, "https://localhost:8080/health");
  await assert.rejects(request("/health"), /certificate|self.signed|unable.to.verify/i,
    "A client without the local CA unexpectedly trusted the certificate");

  const response = await request(`/book/${token}?secret=${token}`, ca, {
    "x-auth-client-ip": "198.51.100.99", "x-auth-proxy-secret": "spoofed",
    "x-booking-client-ip": "198.51.100.99", "x-booking-proxy-secret": "spoofed",
    "x-forwarded-for": "198.51.100.99",
  });
  assert.equal(response.status, 200);
  assert.equal(response.authorized, true, "TLS peer was not authorized by the test CA");
  assert(["TLSv1.2", "TLSv1.3"].includes(response.protocol), `Unexpected TLS protocol: ${response.protocol}`);
  assert.equal(response.headers["cache-control"], "no-store");
  assert.equal(response.headers["referrer-policy"], "no-referrer");
  const body = JSON.parse(response.body);
  assert.equal(body.headers["x-forwarded-proto"], "https");
  assert.equal(body.headers["x-auth-proxy-secret"], authSecret);
  assert.equal(body.headers["x-booking-proxy-secret"], bookingSecret);
  assert.notEqual(body.headers["x-auth-client-ip"], "198.51.100.99");
  assert.equal(body.headers["x-auth-client-ip"], body.headers["x-booking-client-ip"]);
  const logs = await docker("logs", proxy);
  assert(!logs.includes(token) && !logs.includes(authSecret) && !logs.includes(bookingSecret),
    "HTTPS Caddy logs exposed a booking token or secret");

  await docker("run", "-d", "--name", loopbackProxy, "--user", "0:0", "-v", `${volume}:/run/omnidesk`,
    "-v", `${caddyfile}:/etc/caddy/Caddyfile:ro`,
    "-v", `${startScript}:/etc/caddy/start-caddy.sh:ro`,
    "-e", "OMNIDESK_SITE_ADDRESS=localhost:8443", "-e", "OMNIDESK_CADDY_INGRESS=loopback",
    "-e", `AUTH_PROXY_SECRET=${authSecret}`, "-e", `PUBLIC_BOOKING_PROXY_SECRET=${bookingSecret}`,
    "caddy:2.10.2-alpine", "/etc/caddy/start-caddy.sh");
  assert.equal(await docker("port", loopbackProxy), "", "Loopback proxy exposed a host port");
  const privateCa = await waitFor(async () => {
    const pem = await docker("exec", loopbackProxy, "cat", "/data/caddy/pki/authorities/local/root.crt");
    return pem.includes("BEGIN CERTIFICATE") ? pem : undefined;
  }, "loopback proxy CA");
  await waitFor(async () => {
    await docker("run", "--rm", "--network", `container:${loopbackProxy}`, "node:24-alpine", "node", "-e",
      loopbackClientCode, "--", privateCa);
    return true;
  }, "Caddy HTTPS on loopback");
  const bridgeIp = await docker("inspect", "--format", "{{.NetworkSettings.Networks.bridge.IPAddress}}", loopbackProxy);
  assert(isIP(bridgeIp), "Loopback proxy has no bridge address to verify");
  await verifyLoopbackIngress(privateCa, bridgeIp);
  await assert.rejects(docker("exec", "-e", "OMNIDESK_CADDY_INGRESS=invalid", loopbackProxy,
    "/etc/caddy/start-caddy.sh", "--reload"), { code: 78 });
  await docker("exec", loopbackProxy, "/etc/caddy/start-caddy.sh", "--reload");
  await verifyLoopbackIngress(privateCa, bridgeIp);
  console.log("Caddy HTTPS passed: verified certificates, default redirect, trusted headers, redacted logs and private loopback before and after reload");
} finally {
  await docker("rm", "-f", proxy, loopbackProxy, origin).catch(() => undefined);
  await docker("volume", "rm", volume).catch(() => undefined);
}
