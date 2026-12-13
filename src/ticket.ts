import { createHmac, createPrivateKey, createPublicKey, sign, timingSafeEqual, verify, type KeyObject } from "node:crypto";
import type { Tier } from "./scout.ts";

/** DEFAULT_TICKET_TTL_SECONDS is how long a signed workflow_dispatch trigger ticket stays valid (3h covers queueing plus the 60m job timeout). */
export const DEFAULT_TICKET_TTL_SECONDS = 3 * 3600;

/** MAX_TICKET_BYTES caps encoded tickets well below Node's 16 KiB HTTP header limit so /session headers never overflow. */
export const MAX_TICKET_BYTES = 8192;

/** MAX_TICKET_ASK_BYTES bounds the UTF-8 byte length of ask carried in a signed ticket. */
export const MAX_TICKET_ASK_BYTES = 4000;

/** TICKET_FORMAT matches the three-part base64url structure of a signed ticket, with no whitespace or control characters. */
export const TICKET_FORMAT = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SHA = /^[0-9a-f]{40}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const TICKET_TYP = "seidroid-ticket";
const LOCAL_TICKET_TYP = "seidroid-local-v1";

/** clipUtf8 truncates text to at most maxBytes UTF-8 bytes without splitting a multi-byte code point. */
export function clipUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let bytes = 0;
  let out = "";
  for (const ch of text) {
    const n = Buffer.byteLength(ch, "utf8");
    if (bytes + n > maxBytes) break;
    out += ch;
    bytes += n;
  }
  return out;
}

/** TriggerTicket is the signed, expiring payload bound to a workflow_dispatch review run. */
export interface TriggerTicket {
  id: string;
  repo: string;
  pr: number;
  head: string;
  tier: Tier;
  deepCapped: boolean;
  requester: string;
  ask?: string;
  iat: number;
  exp: number;
}

/** LocalTicket is the signed, expiring payload bound to a private-runner local review run. */
export interface LocalTicket {
  id: string;
  repo: string;
  base: string;
  patchSha256: string;
  tier: Tier;
  deepCapped: boolean;
  requester: string;
  iat: number;
  exp: number;
}

/** TicketSigner mints and verifies short-lived trigger and local review tickets. */
export interface TicketSigner {
  sign(payload: Omit<TriggerTicket, "iat" | "exp">, opts?: { ttlSeconds?: number; nowSeconds?: number }): string;
  verify(token: string, nowSeconds?: number): TriggerTicket;
  signLocal(payload: Omit<LocalTicket, "iat" | "exp">, opts?: { ttlSeconds?: number; nowSeconds?: number }): string;
  verifyLocal(token: string, nowSeconds?: number): LocalTicket;
}

const enc = (o: object): string => Buffer.from(JSON.stringify(o)).toString("base64url");

function parsePayload(raw: string, nowSeconds: number): TriggerTicket {
  let o: unknown;
  try {
    o = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    throw new Error("malformed ticket payload");
  }
  if (typeof o !== "object" || o === null || Array.isArray(o)) throw new Error("malformed ticket payload");
  const p = o as Record<string, unknown>;
  if (typeof p.id !== "string" || p.id.length === 0 || p.id.length > 128) throw new Error("invalid ticket id");
  if (typeof p.repo !== "string" || !REPO.test(p.repo)) throw new Error("invalid ticket repo");
  if (!Number.isSafeInteger(p.pr) || (p.pr as number) <= 0) throw new Error("invalid ticket pr");
  if (typeof p.head !== "string" || !SHA.test(p.head)) throw new Error("invalid ticket head");
  if (p.tier !== "standard" && p.tier !== "deep") throw new Error("invalid ticket tier");
  if (typeof p.deepCapped !== "boolean") throw new Error("invalid ticket deepCapped");
  if (typeof p.requester !== "string" || p.requester.length === 0 || p.requester.endsWith("[bot]")) throw new Error("invalid ticket requester");
  if (p.ask !== undefined && (typeof p.ask !== "string" || p.ask.length > 4000 || Buffer.byteLength(p.ask, "utf8") > MAX_TICKET_ASK_BYTES)) throw new Error("invalid ticket ask");
  if (typeof p.iat !== "number" || !Number.isFinite(p.iat)) throw new Error("invalid ticket iat");
  if (typeof p.exp !== "number" || !Number.isFinite(p.exp) || p.exp <= p.iat) throw new Error("invalid ticket exp");
  if (p.iat > nowSeconds + 60) throw new Error("ticket not yet valid");
  if (p.exp < nowSeconds) throw new Error("ticket expired");
  return {
    id: p.id,
    repo: p.repo,
    pr: p.pr as number,
    head: p.head,
    tier: p.tier,
    deepCapped: p.deepCapped,
    requester: p.requester,
    ...(p.ask ? { ask: p.ask } : {}),
    iat: p.iat,
    exp: p.exp,
  };
}

function parseLocalPayload(raw: string, nowSeconds: number): LocalTicket {
  let o: unknown;
  try {
    o = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    throw new Error("malformed ticket payload");
  }
  if (typeof o !== "object" || o === null || Array.isArray(o)) throw new Error("malformed ticket payload");
  const p = o as Record<string, unknown>;
  if (typeof p.id !== "string" || p.id.length === 0 || p.id.length > 128) throw new Error("invalid ticket id");
  if (typeof p.repo !== "string" || !REPO.test(p.repo)) throw new Error("invalid ticket repo");
  if (typeof p.base !== "string" || !SHA.test(p.base)) throw new Error("invalid ticket base");
  if (typeof p.patchSha256 !== "string" || !SHA256.test(p.patchSha256)) throw new Error("invalid ticket patch hash");
  if (p.tier !== "standard" && p.tier !== "deep") throw new Error("invalid ticket tier");
  if (typeof p.deepCapped !== "boolean") throw new Error("invalid ticket deepCapped");
  if (typeof p.requester !== "string" || p.requester.length === 0 || p.requester.endsWith("[bot]")) throw new Error("invalid ticket requester");
  if (typeof p.iat !== "number" || !Number.isFinite(p.iat)) throw new Error("invalid ticket iat");
  if (typeof p.exp !== "number" || !Number.isFinite(p.exp) || p.exp <= p.iat) throw new Error("invalid ticket exp");
  if (p.iat > nowSeconds + 60) throw new Error("ticket not yet valid");
  if (p.exp < nowSeconds) throw new Error("ticket expired");
  return {
    id: p.id,
    repo: p.repo,
    base: p.base,
    patchSha256: p.patchSha256,
    tier: p.tier,
    deepCapped: p.deepCapped,
    requester: p.requester,
    iat: p.iat,
    exp: p.exp,
  };
}

function splitAndCheckHeader(token: string, expectedAlg: string, expectedTyp = TICKET_TYP): { body: string; payload: string; sig: Buffer } {
  if (token.length > MAX_TICKET_BYTES) throw new Error("ticket exceeds maximum size");
  if (!TICKET_FORMAT.test(token)) throw new Error("malformed ticket");
  const parts = token.split(".");
  if (parts.length !== 3 || parts.some((p) => p.length === 0)) throw new Error("malformed ticket");
  let header: unknown;
  try {
    header = JSON.parse(Buffer.from(parts[0]!, "base64url").toString("utf8"));
  } catch {
    throw new Error("malformed ticket header");
  }
  if (typeof header !== "object" || header === null || (header as Record<string, unknown>).typ !== expectedTyp || (header as Record<string, unknown>).alg !== expectedAlg) {
    throw new Error("unexpected ticket header");
  }
  return { body: `${parts[0]}.${parts[1]}`, payload: parts[1]!, sig: Buffer.from(parts[2]!, "base64url") };
}

/** rsaTicketSigner signs and verifies trigger tickets with an RSA private key (e.g. the GitHub App key). */
export function rsaTicketSigner(privateKey: KeyObject | string): TicketSigner {
  const priv = typeof privateKey === "string" ? createPrivateKey(privateKey) : privateKey;
  const pub = createPublicKey(priv);
  return {
    sign(payload, opts) {
      const iat = opts?.nowSeconds ?? Math.floor(Date.now() / 1000);
      const ttl = opts?.ttlSeconds ?? DEFAULT_TICKET_TTL_SECONDS;
      const body = `${enc({ alg: "RS256", typ: TICKET_TYP })}.${enc({ ...payload, iat, exp: iat + ttl })}`;
      const sig = sign("RSA-SHA256", Buffer.from(body), priv).toString("base64url");
      const token = `${body}.${sig}`;
      if (token.length > MAX_TICKET_BYTES) throw new Error("signed ticket exceeds maximum size");
      return token;
    },
    verify(token, nowSeconds = Math.floor(Date.now() / 1000)) {
      const { body, payload, sig } = splitAndCheckHeader(token, "RS256", TICKET_TYP);
      if (!verify("RSA-SHA256", Buffer.from(body), pub, sig)) throw new Error("bad ticket signature");
      return parsePayload(payload, nowSeconds);
    },
    signLocal(payload, opts) {
      const iat = opts?.nowSeconds ?? Math.floor(Date.now() / 1000);
      const ttl = opts?.ttlSeconds ?? DEFAULT_TICKET_TTL_SECONDS;
      const body = `${enc({ alg: "RS256", typ: LOCAL_TICKET_TYP })}.${enc({ ...payload, iat, exp: iat + ttl })}`;
      const sig = sign("RSA-SHA256", Buffer.from(body), priv).toString("base64url");
      return `${body}.${sig}`;
    },
    verifyLocal(token, nowSeconds = Math.floor(Date.now() / 1000)) {
      const { body, payload, sig } = splitAndCheckHeader(token, "RS256", LOCAL_TICKET_TYP);
      if (!verify("RSA-SHA256", Buffer.from(body), pub, sig)) throw new Error("bad ticket signature");
      return parseLocalPayload(payload, nowSeconds);
    },
  };
}

/** hmacTicketSigner signs and verifies trigger tickets with a shared HMAC-SHA256 secret. */
export function hmacTicketSigner(secret: Buffer | string): TicketSigner {
  const key = typeof secret === "string" ? Buffer.from(secret, "utf8") : secret;
  if (key.length < 32) throw new Error("ticket signing secret must be at least 32 bytes");
  return {
    sign(payload, opts) {
      const iat = opts?.nowSeconds ?? Math.floor(Date.now() / 1000);
      const ttl = opts?.ttlSeconds ?? DEFAULT_TICKET_TTL_SECONDS;
      const body = `${enc({ alg: "HS256", typ: TICKET_TYP })}.${enc({ ...payload, iat, exp: iat + ttl })}`;
      const sig = createHmac("sha256", key).update(body).digest().toString("base64url");
      const token = `${body}.${sig}`;
      if (token.length > MAX_TICKET_BYTES) throw new Error("signed ticket exceeds maximum size");
      return token;
    },
    verify(token, nowSeconds = Math.floor(Date.now() / 1000)) {
      const { body, payload, sig } = splitAndCheckHeader(token, "HS256", TICKET_TYP);
      const want = createHmac("sha256", key).update(body).digest();
      if (sig.length !== want.length || !timingSafeEqual(sig, want)) throw new Error("bad ticket signature");
      return parsePayload(payload, nowSeconds);
    },
    signLocal(payload, opts) {
      const iat = opts?.nowSeconds ?? Math.floor(Date.now() / 1000);
      const ttl = opts?.ttlSeconds ?? DEFAULT_TICKET_TTL_SECONDS;
      const body = `${enc({ alg: "HS256", typ: LOCAL_TICKET_TYP })}.${enc({ ...payload, iat, exp: iat + ttl })}`;
      const sig = createHmac("sha256", key).update(body).digest().toString("base64url");
      return `${body}.${sig}`;
    },
    verifyLocal(token, nowSeconds = Math.floor(Date.now() / 1000)) {
      const { body, payload, sig } = splitAndCheckHeader(token, "HS256", LOCAL_TICKET_TYP);
      const want = createHmac("sha256", key).update(body).digest();
      if (sig.length !== want.length || !timingSafeEqual(sig, want)) throw new Error("bad ticket signature");
      return parseLocalPayload(payload, nowSeconds);
    },
  };
}
