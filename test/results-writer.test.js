// Background saving of the results file (1.7.0): the file is always exactly what
// a full write would give, and finished checks are copied, not built again.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createJsonFileWriter, createResultsWriter } from '../lib/results-writer.js';

function setup(t, { size = 5 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'results-writer-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, 'data', 'session-results.json');
  const state = { items: [], built: [], onBuild: null };
  let next = 0;
  const add = (over = {}) => {
    next += 1;
    const item = {
      id: `id-${next}`, final: true, text: `Quote " line\nbreak 🏡 ${'é'.repeat(size)}`, list: [], nested: { a: [1, { b: null }] }, ...over,
    };
    state.items.push(item);
    return item;
  };
  const serialize = (item) => {
    state.built.push(item.id);
    state.onBuild?.(item);
    return { ...item };
  };
  const writer = createResultsWriter({
    filePath, serialize, list: () => [...state.items], isFinal: (item) => item.final,
  });
  const expected = () => `${JSON.stringify({ version: 1, sessions: state.items }, null, 2)}\n`;
  const actual = () => fs.readFileSync(filePath, 'utf8');
  const save = async () => {
    state.built = [];
    await writer.save();
    assert.equal(actual(), expected());
    return state.built;
  };
  return { filePath, dir, state, add, writer, expected, actual, save };
}

test('an empty list, one check and several are written like a full write', async (t) => {
  const { add, save } = setup(t);
  await save();
  add();
  await save();
  add({ final: false });
  add();
  await save();
});

test('finished checks are copied; open ones are built every time', async (t) => {
  const { add, save, state } = setup(t);
  const [a, b, open] = [add(), add(), add({ final: false })];
  assert.deepEqual(await save(), [a.id, b.id, open.id]);
  open.list.push('heard');
  assert.deepEqual(await save(), [open.id]);
  open.final = true;
  assert.deepEqual(await save(), [open.id], 'built once more when it closes');
  assert.deepEqual(await save(), []);
  state.items.shift();
  assert.deepEqual(await save(), [], 'dropping a check needs no rebuild');
  state.items.length = 0;
  await save();
  add();
  await save();
});

test('a finished check marked as changed is built again', async (t) => {
  const { add, save, writer } = setup(t);
  const a = add();
  add();
  await save();
  a.list.push('late');
  writer.markChanged(a.id);
  assert.deepEqual(await save(), [a.id]);
  assert.deepEqual(await save(), []);
});

test('a change made while a save runs is in the next save', async (t) => {
  const { add, save, writer, state, actual, expected } = setup(t);
  const a = add();
  const b = add({ final: false });
  state.onBuild = (item) => {
    if (item === b) {
      state.onBuild = null;
      a.list.push('late');
      writer.markChanged(a.id);
      queueMicrotask(() => { b.final = true; b.list.push('closed'); });
    }
  };
  await writer.save();
  assert.notEqual(actual(), expected());
  assert.deepEqual(await save(), [a.id, b.id]);
  assert.deepEqual(await save(), []);
});

test('a file changed or removed by someone else is not copied from', async (t) => {
  const { add, save, filePath } = setup(t);
  add();
  add();
  await save();
  fs.writeFileSync(filePath, 'x'.repeat(fs.statSync(filePath).size));
  // Same size, another time: the clock behind mtime is too coarse for a test this quick.
  fs.utimesSync(filePath, new Date(), new Date(Date.now() + 1000));
  assert.equal((await save()).length, 2);
  fs.rmSync(filePath);
  assert.equal((await save()).length, 2);
  assert.equal((await save()).length, 0);
});

test('a full write during a save wins, and leaves no temporary file', async (t) => {
  const { add, save, writer, filePath, actual } = setup(t);
  add();
  await save();
  add();
  const running = writer.save();
  assert.equal(writer.busy(), true);
  writer.reset();
  fs.writeFileSync(filePath, 'newer');
  await running;
  assert.equal(actual(), 'newer');
  assert.deepEqual(fs.readdirSync(path.dirname(filePath)), ['session-results.json']);
  assert.equal((await save()).length, 2);
});

test('a failed save keeps the last good file and the next one works', async (t) => {
  const { add, save, writer, state, actual, filePath } = setup(t);
  add();
  await save();
  const good = actual();
  add();
  state.onBuild = () => { throw new Error('disk full'); };
  await assert.rejects(writer.save(), /disk full/);
  assert.equal(writer.busy(), false);
  assert.equal(actual(), good);
  assert.deepEqual(fs.readdirSync(path.dirname(filePath)), ['session-results.json']);
  state.onBuild = null;
  assert.equal((await save()).length, 1);
});

test('a file that cannot be replaced is overwritten, and copied from next time', async (t) => {
  const { add, save } = setup(t);
  add();
  t.mock.method(fs, 'renameSync', () => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }); });
  await save();
  add();
  assert.equal((await save()).length, 1);
});

for (const [rounds, size] of [[120, 1000], [20, 80000]]) test(`${rounds} random saves of ${size}-letter checks match a full write`, async (t) => {
  const { add, save, state, writer } = setup(t, { size });
  let seed = 7;
  const random = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
  for (let round = 0; round < rounds; round += 1) {
    const action = random(6);
    const pick = state.items[random(Math.max(1, state.items.length))];
    if (action <= 1) add({ final: random(2) === 0 });
    else if (action === 2 && pick && !pick.final) pick.list.push(`r${round}`);
    else if (action === 3 && pick) pick.final = true;
    else if (action === 4 && state.items.length > 12) state.items.splice(random(state.items.length), 1);
    else if (action === 5 && pick?.final) { pick.list.push(`l${round}`); writer.markChanged(pick.id); }
    await save();
  }
});

test('a small file saved in the background matches a full write, and a full write wins', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'json-writer-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, 'data', 'observer-activity.json');
  const writer = createJsonFileWriter(filePath);
  const payload = { version: 1, observers: { a: { days: { '2026-12-29': 3 } } } };
  await writer.save(payload);
  assert.equal(writer.busy(), false);
  assert.equal(fs.readFileSync(filePath, 'utf8'), `${JSON.stringify(payload, null, 2)}\n`);

  const running = writer.save({ version: 1, observers: {} });
  assert.equal(writer.busy(), true);
  writer.reset();
  fs.writeFileSync(filePath, 'newer');
  await running;
  assert.equal(fs.readFileSync(filePath, 'utf8'), 'newer');
  assert.deepEqual(fs.readdirSync(path.dirname(filePath)), ['observer-activity.json']);

  t.mock.method(fs, 'renameSync', () => { throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); });
  await assert.rejects(writer.save(payload), /disk full/);
  assert.equal(writer.busy(), false);
  assert.equal(fs.readFileSync(filePath, 'utf8'), 'newer');
  assert.deepEqual(fs.readdirSync(path.dirname(filePath)), ['observer-activity.json']);
});
