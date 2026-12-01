import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { openBrowser } from '../server.mjs';

test('Windows opens the local player using start and waits for its completion', async () => {
  const child = new EventEmitter();
  let call;
  let completed = false;
  const result = openBrowser('http://127.0.0.1:3210', {
    platform: 'win32', spawnProcess: (...args) => { call = args; return child; },
  }).then(success => { completed = true; return success; });
  await Promise.resolve();
  assert.equal(completed, false, 'an already-running launcher must not exit before opening the browser');
  assert.equal(call[0], 'cmd.exe');
  assert.deepEqual(call[1], ['/d', '/s', '/c', 'start', '""', 'http://127.0.0.1:3210']);
  assert.equal(call[2].windowsVerbatimArguments, true);
  assert.equal(call[2].windowsHide, true);
  child.emit('exit', 0);
  assert.equal(await result, true);
});

test('a failed browser launch reports a usable manual address and does not claim success', async () => {
  for (const event of ['error', 'exit']) {
    const child = new EventEmitter();
    const messages = [];
    const result = openBrowser('http://127.0.0.1:3210', {
      platform: 'win32', spawnProcess: () => child, reportError: message => messages.push(message),
    });
    if (event === 'error') child.emit('error', new Error('browser unavailable'));
    child.emit('exit', 1);
    assert.equal(await result, false);
    assert.equal(messages.length, 1);
    assert.match(messages[0], /http:\/\/127\.0\.0\.1:3210/);
  }
});

test('the Windows shell never receives non-local or command-bearing URLs', async () => {
  for (const url of ['https://example.com', 'http://127.0.0.1:3210 & calc.exe', 'http://127.0.0.1:3210/?x=1']) {
    await assert.rejects(openBrowser(url, { spawnProcess: () => { assert.fail('must not spawn'); } }));
  }
});

test('Windows launchers use CRLF throughout to avoid command truncation after chcp', async () => {
  const { readFile } = await import('node:fs/promises');
  for (const name of ['启动天音.cmd', '更新曲库.cmd']) {
    const file = await readFile(new URL(`../${name}`, import.meta.url));
    const text = file.toString('utf8');
    assert(!text.replace(/\r\n/g, '').includes('\n'), `${name} contains bare LF`);
    assert(!file.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), 'cmd must not parse a BOM as a command');
  }
});
