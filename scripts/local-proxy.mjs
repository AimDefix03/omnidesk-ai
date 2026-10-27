import { randomUUID } from "node:crypto";
import { request as httpRequest, createServer } from "node:http";
import { isIP } from "node:net";

const socketPath = process.env.OMNIDESK_ORIGIN_SOCKET;
const publicOrigin = process.env.BETTER_AUTH_URL;
const authSecret = process.env.AUTH_PROXY_SECRET;
const bookingSecret = process.env.PUBLIC_BOOKING_PROXY_SECRET;
const bookingEnabled = process.env.PUBLIC_BOOKING_ENABLED === "true";
if (!socketPath?.startsWith("/") || !publicOrigin || !authSecret || authSecret.length < 32
  || (bookingEnabled && (!bookingSecret || bookingSecret.length < 32 || bookingSecret === authSecret))) {
  throw new Error("Local proxy socket, public origin and distinct proxy secrets are required");
}
const origin = new URL(publicOrigin);
if (origin.protocol !== "http:" || origin.hostname !== "127.0.0.1" || origin.pathname !== "/") {
  throw new Error("Local proxy requires BETTER_AUTH_URL=http://127.0.0.1:<port>");
}
const port = Number(origin.port);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid local proxy port");

const forbiddenHeaders = [
  "x-auth-client-ip", "x-auth-proxy-secret", "x-booking-client-ip", "x-booking-proxy-secret",
  "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-real-ip", "forwarded",
  "connection", "proxy-connection", "keep-alive", "transfer-encoding", "upgrade",
];

const server = createServer((clientRequest, clientResponse) => {
  const started = Date.now();
  const requestId = randomUUID();
  const clientIp = clientRequest.socket.remoteAddress ?? "";
  if (clientRequest.headers.host !== origin.host || !isIP(clientIp)
    || !clientRequest.url?.startsWith("/") || clientRequest.url.startsWith("//")) {
    clientResponse.writeHead(400, { "cache-control": "no-store" }).end();
    return;
  }
  const headers = { ...clientRequest.headers };
  for (const header of forbiddenHeaders) delete headers[header];
  headers.host = origin.host;
  headers["x-forwarded-host"] = origin.host;
  headers["x-forwarded-proto"] = "http";
  headers["x-auth-client-ip"] = clientIp;
  headers["x-auth-proxy-secret"] = authSecret;
  if (bookingEnabled) {
    headers["x-booking-client-ip"] = clientIp;
    headers["x-booking-proxy-secret"] = bookingSecret;
  }
  const upstream = httpRequest({ socketPath, path: clientRequest.url, method: clientRequest.method, headers }, (response) => {
    const responseHeaders = { ...response.headers };
    if (clientRequest.url?.startsWith("/book/") || clientRequest.url?.startsWith("/api/v1/public/booking/")) {
      responseHeaders["referrer-policy"] = "no-referrer";
      responseHeaders["cache-control"] = "no-store";
    }
    clientResponse.writeHead(response.statusCode ?? 502, responseHeaders);
    response.pipe(clientResponse);
    response.once("end", () => {
      console.log(JSON.stringify({ requestId, method: clientRequest.method, status: response.statusCode, durationMs: Date.now() - started }));
    });
  });
  upstream.once("error", () => {
    if (!clientResponse.headersSent) clientResponse.writeHead(502, { "cache-control": "no-store" });
    clientResponse.end();
    console.log(JSON.stringify({ requestId, method: clientRequest.method, status: 502, durationMs: Date.now() - started }));
  });
  clientRequest.pipe(upstream);
});
server.listen(port, "127.0.0.1", () => console.log("Local proxy listening on loopback"));
process.once("SIGINT", () => server.close(() => process.exit(0)));
process.once("SIGTERM", () => server.close(() => process.exit(0)));
