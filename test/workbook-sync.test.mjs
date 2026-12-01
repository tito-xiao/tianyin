import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { createWorkbookCatalog } from '../lib/workbook-catalog.mjs';

test('only changed workbook contents trigger an import, with retry after an interrupted save', async t => {
  const parent = await realpath(tmpdir());
  const root = await mkdtemp(join(parent, 'tianyin-workbook-'));
  t.after(async () => {
    assert.equal(dirname(await realpath(root)), parent);
    assert.match(basename(root), /^tianyin-workbook-/);
    await rm(root, { recursive: true, force: true });
  });
  const workbook = join(root, '曲库.xlsx');
  const output = join(root, 'public', 'catalog.json');
  await mkdir(dirname(output));
  let calls = 0;
  const importer = async (_script, source, target) => {
    calls++;
    const contents = await readFile(source, 'utf8');
    if (contents === 'partial') throw new Error('file still being saved');
    await writeFile(target, JSON.stringify({ version: createHash('sha256').update(contents).digest('hex'), tracks: [contents] }));
  };
  const service = createWorkbookCatalog({ root, importer });
  await writeFile(workbook, 'first');
  const [first, shared] = await Promise.all([service.refresh(), service.refresh()]);
  assert.deepEqual(first, shared);
  assert.equal(first.updated, true);
  assert.equal(calls, 1);
  const reopened = createWorkbookCatalog({ root, importer });
  assert.equal((await reopened.refresh()).updated, false);
  assert.equal(calls, 1);
  const good = await readFile(output, 'utf8');
  await writeFile(workbook, 'partial');
  await assert.rejects(reopened.refresh(), /still being saved/);
  assert.equal(await readFile(output, 'utf8'), good);
  await writeFile(workbook, 'newer');
  const changed = await reopened.refresh();
  assert.equal(changed.updated, true);
  assert.deepEqual(changed.catalog.tracks, ['newer']);
  assert.equal(calls, 3);
  await rename(workbook, join(root, 'missing.xlsx'));
  await assert.rejects(reopened.refresh(), { code: 'CATALOG_SOURCE_UNAVAILABLE' });
});
