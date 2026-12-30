// Saves the results file in the background (1.7.0). The file holds a week of
// checks and is rewritten for each new batch of observers, but only open checks
// change. So each save builds those and copies the finished ones, already in
// the file, from the last copy in small pieces. The server keeps answering
// meanwhile, and the whole file is never in memory.
// The contents are the same as JSON.stringify({ version: 1, sessions }, null, 2).
import fs from 'node:fs';
import path from 'node:path';

const CHUNK_BYTES = 1024 * 1024;
// Let other work in at least this often while building checks.
const YIELD_AFTER_MS = 5;
const HEAD = '{\n  "version": 1,\n  "sessions": [';
const TAIL = '\n  ]\n}\n';
const EMPTY = '{\n  "version": 1,\n  "sessions": []\n}\n';

const yieldToServer = () => new Promise((resolve) => { setImmediate(resolve); });

function identity(stat) {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}`;
}

// Puts a finished temporary file in place. True when it was moved, false when
// it was copied and is still there.
function replaceFile(tempPath, filePath) {
  try {
    // Not awaited, so nothing can write the file between the caller's check and this.
    fs.renameSync(tempPath, filePath);
    return true;
  } catch (error) {
    // A file mounted on its own cannot be replaced, only overwritten.
    if (error?.code !== 'EBUSY' && error?.code !== 'EXDEV') {
      throw error;
    }
    fs.copyFileSync(tempPath, filePath);
    return false;
  }
}

/**
 * Saves a small JSON file in the background, whole each time. Without this, its
 * rename waits on the disk behind the results file, and the server with it.
 */
export function createJsonFileWriter(filePath) {
  const tempPath = `${filePath}.saving`;
  let generation = 0;
  let running = null;

  async function run(payload) {
    const startedAs = generation;
    const body = `${JSON.stringify(payload, null, 2)}\n`;
    let target = null;
    let renamed = false;
    try {
      await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
      target = await fs.promises.open(tempPath, 'w');
      await target.writeFile(body, 'utf8');
      await target.datasync();
      await target.close();
      target = null;
      if (generation === startedAs) {
        renamed = replaceFile(tempPath, filePath);
      }
    } finally {
      await target?.close().catch(() => {});
      if (!renamed) {
        await fs.promises.rm(tempPath, { force: true }).catch(() => {});
      }
    }
  }

  return {
    /** One at a time: check busy() first. Rejects when the file could not be written. */
    save(payload) {
      running = run(payload).finally(() => { running = null; });
      return running;
    },
    busy: () => Boolean(running),
    /** The file is being written some other way: drop a save in progress. */
    reset() {
      generation += 1;
    },
  };
}

/**
 * @param {object} options
 * @param {string} options.filePath
 * @param {() => object[]} options.list checks to keep, in file order; each has an `id`
 * @param {(item: object) => object} options.serialize the stored form of one check
 * @param {(item: object) => boolean} options.isFinal true once a check no longer changes
 */
export function createResultsWriter({ filePath, list, serialize, isFinal }) {
  const tempPath = `${filePath}.saving`;
  // Where each finished check sits in the file on disk: id -> { start, length }.
  let index = new Map();
  let fileIdentity = '';
  // Finished checks that changed after all, and have to be built again.
  const changed = new Set();
  // A write from outside (writeResultsFile) makes a save in progress out of date.
  let generation = 0;
  let running = null;

  function build(item) {
    changed.delete(item.id);
    return Buffer.from(`    ${JSON.stringify(serialize(item), null, 2).replaceAll('\n', '\n    ')}`, 'utf8');
  }

  // The last copy, only if it is still exactly the file this writer made.
  async function openSource() {
    if (index.size === 0) {
      return null;
    }
    let handle = null;
    try {
      handle = await fs.promises.open(filePath, 'r');
      if (identity(await handle.stat()) === fileIdentity) {
        return handle;
      }
    } catch {
      // Missing or unreadable: build every check again.
    }
    await handle?.close();
    return null;
  }

  async function run() {
    const startedAs = generation;
    await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
    const source = await openSource();
    let target = null;
    let renamed = false;
    try {
      const known = source ? index : new Map();
      const nextIndex = new Map();
      target = await fs.promises.open(tempPath, 'w');
      let position = 0;
      let parts = [];
      let partBytes = 0;
      let copy = null; // neighbouring finished checks, copied in one go
      let builtSince = Date.now();

      const flushParts = async () => {
        if (partBytes > 0) {
          const block = Buffer.concat(parts, partBytes);
          parts = [];
          partBytes = 0;
          await target.writeFile(block);
        }
      };
      const add = async (buffer) => {
        parts.push(buffer);
        partBytes += buffer.length;
        position += buffer.length;
        if (partBytes >= CHUNK_BYTES) {
          await flushParts();
        }
      };
      const flushCopy = async () => {
        if (!copy) {
          return;
        }
        const { start, end } = copy;
        copy = null;
        await flushParts();
        const buffer = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, end - start));
        for (let at = start; at < end;) {
          const { bytesRead } = await source.read(buffer, 0, Math.min(buffer.length, end - at), at);
          if (bytesRead === 0) {
            throw new Error('the last copy of the results file ended early');
          }
          await target.writeFile(buffer.subarray(0, bytesRead));
          at += bytesRead;
        }
      };

      const items = list();
      await add(Buffer.from(items.length > 0 ? HEAD : EMPTY));
      const between = Buffer.from(',\n');
      const first = Buffer.from('\n');
      for (const [order, item] of items.entries()) {
        const separator = order === 0 ? first : between;
        const place = changed.has(item.id) ? null : known.get(item.id);
        if (place) {
          // Checks that were neighbours before have the same ",\n" between them.
          if (copy && copy.end + between.length === place.start) {
            position += between.length;
            copy.end = place.start + place.length;
          } else {
            await flushCopy();
            await add(separator);
            copy = { start: place.start, end: place.start + place.length };
          }
          nextIndex.set(item.id, { start: position, length: place.length });
          position += place.length;
          continue;
        }
        await flushCopy();
        await add(separator);
        // Read together with the contents: a check can close while a save runs.
        const final = isFinal(item);
        const buffer = build(item);
        if (final) {
          nextIndex.set(item.id, { start: position, length: buffer.length });
        }
        await add(buffer);
        if (Date.now() - builtSince >= YIELD_AFTER_MS) {
          await yieldToServer();
          builtSince = Date.now();
        }
      }
      await flushCopy();
      if (items.length > 0) {
        await add(Buffer.from(TAIL));
      }
      await flushParts();
      // Onto the disk first. Otherwise the rename below waits for all of it, and
      // the server with it.
      await target.datasync();
      await target.close();
      target = null;

      if (generation !== startedAs) {
        return;
      }
      renamed = replaceFile(tempPath, filePath);
      index = nextIndex;
      fileIdentity = identity(fs.statSync(filePath));
      for (const id of changed) {
        if (!nextIndex.has(id)) {
          changed.delete(id);
        }
      }
    } finally {
      await target?.close().catch(() => {});
      await source?.close().catch(() => {});
      if (!renamed) {
        await fs.promises.rm(tempPath, { force: true }).catch(() => {});
      }
    }
  }

  return {
    /** Saves now. Rejects when the file could not be written. One at a time. */
    save() {
      if (!running) {
        running = run().finally(() => { running = null; });
      }
      return running;
    },
    busy: () => Boolean(running),
    /** A finished check changed after all. */
    markChanged(id) {
      changed.add(id);
    },
    /** The file is being written some other way: drop a save in progress. */
    reset() {
      generation += 1;
      index = new Map();
      fileIdentity = '';
      changed.clear();
    },
  };
}
