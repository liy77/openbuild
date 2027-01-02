/**
 * The phone page of the local API: static files, one-time pairing and, only when asked for,
 * a forwarder on one private address. Device tokens live in memory: a restart unpairs everyone.
 */
import { createHash, randomBytes, randomInt } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, request, type IncomingMessage, type ServerResponse } from "node:http";
import { isIPv4 } from "node:net";

const FILES: Record<string, [string, string]> = {
  "/": ["index.html", "text/html"],
  "/app.js": ["app.js", "text/javascript"],
  "/style.css": ["style.css", "text/css"],
};
const HEADERS = {
  "cache-control": "no-store",
  "content-security-policy": "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
};

/** No 0/O, 1/I/L: the code is sometimes typed by hand. */
const ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
const CODE_LENGTH = 8;
const CODE_MINUTES = 10;
const TRIES = 5;
const DEVICES = 8;

const hash = (s: string) => createHash("sha256").update(s).digest("hex");

export function pairing() {
  let code = "";
  let expires = 0;
  let tries = 0;
  const devices = new Set<string>();

  /** A new code; the one before stops working. */
  const issue = () => {
    code = Array.from({ length: CODE_LENGTH }, () => ALPHABET[randomInt(ALPHABET.length)]).join("");
    expires = Date.now() + CODE_MINUTES * 60000;
    tries = 0;
    return code;
  };

  /** The device token for the right code, once; "" otherwise. */
  const claim = (given: string) => {
    if (!code || Date.now() > expires) return "";
    if (given.toUpperCase().replace(/[^0-9A-Z]/g, "") !== code) {
      if (++tries >= TRIES) code = "";
      return "";
    }
    code = "";
    const token = randomBytes(32).toString("hex");
    devices.add(hash(token));
    if (devices.size > DEVICES) devices.delete(devices.values().next().value!);
    return token;
  };

  const auth = (token: string) => devices.has(hash(token));

  const answer = (res: ServerResponse, status: number, value: unknown) =>
    res.writeHead(status, { ...HEADERS, "content-type": "application/json" }).end(JSON.stringify(value));

  function route(req: IncomingMessage, res: ServerResponse, url: URL) {
    if (req.method === "GET" && Object.hasOwn(FILES, url.pathname)) {
      const [name, type] = FILES[url.pathname];
      res.writeHead(200, { ...HEADERS, "content-type": `${type}; charset=utf-8` }).end(readFileSync(new URL(`../web/${name}`, import.meta.url)));
      return true;
    }
    if (req.method !== "POST" || url.pathname !== "/pair") return false;
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (c: string) => {
      body += c;
      if (body.length > 1000) req.destroy();
    });
    req.on("end", () => {
      let given = "";
      try { given = String(JSON.parse(body).code ?? ""); } catch { /* not a code */ }
      const token = claim(given);
      if (token) answer(res, 200, { token });
      else answer(res, 403, { error: "invalid or expired code" });
    });
    return true;
  }

  return { issue, claim, auth, route };
}

/** Private network and Tailscale (100.64/10) addresses; never 0.0.0.0 or a public one. */
export function privateAddress(ip: string) {
  if (!isIPv4(ip)) return false;
  const [a, b] = ip.split(".").map(Number);
  return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}

/** Passes requests from one private address to the API on 127.0.0.1, headers untouched. */
export async function expose(ip: string, port: number) {
  if (!privateAddress(ip) || ip === "127.0.0.1") throw new Error(`--lan takes a private or Tailscale IPv4 address of this machine, not ${ip}`);
  const server = createServer((req, res) => {
    const up = request({ host: "127.0.0.1", port, method: req.method, path: req.url, headers: req.headers }, (answer) => {
      res.writeHead(answer.statusCode ?? 502, answer.headers);
      res.flushHeaders();
      answer.pipe(res);
    });
    up.on("error", () => (res.headersSent ? res.destroy() : res.writeHead(502).end()));
    res.on("close", () => up.destroy());
    req.pipe(up);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, ip, resolve);
  });
  return () => {
    server.close();
    server.closeAllConnections();
  };
}
