import { openScratchDb, type OutpostDb } from '../../../src/db/store.js';

// One db per runtime dir, so a second JobQueue over the same dir sees what a restart would.
const dbs = new Map<string, OutpostDb>();

export function dbFor(dir: string): OutpostDb {
  let db = dbs.get(dir);
  if (!db) dbs.set(dir, db = openScratchDb());
  return db;
}
