import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createMessageQueue as createWebQueue } from '../src/web/message-queue.js';
import { createMessageQueue as createMobileQueue } from '../src/mobile/message-queue.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf8');

for (const [name, createMessageQueue] of [['web', createWebQueue], ['mobile', createMobileQueue]]) {
  test(`${name} message queue: FIFO per key, trims text and ignores blanks`, () => {
    const q = createMessageQueue();
    assert.equal(q.enqueue('s1', '   '), null);
    assert.equal(q.enqueue('s1', ''), null);
    assert.equal(q.size, 0);
    const a = q.enqueue('s1', ' first ');
    const b = q.enqueue('s1', 'second');
    const c = q.enqueue('s2', 'other');
    assert.equal(a.text, 'first');
    assert.equal(a.key, 's1');
    assert.notEqual(a.id, b.id);
    assert.equal(q.size, 3);
    assert.deepEqual(q.list('s1').map((it) => it.text), ['first', 'second']);
    assert.equal(q.peek('s1').id, a.id);
    assert.equal(q.shift('s1').id, a.id);
    assert.equal(q.shift('s1').id, b.id);
    assert.equal(q.shift('s1'), null);
    assert.deepEqual(q.list('s2').map((it) => it.text), ['other']);
    assert.equal(q.peek('s2').id, c.id);
    // empty key is valid (mobile PWA keeps one queue per tab under the empty key)
    q.enqueue('', 'tab message');
    assert.equal(q.list('').length, 1);
    assert.equal(q.shift('').text, 'tab message');
  });

  test(`${name} message queue: remove by id, move keys and clear`, () => {
    const q = createMessageQueue();
    const a = q.enqueue('draft', 'one');
    const b = q.enqueue('draft', 'two');
    assert.equal(q.take('missing'), null);
    assert.equal(q.take(a.id).text, 'one');
    assert.deepEqual(q.list('draft').map((it) => it.id), [b.id]);
    // bind draft queue to the real session id assigned by the first run
    q.move('draft', 'sess-1');
    assert.equal(q.list('draft').length, 0);
    assert.deepEqual(q.list('sess-1').map((it) => it.id), [b.id]);
    q.move('sess-1', 'sess-1');
    assert.equal(q.list('sess-1').length, 1);
    q.enqueue('sess-1', 'three');
    q.clearKey('sess-1');
    assert.equal(q.size, 0);
    q.enqueue('a', 'x');
    q.enqueue('b', 'y');
    q.clear();
    assert.equal(q.size, 0);
  });
}

test('web and mobile UIs queue while streaming and auto-flush after a run', () => {
  const webApp = read('src/web/app.js');
  const webHtml = read('src/web/index.html');
  const mobileApp = read('src/mobile/app.js');
  const mobileHtml = read('src/mobile/index.html');

  // Web/desktop: queue instead of dropping Enter, chip list, flush on finish.
  assert.match(webApp, /import \{ createMessageQueue \} from '\.\/message-queue\.js';/);
  assert.match(webApp, /if \(state\.streaming\) \{\s*if \(!retry\) \{\s*enqueueMessage\(message\);/);
  assert.match(webApp, /if \(reason !== 'error'\) flushMessageQueue\(\);/);
  assert.match(webApp, /messageQueue\.move\('__new__', sessionId\)/);
  assert.match(webApp, /data-queue-remove=/);
  assert.match(webHtml, /<div id="composer-queue" class="composer-queue" aria-live="polite" hidden><\/div>/);
  assert.match(webHtml, /<script type="module" src="\.\/app\.js"><\/script>/);

  // Mobile PWA: per-tab queue, no more blocking toast during a run, flush after done/cancel.
  assert.match(mobileApp, /import \{ createMessageQueue \} from '\.\/message-queue\.js';/);
  assert.match(mobileApp, /queue: createMessageQueue\(\)/);
  assert.doesNotMatch(mobileApp, /当前标签仍在运行，请等待完成或取消后再发送/);
  assert.match(mobileApp, /if \(tab\.streaming\) \{\s*tab\.queue\.enqueue\('', text\);/);
  assert.match(mobileApp, /function flushTabQueue\(tab\)/);
  assert.match(mobileApp, /'data-queue-remove': it.id/);
  assert.match(mobileHtml, /<div id="composer-queue" class="composer-queue" aria-live="polite" hidden><\/div>/);
});
