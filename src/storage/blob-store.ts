import { createHash } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { openScratchDb, type LegacyImport, type OutpostDb } from '../db/store.js';

const DEFAULT_MAX_BYTES = 256 * 1024;
const DIGEST = /^[0-9a-f]{64}$/;

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

// Content-addressed text for replay snapshots; a run row is the wrong home for a 200KB response.
export class BlobStore {
  constructor(private readonly db: OutpostDb = openScratchDb(), private readonly maxBytes = DEFAULT_MAX_BYTES) {}

  put(text: string): string | undefined {
    if (Buffer.byteLength(text, 'utf8') > this.maxBytes) return undefined;
    const ref = sha256(text);
    // A repeat put skips the commit and its fsync.
    if (!this.db.get('SELECT 1 FROM blobs WHERE digest = ?', [ref])) {
      this.db.write((tx) => tx.run('INSERT OR IGNORE INTO blobs (digest, text) VALUES (?, ?)', [ref, text]));
    }
    return ref;
  }

  get(ref: string): string | undefined {
    if (!DIGEST.test(ref)) return undefined;
    return this.db.get<{ text: string }>('SELECT text FROM blobs WHERE digest = ?', [ref])?.text;
  }

  prune(keep: ReadonlySet<string>): number {
    const stale = this.db.all<{ digest: string }>('SELECT digest FROM blobs').map((r) => r.digest).filter((d) => !keep.has(d));
    if (stale.length) this.db.write((tx) => { for (const d of stale) tx.run('DELETE FROM blobs WHERE digest = ?', [d]); });
    return stale.length;
  }
}

export function runBlobsImport(runtimeDir: string): LegacyImport<Array<[string, string]>> {
  const dir = join(runtimeDir, 'run-snapshots', 'blobs');
  let files: string[] = [];
  let listed = true;
  try {
    files = readdirSync(dir).filter((n) => !n.startsWith('.')).map((n) => join(dir, n));
  } catch (e) {
    // Listing the dir itself makes readPresent throw, so the import retries next boot instead of recording nothing.
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') { files = [dir]; listed = false; }
  }
  return {
    store: 'run-blobs',
    files,
    skipUnreadable: listed,
    parse: (raw) => [...raw].flatMap(([path, text]) => {
      const ref = basename(path);
      return DIGEST.test(ref) && sha256(text) === ref ? [[ref, text] as [string, string]] : [];
    }),
    insert: (tx, blobs) => {
      for (const [ref, text] of blobs) tx.run('INSERT OR IGNORE INTO blobs (digest, text) VALUES (?, ?)', [ref, text]);
    },
  };
}
