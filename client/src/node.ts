import { closeSync, mkdirSync, openSync, readFileSync, unlinkSync, writeSync } from 'node:fs';
import { open, readdir, readFile, rename, unlink } from 'node:fs/promises';
import path from 'node:path';

import type { TransactionRecord } from './record.js';
import { parseRecord, type Storage } from './storage.js';

/**
 * Keeps transactions as files in one folder, for a script or a server that
 * must not lose track across a crash. A record reaches the disk before the
 * transaction is sent. Processes on one machine may share the folder: a lock
 * file names the process in charge of each transaction, and a lock left by a
 * process that is gone is taken over.
 */
export function fileStorage(folder: string): Storage {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  // An id is the caller's own text, so it is encoded before it becomes a file name.
  const base = (id: string) => path.join(folder, encodeURIComponent(id).replaceAll('.', '%2E'));
  const fileOf = (id: string) => `${base(id)}.json`;
  const lockOf = (id: string) => `${base(id)}.lock`;
  const mine = new Set<string>();

  const read = async (id: string) => {
    try {
      return parseRecord(await readFile(fileOf(id), 'utf8'));
    } catch (cause) {
      if (isCode(cause, 'ENOENT')) return null;
      throw cause;
    }
  };
  const write = async (file: string, record: TransactionRecord, flags: string) => {
    const handle = await open(file, flags, 0o600);
    try {
      await handle.writeFile(JSON.stringify(record));
      await handle.sync();
    } finally {
      await handle.close();
    }
  };

  return {
    async create(record) {
      try {
        await write(fileOf(record.id), record, 'wx');
        return true;
      } catch (cause) {
        if (isCode(cause, 'EEXIST')) return false;
        throw cause;
      }
    },
    async update(record) {
      // Written beside it and moved over it, so a crash halfway leaves the old record whole.
      const next = `${base(record.id)}.next`;
      await write(next, record, 'w');
      await rename(next, fileOf(record.id));
    },
    read,
    async remove(id) {
      await unlink(fileOf(id)).catch((cause: unknown) => {
        if (!isCode(cause, 'ENOENT')) throw cause;
      });
    },
    async load() {
      const files = (await readdir(folder)).filter((file) => file.endsWith('.json'));
      const records = await Promise.all(
        files.map((file) => readFile(path.join(folder, file), 'utf8')),
      );
      return records.map(parseRecord).filter((record) => record !== null);
    },
    // `async`, so a folder that cannot be written rejects instead of throwing.
    // eslint-disable-next-line @typescript-eslint/require-await
    claim: async (id) => mine.has(id) || (takeLock(lockOf(id)) && Boolean(mine.add(id))),
    release(id) {
      if (mine.delete(id)) dropLock(lockOf(id));
    },
  };
}

/** Every lock this process holds, by file. After a restart a new process can have the old one's number, as in a container. */
const heldHere = new Set<string>();

function takeLock(file: string): boolean {
  if (createLock(file)) return true;
  if (ownerAlive(file)) return false;
  // Its owner is gone. Only one process at a time may clear an old lock, or a second could clear the first one's new lock.
  const clearing = `${file}.clearing`;
  if (!createLock(clearing) && ownerAlive(clearing)) return false;
  try {
    if (ownerAlive(file)) return false;
    dropLock(file);
    return createLock(file);
  } finally {
    dropLock(clearing);
  }
}

function createLock(file: string): boolean {
  let handle: number;
  try {
    handle = openSync(file, 'wx', 0o600);
  } catch (cause) {
    if (isCode(cause, 'EEXIST')) return false;
    throw cause;
  }
  writeSync(handle, String(process.pid));
  closeSync(handle);
  heldHere.add(file);
  return true;
}

function dropLock(file: string): void {
  heldHere.delete(file);
  try {
    unlinkSync(file);
  } catch (cause) {
    if (!isCode(cause, 'ENOENT')) throw cause;
  }
}

function ownerAlive(file: string): boolean {
  let owner: number;
  try {
    owner = Number(readFileSync(file, 'utf8'));
  } catch (cause) {
    if (isCode(cause, 'ENOENT')) return false;
    throw cause;
  }
  // Empty means its owner is between making the file and signing it.
  if (!owner) return true;
  if (owner === process.pid) return heldHere.has(file);
  try {
    process.kill(owner, 0);
    return true;
  } catch (cause) {
    // No permission to signal it still means it is there.
    return isCode(cause, 'EPERM');
  }
}

function isCode(cause: unknown, code: string): boolean {
  return (cause as { code?: unknown } | null)?.code === code;
}
