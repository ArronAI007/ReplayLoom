import fs from "node:fs";
import path from "node:path";
import { getArtifactsDir, sha256Hex } from "@replayloom/core";

export interface StoredBlob {
  sha256: string;
  size: number;
  storagePath: string;
  deduped: boolean;
}

/**
 * Content-addressed artifact store. Every artifact is addressed by sha256 and
 * stored once; runs reference hashes so evidence is immutable and versioned.
 */
export class ArtifactStore {
  readonly root: string;

  constructor(root = getArtifactsDir()) {
    this.root = path.resolve(root);
  }

  blobPath(sha256: string): string {
    return path.join(this.root, "sha256", sha256.slice(0, 2), sha256);
  }

  put(data: Buffer | string): StoredBlob {
    const buffer = typeof data === "string" ? Buffer.from(data, "utf8") : data;
    const sha256 = sha256Hex(buffer);
    const target = this.blobPath(sha256);
    let deduped = fs.existsSync(target);
    if (!deduped) {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmp, buffer);
      fs.renameSync(tmp, target);
    } else {
      deduped = true;
    }
    return { sha256, size: buffer.length, storagePath: target, deduped };
  }

  has(sha256: string): boolean {
    return fs.existsSync(this.blobPath(sha256));
  }

  get(sha256: string): Buffer {
    if (!/^[a-f0-9]{64}$/.test(sha256)) throw new Error("invalid artifact hash");
    return fs.readFileSync(this.blobPath(sha256));
  }

  getText(sha256: string): string {
    return this.get(sha256).toString("utf8");
  }

  readStreamPath(sha256: string): string {
    const p = this.blobPath(sha256);
    if (!fs.existsSync(p)) throw new Error(`artifact not found: ${sha256}`);
    return p;
  }
}
