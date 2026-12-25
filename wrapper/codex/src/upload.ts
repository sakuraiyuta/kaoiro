// Codex local-image upload assembly. The wire stays memory-only until an
// instruction is accepted; the short-lived file is the ADR-0025 F3 exception
// required because Codex SDK 0.144.1 accepts image paths, not image bytes.

import { createHash } from "node:crypto";
import { chmod, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, extname, join } from "node:path";
import {
  assembleBytes,
  validateOpen as validateSharedOpen,
  type PendingUpload,
  type UploadMeta,
  type ValidationResult,
} from "@kaoiro/agent-common/dist/upload.js";

export {
  assembleBytes,
  MAX_ATTACHMENTS_PER_INSTRUCTION,
  MAX_INFLIGHT_UPLOADS,
  parseChunkPayload,
  PENDING_UPLOAD_GC_INTERVAL_MS,
  PENDING_UPLOAD_TTL_MS,
  PROTOCOL_FILE_SIZE_LIMIT_BYTES,
  validateClose,
  type ChunkPayload,
  type PendingUpload,
  type UploadMeta,
  type ValidationResult,
} from "@kaoiro/agent-common/dist/upload.js";

/** Hooks bind an in-flight materialization to the host lifecycle before the
 * first await after mkdtemp. This prevents interrupt/close/sweep races. */
export interface MaterializeLifecycle {
  cancelled: () => boolean;
  onDirectoryCreated: (dir: string) => void;
  onDirectoryDisposed: (dir: string) => void;
  /** Runs before the disposal, which takes time. */
  onFailed?: () => void;
}

/** Codex supports the protocol's image capability only. Format validation is
 * deliberately delegated to the SDK: it owns the concrete local_image set. */
export function validateOpen(meta: UploadMeta): ValidationResult {
  return validateSharedOpen(meta, (mime) => mime.startsWith("image/"));
}

const TEMP_PREFIX = "kaoiro-codex-local-image-";

export function tempDirPrefix(agentId: string): string {
  // Full-ID SHA-256 namespace: no sanitized-prefix or truncation collision
  // can make one agent sweep another agent's active temp directory.
  const namespace = createHash("sha256").update(agentId).digest("hex");
  return `${TEMP_PREFIX}${namespace}-`;
}

function safeExtension(filename: string): string {
  const extension = extname(basename(filename)).toLowerCase();
  return /^\.[a-z0-9]{1,10}$/.test(extension) ? extension : ".img";
}

export async function materializeLocalImages(
  agentId: string,
  uploads: PendingUpload[],
  lifecycle?: MaterializeLifecycle,
): Promise<{ dir: string; paths: string[] }> {
  const dir = await mkdtemp(join(tmpdir(), tempDirPrefix(agentId)));
  lifecycle?.onDirectoryCreated(dir);
  const dispose = async (): Promise<void> => {
    await cleanupLocalImages(dir, () => {});
    lifecycle?.onDirectoryDisposed(dir);
  };
  try {
    if (lifecycle?.cancelled()) throw new Error("local_image materialization cancelled");
    await chmod(dir, 0o700);
    const paths: string[] = [];
    for (const [index, upload] of uploads.entries()) {
      if (lifecycle?.cancelled()) throw new Error("local_image materialization cancelled");
      const path = join(dir, `${index}-${crypto.randomUUID()}${safeExtension(upload.meta.filename)}`);
      await writeFile(path, assembleBytes(upload), { mode: 0o600 });
      await chmod(path, 0o600);
      paths.push(path);
    }
    if (lifecycle?.cancelled()) throw new Error("local_image materialization cancelled");
    return { dir, paths };
  } catch (error) {
    lifecycle?.onFailed?.();
    await dispose();
    throw error;
  }
}

export async function cleanupLocalImages(
  dir: string,
  warn: (message: string) => void,
): Promise<void> {
  try {
    await rm(dir, { recursive: true, force: true });
  } catch (error) {
    warn(`codex local_image cleanup failed for ${dir}: ${String(error)}`);
  }
}

/** Startup best-effort sweep, deliberately scoped to this agent's prefix. */
export async function sweepOrphanLocalImages(
  agentId: string,
  warn: (message: string) => void,
  preserve: () => ReadonlySet<string> = () => new Set(),
): Promise<void> {
  const prefix = tempDirPrefix(agentId);
  try {
    const names = await readdir(tmpdir());
    await Promise.all(
      names.filter((name) => name.startsWith(prefix)).map(async (name) => {
        const dir = join(tmpdir(), name);
        if (preserve().has(dir)) return;
        await cleanupLocalImages(dir, warn);
      }),
    );
  } catch (error) {
    warn(`codex local_image orphan sweep failed: ${String(error)}`);
  }
}
