import { createHmac, createPrivateKey, createPublicKey, sign, timingSafeEqual, verify, type KeyObject } from "node:crypto";
import type { Tier } from "./scout.ts";

/** DEFAULT_TICKET_TTL_SECONDS is how long a signed workflow_dispatch trigger ticket stays valid (3h covers queueing plus the 60m job timeout). */
export const DEFAULT_TICKET_TTL_SECONDS = 3 * 3600;

const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SHA = /^[0-9a-f]{40}$/;
const TICKET_TYP = "seidroid-ticket";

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

/** TicketSigner mints and verifies short-lived trigger tickets. */
export interface TicketSigner {
  sign(payload: Omit<TriggerTicket, "iat" | "exp">, opts?: { ttlSeconds?: number; nowSeconds?: number }): string;
  verify(token: string, nowSeconds?: number): TriggerTicket;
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
  if (p.ask !== undefined && (typeof p.ask !== "string" || p.ask.length > 4000)) throw new Error("invalid ticket ask");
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

function splitAndCheckHeader(token: string, expectedAlg: string): { body: string; payload: string; sig: Buffer } {
  const parts = token.split(".");
  if (parts.length !== 3 || parts.some((p) => p.length === 0)) throw new Error("malformed ticket");
  let header: unknown;
  try {
    header = JSON.parse(Buffer.from(parts[0]!, "base64url").toString("utf8"));
  } catch {
    throw new Error("malformed ticket header");
  }
  if (typeof header !== "object" || header === null || (header as Record<string, unknown>).typ !== TICKET_TYP || (header as Record<string, unknown>).alg !== expectedAlg) {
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
      return `${body}.${sig}`;
    },
    verify(token, nowSeconds = Math.floor(Date.now() / 1000)) {
      const { body, payload, sig } = splitAndCheckHeader(token, "RS256");
      if (!verify("RSA-SHA256", Buffer.from(body), pub, sig)) throw new Error("bad ticket signature");
      return parsePayload(payload, nowSeconds);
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
      return `${body}.${sig}`;
    },
    verify(token, nowSeconds = Math.floor(Date.now() / 1000)) {
      const { body, payload, sig } = splitAndCheckHeader(token, "HS256");
      const want = createHmac("sha256", key).update(body).digest();
      if (sig.length !== want.length || !timingSafeEqual(sig, want)) throw new Error("bad ticket signature");
      return parsePayload(payload, nowSeconds);
    },
  };
}
