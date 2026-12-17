import { DeleteObjectCommand, GetObjectCommand, ListObjectsV2Command, NoSuchKey, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import type { Tier } from "./scout.ts";
import type { Conclusion, Decision, Finding, PreExisting } from "./verdict.ts";

/** MAX_LOCAL_PATCH caps raw patch size at 4 MiB before base64 encoding. */
export const MAX_LOCAL_PATCH = 4 << 20;

/**
 * LOCAL_JOB_TTL_MS is how long a local review job stays readable before expiring (3 hours, matching ticket TTL).
 * Objects under <prefix>/local/<id>/ (patch, state.json, claim.json) rely on the bucket's required 1-day S3 lifecycle rule for cleanup when a job is abandoned or deletePatch fails.
 */
export const LOCAL_JOB_TTL_MS = 3 * 60 * 60_000;

/** LOCAL_STUCK_JOB_MS is how long a queued or running job may go without an update before being marked failed (60 minutes, exceeding the 45-minute default runner timeout). */
export const LOCAL_STUCK_JOB_MS = 60 * 60_000;

export interface LocalReviewResult {
  decision: Decision;
  conclusion: Conclusion;
  summary: string;
  findings: Finding[];
  blockers: string[];
  nonBlockers: string[];
  preExisting: PreExisting[];
  durationMs: number;
  cost: number;
  tier: Tier;
  deepCapped: boolean;
}

export interface LocalJob {
  id: string;
  repo: string;
  base: string;
  patchSha256: string;
  tier: Tier;
  deepCapped: boolean;
  requester: string;
  ask?: string;
  status: "queued" | "running" | "completed" | "failed";
  dispatchedRunId?: string;
  claimedRun?: string;
  runUrl?: string;
  result?: LocalReviewResult;
  error?: string;
  createdAt: number;
  updatedAt: number;
}

export interface LocalStore {
  putPatch(id: string, patch: Buffer): Promise<void>;
  getPatch(id: string): Promise<Buffer | undefined>;
  deletePatch(id: string): Promise<void>;
  putJob(job: LocalJob): Promise<void>;
  /** updateJob merges fields onto the latest persisted job without overwriting concurrent status or claim transitions. */
  updateJob(
    id: string,
    patch: Partial<Pick<LocalJob, "dispatchedRunId" | "runUrl" | "claimedRun" | "status" | "result" | "error" | "updatedAt">>,
    onlyIf?: (current: LocalJob) => boolean,
  ): Promise<LocalJob | undefined>;
  getJob(id: string): Promise<LocalJob | undefined>;
  /** claimRun atomically binds id to runId if unclaimed (via conditional write) and returns the winning runId. */
  claimRun(id: string, runId: string): Promise<string>;
  getClaim(id: string): Promise<string | undefined>;
}

const isMissing = (e: unknown): boolean => {
  if (e instanceof NoSuchKey) return true;
  if (typeof e !== "object" || e === null) return false;
  const err = e as { name?: string; $metadata?: { httpStatusCode?: number } };
  return err.name === "NoSuchKey" || err.$metadata?.httpStatusCode === 404;
};

const isPreconditionFailed = (e: unknown): boolean => {
  if (typeof e !== "object" || e === null) return false;
  const err = e as { name?: string; $metadata?: { httpStatusCode?: number } };
  return (
    err.name === "PreconditionFailed" ||
    err.name === "ConditionalRequestConflict" ||
    err.$metadata?.httpStatusCode === 412 ||
    err.$metadata?.httpStatusCode === 409
  );
};

/** s3LocalStore stores local review patches and job state under <prefix>/local/<id>/ in S3. */
export function s3LocalStore(
  bucket: string,
  prefix: string,
  s3: Pick<S3Client, "send"> = new S3Client({ requestHandler: { connectionTimeout: 5_000, requestTimeout: 30_000 } }),
  now: () => number = Date.now,
): LocalStore {
  const base = prefix.replace(/^\/+|\/+$/g, "");
  const key = (id: string, file: string) => (base ? `${base}/local/${id}/${file}` : `local/${id}/${file}`);
  const readWithEtag = async (k: string): Promise<{ body: Buffer; etag?: string } | undefined> => {
    try {
      const res = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: k }));
      if (!res.Body) return undefined;
      return { body: Buffer.from(await res.Body.transformToByteArray()), etag: res.ETag };
    } catch (e) {
      if (isMissing(e)) return undefined;
      if (e instanceof Error && e.name === "AccessDenied") {
        const listed = await s3.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: k, MaxKeys: 1 }));
        if (listed.Contents?.[0]?.Key !== k) return undefined;
      }
      throw e;
    }
  };
  const read = async (k: string): Promise<Buffer | undefined> => (await readWithEtag(k))?.body;
  return {
    async putPatch(id, patch) {
      await s3.send(new PutObjectCommand({ Bucket: bucket, Key: key(id, "patch"), Body: patch, ContentType: "application/octet-stream" }));
    },
    getPatch(id) {
      return read(key(id, "patch"));
    },
    async deletePatch(id) {
      try {
        await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: key(id, "patch") }));
      } catch (e) {
        if (!isMissing(e)) throw e;
      }
    },
    async putJob(job) {
      await s3.send(new PutObjectCommand({ Bucket: bucket, Key: key(job.id, "state.json"), Body: JSON.stringify(job), ContentType: "application/json" }));
    },
    async updateJob(id, patch, onlyIf) {
      const stateKey = key(id, "state.json");
      const maxAttempts = 5;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        const entry = await readWithEtag(stateKey);
        if (!entry) return undefined;
        const current = JSON.parse(entry.body.toString("utf8")) as LocalJob;
        if (now() - current.createdAt > LOCAL_JOB_TTL_MS) return undefined;
        if (onlyIf && !onlyIf(current)) return current;
        const updated: LocalJob = { ...current, ...patch };
        try {
          await s3.send(new PutObjectCommand({
            Bucket: bucket,
            Key: stateKey,
            Body: JSON.stringify(updated),
            ContentType: "application/json",
            ...(entry.etag ? { IfMatch: entry.etag } : {}),
          }));
          return updated;
        } catch (e) {
          if (isPreconditionFailed(e) && attempt < maxAttempts) continue;
          throw e;
        }
      }
      return undefined;
    },
    async getJob(id) {
      const raw = await read(key(id, "state.json"));
      if (!raw) return undefined;
      const job = JSON.parse(raw.toString("utf8")) as LocalJob;
      if (now() - job.createdAt > LOCAL_JOB_TTL_MS) return undefined;
      return job;
    },
    async claimRun(id, runId) {
      const claimKey = key(id, "claim.json");
      try {
        await s3.send(new PutObjectCommand({
          Bucket: bucket,
          Key: claimKey,
          Body: JSON.stringify({ runId }),
          ContentType: "application/json",
          IfNoneMatch: "*",
        }));
        return runId;
      } catch (e) {
        if (!isPreconditionFailed(e)) throw e;
        const existing = await this.getClaim(id);
        if (!existing) throw e;
        return existing;
      }
    },
    async getClaim(id) {
      const raw = await read(key(id, "claim.json"));
      if (!raw) return undefined;
      try {
        const parsed = JSON.parse(raw.toString("utf8")) as { runId?: unknown };
        return typeof parsed.runId === "string" ? parsed.runId : undefined;
      } catch {
        return undefined;
      }
    },
  };
}

/** memoryLocalStore is an in-memory LocalStore for tests. */
export function memoryLocalStore(now: () => number = Date.now): LocalStore {
  const patches = new Map<string, Buffer>();
  const jobs = new Map<string, LocalJob>();
  const claims = new Map<string, string>();
  return {
    async putPatch(id, patch) {
      patches.set(id, Buffer.from(patch));
    },
    async getPatch(id) {
      const p = patches.get(id);
      return p ? Buffer.from(p) : undefined;
    },
    async deletePatch(id) {
      patches.delete(id);
    },
    async putJob(job) {
      jobs.set(job.id, structuredClone(job));
    },
    async updateJob(id, patch, onlyIf) {
      const current = jobs.get(id);
      if (!current || now() - current.createdAt > LOCAL_JOB_TTL_MS) return undefined;
      if (onlyIf && !onlyIf(current)) return structuredClone(current);
      const updated: LocalJob = { ...structuredClone(current), ...patch };
      jobs.set(id, structuredClone(updated));
      return updated;
    },
    async getJob(id) {
      const j = jobs.get(id);
      if (!j || now() - j.createdAt > LOCAL_JOB_TTL_MS) return undefined;
      return structuredClone(j);
    },
    async claimRun(id, runId) {
      const existing = claims.get(id);
      if (existing !== undefined) return existing;
      claims.set(id, runId);
      return runId;
    },
    async getClaim(id) {
      return claims.get(id);
    },
  };
}
