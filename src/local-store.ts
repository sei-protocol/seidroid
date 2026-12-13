import { DeleteObjectCommand, GetObjectCommand, ListObjectsV2Command, NoSuchKey, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import type { Tier } from "./scout.ts";
import type { Conclusion, Decision, Finding, PreExisting } from "./verdict.ts";

/** MAX_LOCAL_PATCH caps raw patch size at 4 MiB before base64 encoding. */
export const MAX_LOCAL_PATCH = 4 << 20;

/** LOCAL_JOB_TTL_MS is how long a local review job stays readable before expiring (3 hours, matching ticket TTL). */
export const LOCAL_JOB_TTL_MS = 3 * 60 * 60_000;

export interface LocalReviewResult {
  decision: Decision;
  conclusion: Conclusion;
  summary: string;
  findings: Finding[];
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
  getJob(id: string): Promise<LocalJob | undefined>;
}

const isMissing = (e: unknown): boolean => {
  if (e instanceof NoSuchKey) return true;
  if (typeof e !== "object" || e === null) return false;
  const err = e as { name?: string; $metadata?: { httpStatusCode?: number } };
  return err.name === "NoSuchKey" || err.$metadata?.httpStatusCode === 404;
};

/** s3LocalStore stores local review patches and job state under <prefix>/local/<id>/ in S3. */
export function s3LocalStore(
  bucket: string,
  prefix: string,
  s3: Pick<S3Client, "send"> = new S3Client({ requestHandler: { connectionTimeout: 5_000, requestTimeout: 30_000 } }),
): LocalStore {
  const base = prefix.replace(/^\/+|\/+$/g, "");
  const key = (id: string, file: string) => (base ? `${base}/local/${id}/${file}` : `local/${id}/${file}`);
  const read = async (k: string): Promise<Buffer | undefined> => {
    try {
      const res = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: k }));
      if (!res.Body) return undefined;
      return Buffer.from(await res.Body.transformToByteArray());
    } catch (e) {
      if (isMissing(e)) return undefined;
      if (e instanceof Error && e.name === "AccessDenied") {
        const listed = await s3.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: k, MaxKeys: 1 }));
        if (listed.Contents?.[0]?.Key !== k) return undefined;
      }
      throw e;
    }
  };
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
    async getJob(id) {
      const raw = await read(key(id, "state.json"));
      if (!raw) return undefined;
      const job = JSON.parse(raw.toString("utf8")) as LocalJob;
      if (Date.now() - job.createdAt > LOCAL_JOB_TTL_MS) return undefined;
      return job;
    },
  };
}

/** memoryLocalStore is an in-memory LocalStore for tests. */
export function memoryLocalStore(): LocalStore {
  const patches = new Map<string, Buffer>();
  const jobs = new Map<string, LocalJob>();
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
    async getJob(id) {
      const j = jobs.get(id);
      if (!j || Date.now() - j.createdAt > LOCAL_JOB_TTL_MS) return undefined;
      return structuredClone(j);
    },
  };
}
