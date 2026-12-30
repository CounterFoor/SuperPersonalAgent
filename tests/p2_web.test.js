// P2 Web UI static + pure-helper tests for the "智能功能" panel
// (S10 Dreaming / S4 Proactive / S13 Memory relations / S2 Threads, Subscriptions, Triggers).
// No DOM/browser required: reads the shipped static files and checks structure, wiring,
// endpoints, escaping and the pure helper functions extracted from app.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const htmlPath = path.join(root, 'src', 'web', 'index.html');
const jsPath = path.join(root, 'src', 'web', 'app.js');
const cssPath = path.join(root, 'src', 'web', 'styles.css');
const html = fs.readFileSync(htmlPath, 'utf8');
const js = fs.readFileSync(jsPath, 'utf8');
const css = fs.readFileSync(cssPath, 'utf8');

function cssBlock(selector) {
  const start = css.indexOf(selector);
  assert.notEqual(start, -1, `expected CSS rule ${selector} in styles.css`);
  return css.slice(start, start + 240);
}

function elMapKeys() {
  const start = js.indexOf('const el = {');
  assert.notEqual(start, -1, 'el map must exist');
  const end = js.indexOf('};', start);
  const block = js.slice(start, end);
  return [...block.matchAll(/^\s*([A-Za-z0-9_]+):\s*\$\('([^']+)'\)/gm)].map((m) => ({ key: m[1], id: m[2] }));
}

function extractFunction(startMarker, endMarker) {
  const start = js.indexOf(startMarker);
  assert.notEqual(start, -1, `missing ${startMarker}`);
  const end = js.indexOf(endMarker, start);
  assert.notEqual(end, -1, `missing ${endMarker}`);
  return js.slice(start, end);
}

const featuresHtmlStart = html.indexOf('<section id="panel-features"');
const featuresHtmlEnd = html.indexOf('</section>', html.indexOf('triggers-dispatches-list', featuresHtmlStart)) > -1
  ? html.indexOf('</section>', html.indexOf('triggers-dispatches-list', featuresHtmlStart)) + '</section>'.length
  : html.length;
const featuresHtml = html.slice(featuresHtmlStart, featuresHtmlEnd);
const featuresJs = js.slice(js.indexOf('/* --------------------------------------------------------- features panel */'), js.indexOf('/* ----------------------------------------------------------- panel / UI */'));

test('nav rail button and features panel exist and follow existing markup classes', () => {
  assert.match(html, /<button id="btn-nav-features" class="rail-btn" type="button" data-panel="features"/);
  assert.match(html, /<section id="panel-features" class="panel panel-scroll" aria-label="智能功能" hidden>/);
  assert.ok(html.indexOf('id="panel-features"') > html.indexOf('id="panel-email"'), 'features panel should be placed with the other panels');
  assert.ok(featuresHtmlStart > 0, 'panel-features section must exist');
  assert.match(featuresHtml, /class="panel-inner"/);
  assert.match(featuresHtml, /class="card feature-card"/);
});

test('features panel has the four required sections', () => {
  assert.match(featuresHtml, /离线整理 Dreaming/);
  assert.match(featuresHtml, /受控主动 Proactive/);
  assert.match(featuresHtml, /记忆关系（S13）/);
  assert.match(featuresHtml, /订阅与触发（S2）/);
  const cards = featuresHtml.match(/class="card feature-card"/g) || [];
  assert.ok(cards.length >= 4, `expected at least 4 feature cards, got ${cards.length}`);
});

test('features panel declares all configuration fields and lists', () => {
  const ids = [
    // shared
    'btn-features-refresh',
    // S10 dreaming
    'feat-dreaming-enabled', 'feat-dreaming-interval', 'feat-dreaming-max-sessions',
    'feat-dreaming-max-memories', 'feat-dreaming-max-proposals', 'feat-dreaming-require-confirmation',
    'btn-dreaming-save', 'btn-dreaming-run', 'dream-result', 'dream-proposals-count',
    'btn-dream-proposals-refresh', 'dream-proposals-list',
    // S4 proactive
    'feat-proactive-enabled', 'feat-proactive-interval', 'feat-proactive-confidence',
    'feat-proactive-max-candidates', 'btn-proactive-save', 'btn-proactive-run', 'proactive-result',
    'proactive-suggestions-count', 'btn-proactive-refresh', 'proactive-suggestions-list',
    // S13 relations
    'feat-relations-enabled', 'feat-relations-autolink',
    'feat-relations-allowed-similar', 'feat-relations-allowed-supports', 'feat-relations-allowed-contradicts',
    'feat-relations-allowed-causes', 'feat-relations-allowed-refines',
    'feat-relations-min-weight', 'btn-relations-save',
    'relations-memory-select', 'relations-memory-id', 'relations-memory-options',
    'btn-relations-load-links', 'btn-relations-refresh', 'relations-links-list',
    'relations-link-form', 'relations-link-target', 'relations-link-relation', 'relations-link-weight',
    'btn-relations-create-link',
    'relations-evolve-form', 'relations-evolve-content', 'relations-evolve-kind',
    'relations-evolve-relation', 'relations-evolve-reason', 'btn-relations-evolve',
    // S2 threads / subscriptions / triggers
    'feat-triggers-enabled', 'feat-triggers-max-threads', 'feat-triggers-max-events', 'feat-triggers-allow-slow',
    'btn-triggers-save', 'btn-triggers-refresh',
    'threads-count', 'threads-list', 'thread-create-form', 'thread-name', 'thread-description', 'btn-thread-create',
    'subscriptions-count', 'subscriptions-list', 'subscription-create-form', 'subscription-thread',
    'subscription-mode', 'subscription-session', 'subscription-filter', 'subscription-enabled', 'btn-subscription-create',
    'triggers-count', 'triggers-list', 'trigger-create-form', 'trigger-thread', 'trigger-name',
    'trigger-event-type', 'trigger-pattern', 'trigger-action', 'trigger-prompt', 'trigger-enabled', 'btn-trigger-create',
    'thread-event-form', 'event-thread', 'event-type', 'event-payload', 'btn-event-send', 'event-result',
    'btn-events-refresh', 'thread-events-list', 'btn-dispatches-refresh', 'triggers-dispatches-list',
  ];
  const missing = ids.filter((id) => !html.includes(`id="${id}"`));
  assert.deepEqual(missing, [], `missing element ids: ${missing.join(', ')}`);
  // All options for the S2 forms are present in the markup
  for (const mode of ['fast', 'slow', 'both']) assert.match(featuresHtml, new RegExp(`<option value="${mode}">`));
  for (const action of ['notify', 'run_agent']) assert.match(featuresHtml, new RegExp(`<option value="${action}">`));
  for (const relation of ['similar', 'supports', 'contradicts', 'causes', 'refines']) {
    assert.match(featuresHtml, new RegExp(`<option value="${relation}">`));
  }
});

test('every el() reference used by app.js exists in index.html and ids are unique', () => {
  const htmlIds = [...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]);
  const htmlIdSet = new Set(htmlIds);
  const duplicates = htmlIds.filter((id, i) => htmlIds.indexOf(id) !== i);
  assert.deepEqual([...new Set(duplicates)], [], `duplicate ids in index.html: ${[...new Set(duplicates)].join(', ')}`);
  const missing = elMapKeys().filter(({ id }) => !htmlIdSet.has(id)).map(({ key, id }) => `${key}->${id}`);
  assert.deepEqual(missing, [], `el map points at missing ids: ${missing.join(', ')}`);
  const inlineRefs = [...js.matchAll(/\$\('([^']+)'\)/g)].map((m) => m[1]);
  const missingRefs = [...new Set(inlineRefs)].filter((id) => !htmlIdSet.has(id));
  assert.deepEqual(missingRefs, [], `$() references missing ids: ${missingRefs.join(', ')}`);
  for (const key of ['navFeatures', 'panelFeatures', 'btnFeaturesRefresh', 'featDreamingEnabled', 'featProactiveEnabled', 'featRelationsEnabled', 'featTriggersEnabled']) {
    assert.ok(elMapKeys().some((entry) => entry.key === key), `el map must include ${key}`);
  }
});

test('setPanel, updateHeader and bindEvents wire the features panel without changing other panels', () => {
  assert.match(js, /el\.panelFeatures\.hidden = name !== 'features';/);
  assert.match(js, /el\.navFeatures\.classList\.toggle\('is-active', name === 'features'\);/);
  assert.match(js, /if \(name === 'features'\) loadFeaturesPanel\(\);/);
  assert.match(js, /el\.navChat, el\.navMemory, el\.navEmail, el\.navTools, el\.navFeatures/);
  assert.match(js, /if \(state\.panel === 'features'\) \{/);
  // existing panels stay wired
  for (const line of [
    "el.panelChat.hidden = name !== 'chat';",
    "el.panelMemory.hidden = name !== 'memory';",
    "el.panelTools.hidden = name !== 'tools';",
    "el.panelEmail.hidden = name !== 'email';",
    "if (name === 'memory') loadMemoryPanel();",
    "if (name === 'tools') loadToolsPanel();",
    "if (name === 'email') loadEmailPanel();",
  ]) assert.ok(js.includes(line), `existing panel wiring must stay: ${line}`);
});

test('app.js references every required API endpoint with the right HTTP method', () => {
  const endpoints = [
    "'/api/features/config'",
    "'/api/features/config/dreaming'",
    "'/api/features/config/proactive'",
    "'/api/features/config/relations'",
    "'/api/features/config/triggers'",
    "'/api/dream'",
    '/api/dream/proposals',
    '/apply',
    '/reject',
    "'/api/proactive/run'",
    '/api/proactive/suggestions',
    '/confirm',
    '/api/memories?limit=100',
    '/links',
    '/evolve',
    '/api/threads',
    '/api/subscriptions',
    '/api/triggers',
    '/api/triggers/dispatches',
    '/events',
  ];
  for (const endpoint of endpoints) {
    assert.ok(js.includes(endpoint), `app.js must reference ${endpoint}`);
  }
  // Four config PUTs
  for (const feature of ['dreaming', 'proactive', 'relations', 'triggers']) {
    const re = new RegExp(`api\\('/api/features/config/${feature}',\\s*\\{\\s*method: 'PUT'`);
    assert.match(js, re, `PUT /api/features/config/${feature} must be called`);
  }
  // Config GET is used on load
  assert.match(js, /api\('\/api\/features\/config'\)/);
  // Dreaming run & proposal actions
  assert.match(js, /api\('\/api\/dream', \{ method: 'POST'/);
  assert.match(js, /\/api\/dream\/proposals\/\$\{encodeURIComponent\(id\)\}\/apply`, \{ method: 'POST'/);
  assert.match(js, /\/api\/dream\/proposals\/\$\{encodeURIComponent\(id\)\}\/reject`, \{\s*method: 'POST'/);
  // Proactive run & suggestion actions
  assert.match(js, /api\('\/api\/proactive\/run', \{ method: 'POST'/);
  assert.match(js, /\/api\/proactive\/suggestions\/\$\{encodeURIComponent\(id\)\}\/confirm`, \{ method: 'POST'/);
  assert.match(js, /\/api\/proactive\/suggestions\/\$\{encodeURIComponent\(id\)\}\/reject`, \{\s*method: 'POST'/);
  // Relations inspector writes
  assert.match(js, /\/api\/memories\/\$\{encodeURIComponent\(id\)\}\/links`/);
  assert.match(js, /\/api\/memories\/\$\{encodeURIComponent\(fromId\)\}\/links`/);
  assert.match(js, /\/api\/memories\/\$\{encodeURIComponent\(id\)\}\/evolve`/);
  // REST CRUD verbs
  assert.ok(js.includes("api('/api/threads', { method: 'POST'"));
  assert.ok(js.includes('`/api/threads/${encodeURIComponent(id)}`, { method: \'DELETE\' }'));
  assert.ok(js.includes("api('/api/subscriptions', {"));
  assert.ok(js.includes('`/api/subscriptions/${encodeURIComponent(id)}`, { method: \'DELETE\' }'));
  assert.ok(js.includes("api('/api/triggers', {"));
  assert.ok(js.includes('`/api/triggers/${encodeURIComponent(id)}`, { method: \'DELETE\' }'));
  // Test event POST and event/dispatch lists
  assert.match(js, /\/api\/threads\/\$\{encodeURIComponent\(threadId\)\}\/events`, \{\s*method: 'POST'/);
  assert.match(js, /\/api\/threads\/\$\{encodeURIComponent\(threadId\)\}\/events\?limit=50/);
  assert.match(js, /'\/api\/triggers\/dispatches\?limit=50'/);
});

test('feature renderers escape user data with esc() and never inject raw attributes', () => {
  for (const fn of ['renderDreamProposals', 'renderProactiveSuggestions', 'renderMemoryLinks', 'renderThreads', 'renderSubscriptions', 'renderTriggers', 'renderThreadEvents', 'renderDispatches']) {
    const start = featuresJs.indexOf(`function ${fn}(`);
    assert.notEqual(start, -1, `missing ${fn}`);
    const next = featuresJs.indexOf('\nfunction ', start + 10);
    const body = featuresJs.slice(start, next > -1 ? next : featuresJs.length);
    assert.ok(body.includes('esc('), `${fn} must escape user data with esc()`);
    assert.ok(body.includes('innerHTML'), `${fn} should render into the list`);
  }
  // No inline event handlers inside the features panel markup
  assert.ok(!/\son(click|error|load|change|submit)\s*=/i.test(featuresHtml), 'features panel must not use inline handlers');
  // Data action buttons use data-action + data-id
  for (const action of ['apply-proposal', 'reject-proposal', 'confirm-suggestion', 'reject-suggestion', 'delete-thread', 'delete-subscription', 'delete-trigger']) {
    assert.ok(js.includes(`data-action="${action}"`), `missing button action ${action}`);
  }
});

test('JSON inputs are parsed safely and errors show a toast', () => {
  const helper = extractFunction('function parseFeatureJson(', 'function prettyJson(');
  assert.match(helper, /try \{/);
  assert.match(helper, /JSON\.parse\(/);
  assert.match(helper, /throw new Error\(/);
  // Call sites catch the parse error and toast it; they must not call raw JSON.parse directly
  const calls = featuresJs.match(/parseFeatureJson\(/g) || [];
  assert.ok(calls.length >= 3, 'filter, pattern and payload inputs must be parsed via parseFeatureJson');
  for (const label of ['过滤条件', '匹配模式', '事件负载']) {
    assert.ok(featuresJs.includes(`'${label}'`), `missing JSON error label for ${label}`);
  }
  assert.ok(!/JSON\.parse\(el\.(subscriptionFilter|triggerPattern|eventPayload)/.test(featuresJs), 'raw JSON.parse on form inputs is not allowed');
  assert.ok(featuresJs.includes("setFeatureResult(el.eventResult, err.message, 'error')"), 'payload parse errors must be shown');
});

test('defensive array fallbacks are used for all list responses', () => {
  assert.match(js, /function asArray\(data, key\) \{/);
  assert.match(js, /if \(Array\.isArray\(data\)\) return data;/);
  assert.match(js, /return \[\];/);
  assert.ok(featuresJs.includes("asArray(data, 'proposals')"));
  assert.ok(featuresJs.includes("asArray(data, 'suggestions')"));
  assert.ok(featuresJs.includes("asArray(data, 'memories')"));
  assert.ok(featuresJs.includes("asArray(threadsRes, 'threads')"));
  assert.ok(featuresJs.includes("asArray(subsRes, 'subscriptions')"));
  assert.ok(featuresJs.includes("asArray(triggersRes, 'triggers')"));
  assert.ok(featuresJs.includes("asArray(dispRes, 'dispatches')"));
  assert.ok(featuresJs.includes("asArray(data, 'events')"));
  assert.ok(featuresJs.includes("asArray(data, 'fast')"));
  assert.ok(featuresJs.includes("asArray(data, 'slow')"));
  // Every loader catches errors rather than letting the panel die
  for (const loader of ['loadFeatureConfig', 'loadDreamProposals', 'loadProactiveSuggestions', 'loadRelationMemories', 'loadTriggersData']) {
    const start = featuresJs.indexOf(`async function ${loader}(`);
    assert.notEqual(start, -1, `missing ${loader}`);
    const next = featuresJs.indexOf('\nasync function ', start + 10);
    const nextFn = featuresJs.indexOf('\nfunction ', start + 10);
    const cut = [next, nextFn].filter((n) => n > -1).sort((a, b) => a - b)[0];
    const body = featuresJs.slice(start, cut > -1 ? cut : featuresJs.length);
    assert.ok(body.includes('try {') && body.includes('catch'), `${loader} must catch errors`);
  }
});

test('feature panel styles exist in styles.css', () => {
  for (const selector of ['.feature-card', '.feature-desc', '.feature-check', '.feature-fieldset', '.feature-result', '.feature-item', '.feature-subcard', '.feature-form', '.feature-field-num', '.feature-field-wide']) {
    assert.ok(css.includes(selector), `styles.css missing ${selector}`);
  }
  assert.match(cssBlock('.feature-check input[type="checkbox"]'), /accent-color/);
  assert.match(cssBlock('.feature-result.error'), /--danger/);
  assert.match(cssBlock('.feature-result.pending'), /--amber/);
});

test('pure helper functions behave defensively (no DOM required)', () => {
  const asArray = new Function(`${extractFunction('function asArray(', 'function parseFeatureJson(')}; return asArray;`)();
  assert.deepEqual(asArray([1, 2], 'items'), [1, 2]);
  assert.deepEqual(asArray({ items: [3] }, 'items'), [3]);
  assert.deepEqual(asArray({ items: 'nope' }, 'items'), []);
  assert.deepEqual(asArray(null, 'items'), []);
  assert.deepEqual(asArray(undefined, 'items'), []);

  const parseFeatureJson = new Function(`${extractFunction('function parseFeatureJson(', 'function prettyJson(')}; return parseFeatureJson;`)();
  assert.equal(parseFeatureJson('', '负载'), null);
  assert.equal(parseFeatureJson('  ', '负载'), null);
  assert.deepEqual(parseFeatureJson('{"a":1}', '负载'), { a: 1 });
  assert.deepEqual(parseFeatureJson('[1,2]', '负载'), [1, 2]);
});

test('parseFeatureJson throws a labelled error for invalid JSON', () => {
  const parseFeatureJson = new Function(`${extractFunction('function parseFeatureJson(', 'function prettyJson(')}; return parseFeatureJson;`)();
  assert.throws(() => parseFeatureJson('{bad', '事件负载'), /事件负载 不是合法 JSON/);
  assert.throws(() => parseFeatureJson('[1,', '过滤条件'), /过滤条件 不是合法 JSON/);
});

test('numeric helpers clamp and fall back safely', () => {
  const helpers = extractFunction('function featureInt(', 'function setFeatureResult(');
  const { featureInt, featureFloat } = new Function(`${helpers}; return { featureInt, featureFloat };`)();
  assert.equal(featureInt({ value: '12' }, 10), 12);
  assert.equal(featureInt({ value: 'abc' }, 10), 10);
  assert.equal(featureInt({ value: '0' }, 10, 1, 100), 1);
  assert.equal(featureInt({ value: '999' }, 10, 1, 100), 100);
  assert.equal(featureInt({ value: '3.6' }, 10), 4);
  assert.equal(featureFloat({ value: '0.8' }, 0.75, 0, 1), 0.8);
  assert.equal(featureFloat({ value: '5' }, 0.75, 0, 1), 1);
  assert.equal(featureFloat({ value: '-1' }, 0.75, 0, 1), 0);
  assert.equal(featureFloat({ value: 'nope' }, 0.75, 0, 1), 0.75);
});

test('node --check passes for src/web/app.js', () => {
  const result = spawnSync(process.execPath, ['--check', jsPath], { cwd: root, encoding: 'utf8' });
  assert.equal(result.status, 0, `node --check failed: ${result.stderr || result.stdout}`);
});
