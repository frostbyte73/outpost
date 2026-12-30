import { createECDH } from 'node:crypto';
import { readFileSync } from 'node:fs';
import webpush from 'web-push';
import type { LegacyImport, OutpostDb } from './db/store.js';

export interface VapidKeys {
  publicKey: string;
  privateKey: string;
  subject: string;
}

// VAPID requires a subject (mailto: or https:); we don't expose a real inbox.
// No rotation: rotating invalidates every subscribed device, and so does setting, changing or
// removing the env pair.
const DEFAULT_SUBJECT = 'mailto:outpost@localhost';

interface LegacyVapid { publicKey: string; privateKey: string; subject: string | null }
interface VapidRow { public_key: string; private_key: string; subject: string | null; origin: 'imported' | 'generated' }

const UPSERT_KEYS = `INSERT INTO vapid_keys (id, public_key, private_key, subject, origin) VALUES (1, ?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET public_key = excluded.public_key, private_key = excluded.private_key,
    subject = excluded.subject, origin = excluded.origin`;

// A generated key yields to a legacy file that turns up later: boot generates one in the same
// run as an import that found no file, and the file restored afterwards holds the key every
// existing device subscribed with. An imported key is never replaced.
// A valid env pair wins and is never stored, so removing it falls back to the daemon's own key.
export function loadOrCreateVapid(db: OutpostDb, legacyPath: string, env: NodeJS.ProcessEnv = process.env): VapidKeys {
  const row = db.get<VapidRow>('SELECT public_key, private_key, subject, origin FROM vapid_keys WHERE id = 1');
  const fromEnv = envKeys(env);
  if (fromEnv) return { ...fromEnv, subject: row?.subject ?? DEFAULT_SUBJECT };
  if (row?.origin === 'imported') return toKeys(row);
  const legacy = readLegacy(legacyPath);
  if (legacy && (legacy.publicKey !== row?.public_key || legacy.privateKey !== row?.private_key)) {
    db.write((tx) => tx.run(UPSERT_KEYS, [legacy.publicKey, legacy.privateKey, legacy.subject, 'imported']));
    return { ...legacy, subject: legacy.subject ?? DEFAULT_SUBJECT };
  }
  if (row) return toKeys(row);
  const { publicKey, privateKey } = webpush.generateVAPIDKeys();
  db.write((tx) => tx.run(UPSERT_KEYS, [publicKey, privateKey, DEFAULT_SUBJECT, 'generated']));
  return { publicKey, privateKey, subject: DEFAULT_SUBJECT };
}

const toKeys = (row: VapidRow): VapidKeys =>
  ({ publicKey: row.public_key, privateKey: row.private_key, subject: row.subject ?? DEFAULT_SUBJECT });

function envKeys(env: NodeJS.ProcessEnv): { publicKey: string; privateKey: string } | undefined {
  const publicKey = env.OUTPOST_VAPID_PUBLIC_KEY?.trim();
  const privateKey = env.OUTPOST_VAPID_PRIVATE_KEY?.trim();
  if (!publicKey && !privateKey) return undefined;
  const problem = !publicKey || !privateKey
    ? 'both OUTPOST_VAPID_PUBLIC_KEY and OUTPOST_VAPID_PRIVATE_KEY must be set'
    : pairProblem(publicKey, privateKey);
  if (problem) {
    console.warn(`[push] ignoring env VAPID key: ${problem}; using the stored key`);
    return undefined;
  }
  console.log('[push] using VAPID key from env');
  return { publicKey: publicKey!, privateKey: privateKey! };
}

function pairProblem(publicKey: string, privateKey: string): string | undefined {
  const pub = decodeBase64Url(publicKey);
  const priv = decodeBase64Url(privateKey);
  if (!pub || !priv) return 'not base64url';
  if (pub.length !== 65 || pub[0] !== 0x04) return 'public key is not an uncompressed P-256 point';
  if (priv.length !== 32) return 'private key is not 32 bytes';
  const ecdh = createECDH('prime256v1');
  try {
    ecdh.setPrivateKey(priv);
  } catch {
    return 'private key is invalid';
  }
  return ecdh.getPublicKey().equals(pub) ? undefined : 'keys are not a pair';
}

// Buffer.from skips characters outside the alphabet and accepts '=' padding, which web-push rejects.
function decodeBase64Url(s: string): Buffer | undefined {
  const buf = Buffer.from(s, 'base64url');
  return buf.toString('base64url') === s ? buf : undefined;
}

function readLegacy(path: string): LegacyVapid | undefined {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
  return parseLegacy(text, path);
}

function parseLegacy(text: string, path: string): LegacyVapid {
  const parsed = JSON.parse(text) as Partial<Record<keyof LegacyVapid, unknown>> | null;
  if (typeof parsed?.publicKey !== 'string' || !parsed.publicKey || typeof parsed.privateKey !== 'string' || !parsed.privateKey) {
    throw new Error(`${path}: missing publicKey/privateKey`);
  }
  return {
    publicKey: parsed.publicKey,
    privateKey: parsed.privateKey,
    subject: typeof parsed.subject === 'string' ? parsed.subject : null,
  };
}

// Fatal: a boot that ran with this import pending would generate a fresh key, and the later
// import's INSERT OR IGNORE would keep it over the real one, orphaning every subscribed device.
export function vapidImport(path: string): LegacyImport<LegacyVapid> {
  return {
    store: 'vapid',
    files: [path],
    fatal: true,
    parse: (raw) => parseLegacy(raw.get(path)!, path),
    insert: (tx, k) => tx.run('INSERT OR IGNORE INTO vapid_keys (id, public_key, private_key, subject, origin) VALUES (1, ?, ?, ?, ?)',
      [k.publicKey, k.privateKey, k.subject, 'imported']),
  };
}
