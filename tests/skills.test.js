import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SkillStore, parseSkillMarkdown } from '../src/skills/index.js';

const DEFAULT_USAGE = {
  loads: 0,
  successes: 0,
  failures: 0,
  lastLoadedAt: null,
  lastOutcomeAt: null,
};

function makeTempDir(t, prefix = 'spa-skills-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeStore(t, config = {}) {
  const dir = makeTempDir(t);
  return { dir, store: new SkillStore({ dir, config }) };
}

function writeSkill(dir, name, content) {
  const skillDir = path.join(dir, name);
  fs.mkdirSync(skillDir, { recursive: true });
  const file = path.join(skillDir, 'SKILL.md');
  fs.writeFileSync(file, content, 'utf8');
  return file;
}

function readUsageFile(dir) {
  return JSON.parse(fs.readFileSync(path.join(dir, '.usage.json'), 'utf8'));
}

test('constructor validates dir, stores resolved dir/config, and init creates the directory', async (t) => {
  assert.throws(() => new SkillStore(), Error);
  assert.throws(() => new SkillStore({}), Error);
  assert.throws(() => new SkillStore({ dir: '' }), Error);

  const base = makeTempDir(t);
  const dir = path.join(base, 'nested', 'skills');
  const config = { maxSkills: 5 };
  const store = new SkillStore({ dir, config });
  assert.equal(store.dir, path.resolve(dir));
  assert.equal(store.config, config);
  assert.equal(fs.existsSync(dir), false);

  const returned = await store.init();
  assert.equal(returned, store);
  assert.equal(fs.existsSync(dir), true);
  assert.deepEqual(store.list(), []);
  assert.equal(store.get('missing'), null);
});

test('parses frontmatter fields, bracket/comma tags, and keeps the body exact', async (t) => {
  const { dir, store } = makeStore(t);
  await store.init();
  const file = writeSkill(
    dir,
    'research-brief',
    [
      '---',
      'name: research-brief',
      'description: Summarize sources into a brief',
      'version: 2.1.0',
      'tags: [research, writing]',
      'risk: write',
      'whenToUse: When the user needs a digest',
      '---',
      '# Research Brief',
      '',
      'Body line with: colon.',
      '',
    ].join('\n'),
  );

  const skill = store.get('research-brief');
  assert.equal(skill.name, 'research-brief');
  assert.equal(skill.description, 'Summarize sources into a brief');
  assert.equal(skill.version, '2.1.0');
  assert.deepEqual(skill.tags, ['research', 'writing']);
  assert.equal(skill.risk, 'write');
  assert.equal(skill.whenToUse, 'When the user needs a digest');
  assert.equal(skill.body, '# Research Brief\n\nBody line with: colon.\n');
  assert.equal(skill.path, file);
  assert.equal(Number.isNaN(Date.parse(skill.updatedAt)), false);
  assert.deepEqual(skill.usage, DEFAULT_USAGE);

  const metaOnly = store.get('research-brief', { includeBody: false });
  assert.equal(Object.hasOwn(metaOnly, 'body'), false);
  assert.equal(metaOnly.description, 'Summarize sources into a brief');
  assert.deepEqual(metaOnly.tags, ['research', 'writing']);

  writeSkill(dir, 'comma-tags', '---\ndescription: "Quoted: value"\ntags: alpha, beta\n---\nbody\n');
  const comma = store.get('comma-tags');
  assert.equal(comma.description, 'Quoted: value');
  assert.deepEqual(comma.tags, ['alpha', 'beta']);
  assert.equal(comma.version, '1.0.0');
  assert.equal(comma.risk, 'read');
  assert.equal(comma.whenToUse, '');

  writeSkill(dir, 'no-tags', '---\ndescription: Plain\n---\nbody\n');
  assert.deepEqual(store.get('no-tags').tags, []);

  writeSkill(dir, 'single-tag', '---\ndescription: One\ntags: solo\n---\nbody\n');
  assert.deepEqual(store.get('single-tag').tags, ['solo']);
});

test('fallback metadata derives name/description from directory and body, and list skips noise', async (t) => {
  const { dir, store } = makeStore(t);
  await store.init();
  writeSkill(dir, 'plain-note', '\n\nFirst real line here.\nSecond line\n');
  const longLine = 'x'.repeat(260);
  writeSkill(dir, 'long-line', `${longLine}\nbody rest`);

  // Noise that list() must ignore.
  writeSkill(dir, '.hidden', '---\ndescription: hidden\n---\nbody');
  writeSkill(dir, 'BadName', '---\ndescription: uppercase\n---\nbody');
  fs.mkdirSync(path.join(dir, 'not-a-skill'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'README.md'), '# root file', 'utf8');

  const plain = store.get('plain-note');
  assert.equal(plain.name, 'plain-note');
  assert.equal(plain.description, 'First real line here.');
  assert.equal(plain.version, '1.0.0');
  assert.equal(plain.risk, 'read');
  assert.deepEqual(plain.tags, []);
  assert.equal(plain.whenToUse, '');
  assert.equal(plain.body, '\n\nFirst real line here.\nSecond line\n');

  const long = store.get('long-line');
  assert.equal(long.description.length, 200);
  assert.equal(long.description, longLine.slice(0, 200));

  const listed = store.list();
  assert.deepEqual(listed.map((item) => item.name), ['long-line', 'plain-note']);
  assert.equal(listed[1].description, 'First real line here.');
  assert.equal(listed[0].bodyLength, long.body.length);
  for (const item of listed) {
    assert.equal(Object.hasOwn(item, 'body'), false);
    assert.equal(Array.isArray(item.tags), true);
    assert.equal(typeof item.updatedAt, 'string');
    assert.equal(item.path, path.join(dir, item.name, 'SKILL.md'));
  }
});

test('create writes clean frontmatter, list/get expose metadata, load tracks usage', async (t) => {
  const { dir, store } = makeStore(t);
  await store.init();

  const b = store.create({
    name: 'b-skill',
    description: 'Second',
    body: '# B\n',
  });
  assert.equal(b.name, 'b-skill');
  assert.equal(b.version, '1.0.0');
  assert.deepEqual(b.tags, []);
  assert.equal(b.risk, 'read');
  assert.equal(b.whenToUse, '');
  assert.equal(b.body, '# B\n');
  assert.deepEqual(b.usage, DEFAULT_USAGE);

  const a = store.create({
    name: 'a-skill',
    description: 'First\nline',
    body: '# A\n\nDetails here',
    version: '3.0.0',
    tags: ['one', 'two'],
    risk: 'write',
    whenToUse: 'use\nme',
  });
  assert.equal(a.description, 'First line');
  assert.equal(a.whenToUse, 'use me');
  assert.equal(a.version, '3.0.0');
  assert.deepEqual(a.tags, ['one', 'two']);
  assert.equal(a.risk, 'write');
  assert.equal(a.body, '# A\n\nDetails here');

  const rawFile = fs.readFileSync(path.join(dir, 'a-skill', 'SKILL.md'), 'utf8');
  const lines = rawFile.split('\n');
  assert.equal(lines[0], '---');
  assert.equal(lines[1], 'name: a-skill');
  assert.equal(lines[2], 'description: First line');
  assert.equal(lines[3], 'version: 3.0.0');
  assert.equal(lines[4], 'tags: [one, two]');
  assert.equal(lines[5], 'risk: write');
  assert.equal(lines[6], 'whenToUse: use me');
  assert.equal(lines[7], '---');
  assert.equal(rawFile.endsWith('---\n# A\n\nDetails here'), true);

  const listed = store.list();
  assert.deepEqual(listed.map((item) => item.name), ['a-skill', 'b-skill']);
  for (const item of listed) {
    assert.equal(Object.hasOwn(item, 'body'), false);
    assert.equal(typeof item.bodyLength, 'number');
    assert.equal(item.bodyLength, store.get(item.name).body.length);
    assert.deepEqual(item.usage, DEFAULT_USAGE);
  }
  assert.equal(listed[0].bodyLength, '# A\n\nDetails here'.length);

  assert.equal(store.get('does-not-exist'), null);
  assert.equal(store.load('does-not-exist'), null);
  assert.equal(fs.existsSync(path.join(dir, '.usage.json')), false);

  const loaded1 = store.load('a-skill');
  assert.equal(loaded1.usage.loads, 1);
  assert.equal(typeof loaded1.usage.lastLoadedAt, 'string');
  assert.equal(Number.isNaN(Date.parse(loaded1.usage.lastLoadedAt)), false);
  assert.equal(loaded1.body, '# A\n\nDetails here');
  assert.deepEqual(loaded1.tags, ['one', 'two']);
  assert.deepEqual(loaded1.usage, { ...DEFAULT_USAGE, loads: 1, lastLoadedAt: loaded1.usage.lastLoadedAt });

  const loaded2 = store.load('a-skill');
  assert.equal(loaded2.usage.loads, 2);
  assert.ok(Date.parse(loaded2.usage.lastLoadedAt) >= Date.parse(loaded1.usage.lastLoadedAt));
  assert.equal(store.get('a-skill').usage.loads, 2);
  assert.equal(store.list()[0].usage.loads, 2);
  assert.equal(store.get('b-skill').usage.loads, 0);
  assert.equal(readUsageFile(dir)['a-skill'].loads, 2);
});

test('create validates name, description, and body, and rejects duplicates unless overwrite', async (t) => {
  const { store } = makeStore(t);
  await store.init();

  assert.throws(() => store.create({ name: 'no-desc', body: 'body' }), Error);
  assert.throws(() => store.create({ name: 'empty-desc', description: '   ', body: 'body' }), Error);
  assert.throws(() => store.create({ name: 'no-body', description: 'desc' }), Error);
  assert.throws(() => store.create({ name: 'empty-body', description: 'desc', body: '  \n ' }), Error);
  assert.throws(() => store.create({ description: 'desc', body: 'body' }), Error);
  assert.throws(() => store.create({ name: 'UPPER', description: 'desc', body: 'body' }), Error);
  assert.throws(() => store.create({ name: 'a'.repeat(65), description: 'desc', body: 'body' }), Error);
  assert.equal(store.create({ name: 'a'.repeat(64), description: 'desc', body: 'body' }).name, 'a'.repeat(64));

  store.create({ name: 'dup', description: 'v1', body: 'body v1' });
  assert.throws(
    () => store.create({ name: 'dup', description: 'v2', body: 'body v2' }),
    new Error('Skill already exists: dup'),
  );
  assert.equal(store.get('dup').description, 'v1');

  store.load('dup');
  store.recordOutcome('dup', true);
  const replaced = store.create({
    name: 'dup',
    description: 'v2',
    body: 'body v2',
    tags: ['new'],
    overwrite: true,
  });
  assert.equal(replaced.description, 'v2');
  assert.equal(replaced.body, 'body v2');
  assert.deepEqual(replaced.tags, ['new']);
  assert.equal(replaced.usage.loads, 1);
  assert.equal(replaced.usage.successes, 1);
});

test('recordOutcome tracks successes/failures and ignores missing skills', async (t) => {
  const { dir, store } = makeStore(t);
  await store.init();
  store.create({ name: 'outcome-skill', description: 'desc', body: 'body' });

  assert.equal(store.recordOutcome('missing', true), null);
  assert.equal(fs.existsSync(path.join(dir, '.usage.json')), false);

  const first = store.recordOutcome('outcome-skill', true);
  assert.deepEqual(first, {
    loads: 0,
    successes: 1,
    failures: 0,
    lastLoadedAt: null,
    lastOutcomeAt: first.lastOutcomeAt,
  });
  assert.equal(typeof first.lastOutcomeAt, 'string');

  const second = store.recordOutcome('outcome-skill', true);
  assert.equal(second.successes, 2);
  assert.ok(Date.parse(second.lastOutcomeAt) >= Date.parse(first.lastOutcomeAt));

  const failure = store.recordOutcome('outcome-skill', false);
  assert.equal(failure.successes, 2);
  assert.equal(failure.failures, 1);
  assert.equal(typeof failure.lastOutcomeAt, 'string');

  const persisted = store.get('outcome-skill').usage;
  assert.deepEqual(persisted, failure);
  assert.equal(readUsageFile(dir)['outcome-skill'].failures, 1);

  assert.throws(() => store.recordOutcome('../escape', true), Error);
});

test('update merges allowed fields, keeps the name, and rejects missing skills', async (t) => {
  const { store } = makeStore(t);
  await store.init();
  store.create({
    name: 'alpha',
    description: 'old desc',
    body: 'old body',
    version: '1.0.0',
    tags: ['old'],
    risk: 'read',
    whenToUse: 'old when',
  });
  store.load('alpha');

  const updated = store.update('alpha', {
    name: 'renamed',
    description: 'new desc',
    body: 'new body',
    version: '2.0.0',
    tags: ['x', 'y'],
    risk: 'write',
    whenToUse: 'new when',
    unknownField: 'ignored',
  });
  assert.equal(updated.name, 'alpha');
  assert.equal(updated.description, 'new desc');
  assert.equal(updated.body, 'new body');
  assert.equal(updated.version, '2.0.0');
  assert.deepEqual(updated.tags, ['x', 'y']);
  assert.equal(updated.risk, 'write');
  assert.equal(updated.whenToUse, 'new when');
  assert.equal(updated.usage.loads, 1);
  assert.equal(store.get('renamed'), null);
  assert.equal(fs.existsSync(path.join(store.dir, 'renamed')), false);

  const partial = store.update('alpha', { description: 'only desc' });
  assert.equal(partial.description, 'only desc');
  assert.equal(partial.body, 'new body');
  assert.equal(partial.version, '2.0.0');
  assert.deepEqual(partial.tags, ['x', 'y']);
  assert.equal(partial.risk, 'write');
  assert.equal(partial.whenToUse, 'new when');

  const same = store.update('alpha');
  assert.equal(same.body, 'new body');

  assert.throws(() => store.update('missing', { description: 'x' }), Error);
  assert.throws(() => store.update('alpha', { body: '' }), Error);
  assert.throws(() => store.update('alpha', { description: '   ' }), Error);
  assert.throws(() => store.update('../alpha', { description: 'x' }), Error);

  // Newlines in a single-line field are folded so the frontmatter stays parseable.
  const folded = store.update('alpha', { description: 'line one\nline two', whenToUse: 'a\r\nb' });
  assert.equal(folded.description, 'line one line two');
  assert.equal(folded.whenToUse, 'a b');
  const raw = fs.readFileSync(path.join(store.dir, 'alpha', 'SKILL.md'), 'utf8');
  assert.equal(raw.includes('description: line one line two'), true);
});

test('remove deletes only valid skill directories inside the store', async (t) => {
  const { dir, store } = makeStore(t);
  await store.init();
  store.create({ name: 'keep', description: 'k', body: 'k' });
  store.create({ name: 'drop', description: 'd', body: 'd' });
  fs.mkdirSync(path.join(dir, 'drop', 'nested'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'drop', 'nested', 'extra.txt'), 'x', 'utf8');
  fs.mkdirSync(path.join(dir, 'empty-dir'), { recursive: true });

  const sentinelDir = path.dirname(dir);
  const sentinel = path.join(sentinelDir, `outside-sentinel-${process.pid}-${Date.now()}.txt`);
  fs.writeFileSync(sentinel, 'do not delete', 'utf8');
  t.after(() => fs.rmSync(sentinel, { force: true }));

  for (const bad of ['../outside', 'a/b', 'a\\b', '..', '.', 'UPPER', '', '-lead', 'a..b', 'x'.repeat(65)]) {
    assert.throws(() => store.remove(bad), Error, `remove(${JSON.stringify(bad)}) should throw`);
  }
  assert.equal(fs.existsSync(sentinel), true);

  assert.equal(store.remove('drop'), true);
  assert.equal(fs.existsSync(path.join(dir, 'drop')), false);
  assert.equal(store.get('drop'), null);
  assert.equal(store.remove('drop'), false);
  assert.deepEqual(store.list().map((item) => item.name), ['keep']);
  assert.equal(store.remove('empty-dir'), true);
  assert.equal(fs.existsSync(path.join(dir, 'empty-dir')), false);
});

test('get/create/update reject invalid names and path traversal', async (t) => {
  const { dir, store } = makeStore(t);
  await store.init();
  const badNames = [
    '../escape',
    '..',
    '.',
    'a/b',
    'a\\b',
    'UPPER',
    '-leading',
    'has space',
    'dot.name',
    '',
    'x'.repeat(65),
  ];
  for (const bad of badNames) {
    assert.throws(() => store.get(bad), Error, `get(${JSON.stringify(bad)})`);
    assert.throws(() => store.load(bad), Error, `load(${JSON.stringify(bad)})`);
    assert.throws(
      () => store.create({ name: bad, description: 'd', body: 'b' }),
      Error,
      `create(${JSON.stringify(bad)})`,
    );
    assert.throws(() => store.update(bad, { description: 'd' }), Error, `update(${JSON.stringify(bad)})`);
  }
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('importFrom imports a file, a directory/SKILL.md, and sanitizes derived names', async (t) => {
  const { store } = makeStore(t);
  const sources = makeTempDir(t, 'spa-skills-src-');
  await store.init();

  // 1. Standalone markdown file without frontmatter -> name from filename.
  const notesFile = path.join(sources, 'My Research Notes.md');
  fs.writeFileSync(notesFile, '\nFirst line of notes\nMore body\n', 'utf8');
  const notes = store.importFrom(notesFile);
  assert.equal(notes.name, 'my-research-notes');
  assert.equal(notes.description, 'First line of notes');
  assert.equal(notes.version, '1.0.0');
  assert.equal(notes.risk, 'read');
  assert.deepEqual(notes.tags, []);
  assert.equal(notes.whenToUse, '');
  assert.equal(notes.body, '\nFirst line of notes\nMore body\n');
  assert.equal(notes.path, path.join(store.dir, 'my-research-notes', 'SKILL.md'));
  assert.deepEqual(notes.usage, DEFAULT_USAGE);
  assert.deepEqual(store.get('my-research-notes'), notes);

  // 2. Directory containing SKILL.md with full frontmatter.
  const packDir = path.join(sources, 'pack-dir');
  fs.mkdirSync(packDir, { recursive: true });
  fs.writeFileSync(
    path.join(packDir, 'SKILL.md'),
    [
      '---',
      'name: pack-skill',
      'description: Pack description',
      'version: 1.2.3',
      'tags: [a, b]',
      'risk: write',
      'whenToUse: On pack tasks',
      '---',
      'Pack body',
    ].join('\n'),
    'utf8',
  );
  const pack = store.importFrom(packDir);
  assert.equal(pack.name, 'pack-skill');
  assert.equal(pack.description, 'Pack description');
  assert.equal(pack.version, '1.2.3');
  assert.deepEqual(pack.tags, ['a', 'b']);
  assert.equal(pack.risk, 'write');
  assert.equal(pack.whenToUse, 'On pack tasks');
  assert.equal(pack.body, 'Pack body');

  // 3. A file literally named SKILL.md without frontmatter -> parent directory name.
  const skillFileDir = path.join(sources, 'Parent Skill');
  fs.mkdirSync(skillFileDir, { recursive: true });
  const skillFile = path.join(skillFileDir, 'SKILL.md');
  fs.writeFileSync(skillFile, 'Body only for parent name', 'utf8');
  const parentNamed = store.importFrom(skillFile);
  assert.equal(parentNamed.name, 'parent-skill');
  assert.equal(parentNamed.description, 'Body only for parent name');

  // 4. Directory/SKILL.md without frontmatter name -> directory basename.
  const unnamedDir = path.join(sources, 'Dir_Name');
  fs.mkdirSync(unnamedDir, { recursive: true });
  fs.writeFileSync(path.join(unnamedDir, 'SKILL.md'), '\nFrom dir body\n', 'utf8');
  const dirNamed = store.importFrom(unnamedDir);
  assert.equal(dirNamed.name, 'dir-name');
  assert.equal(dirNamed.description, 'From dir body');

  // 5. Frontmatter name with invalid characters is slugified.
  const messyFile = path.join(sources, 'messy.md');
  fs.writeFileSync(
    messyFile,
    '---\nname: "My Skill! 2024"\ndescription: Messy\ntags: one, two\n---\nMessy body\n',
    'utf8',
  );
  const messy = store.importFrom(messyFile);
  assert.equal(messy.name, 'my-skill-2024');
  assert.deepEqual(messy.tags, ['one', 'two']);

  // 6. A source whose derived name has nothing valid -> skill-<timestamp>.
  const junkFile = path.join(sources, '!!!.md');
  fs.writeFileSync(junkFile, 'Junk body first line', 'utf8');
  const junk = store.importFrom(junkFile);
  assert.match(junk.name, /^skill-\d+$/);
  assert.equal(store.get(junk.name).description, 'Junk body first line');

  // 7. Importing an existing skill without overwrite throws; overwrite updates but keeps usage.
  store.load('my-research-notes');
  store.recordOutcome('my-research-notes', false);
  fs.writeFileSync(notesFile, 'Updated first line\nUpdated body', 'utf8');
  assert.throws(
    () => store.importFrom(notesFile),
    new Error('Skill already exists: my-research-notes'),
  );
  assert.equal(store.get('my-research-notes').description, 'First line of notes');

  const overwritten = store.importFrom(notesFile, { overwrite: true });
  assert.equal(overwritten.description, 'Updated first line');
  assert.equal(overwritten.body, 'Updated first line\nUpdated body');
  assert.equal(overwritten.usage.loads, 1);
  assert.equal(overwritten.usage.failures, 1);

  // 8. Missing source throws.
  assert.throws(() => store.importFrom(path.join(sources, 'does-not-exist.md')), Error);
  const missingDir = path.join(sources, 'empty-source-dir');
  fs.mkdirSync(missingDir, { recursive: true });
  assert.throws(() => store.importFrom(missingDir), Error);
});

test('usage persists across SkillStore instances via .usage.json', async (t) => {
  const { dir, store } = makeStore(t);
  await store.init();
  store.create({ name: 'persist', description: 'desc', body: 'body' });
  store.load('persist');
  store.recordOutcome('persist', false);
  store.load('persist');

  const file = path.join(dir, '.usage.json');
  assert.equal(fs.existsSync(file), true);
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(raw.persist, store.get('persist').usage);
  assert.equal(raw.persist.loads, 2);
  assert.equal(raw.persist.failures, 1);

  const second = new SkillStore({ dir });
  const fromSecond = second.get('persist');
  assert.equal(fromSecond.usage.loads, 2);
  assert.equal(fromSecond.usage.failures, 1);
  assert.equal(typeof fromSecond.usage.lastLoadedAt, 'string');
  assert.equal(typeof fromSecond.usage.lastOutcomeAt, 'string');

  const loaded = second.load('persist');
  assert.equal(loaded.usage.loads, 3);
  assert.equal(second.recordOutcome('persist', true).successes, 1);

  const third = new SkillStore({ dir });
  const fromThird = third.get('persist').usage;
  assert.equal(fromThird.loads, 3);
  assert.equal(fromThird.successes, 1);
  assert.equal(fromThird.failures, 1);
  assert.equal(fromThird.lastLoadedAt, loaded.usage.lastLoadedAt);
  assert.equal(typeof fromThird.lastOutcomeAt, 'string');
  assert.equal(third.list()[0].usage.loads, 3);
});

test('corrupt or unreadable usage data is tolerated and rewritten cleanly', async (t) => {
  const { dir, store } = makeStore(t);
  await store.init();
  writeSkill(dir, 'tolerant', '---\ndescription: Tolerant\n---\nBody');

  fs.writeFileSync(path.join(dir, '.usage.json'), '{ not valid json', 'utf8');
  const loaded = store.load('tolerant');
  assert.equal(loaded.usage.loads, 1);
  assert.deepEqual(readUsageFile(dir).tolerant, loaded.usage);

  fs.writeFileSync(path.join(dir, '.usage.json'), JSON.stringify(['not', 'a', 'map']), 'utf8');
  assert.equal(store.get('tolerant').usage.loads, 0);
  assert.equal(store.list().length, 1);

  // Partial / bogus entries normalize to defaults for the missing fields.
  fs.writeFileSync(
    path.join(dir, '.usage.json'),
    JSON.stringify({ tolerant: { loads: 4, successes: -1, failures: 'x', lastLoadedAt: 42 } }),
    'utf8',
  );
  const partial = store.get('tolerant').usage;
  assert.equal(partial.loads, 4);
  assert.equal(partial.successes, 0);
  assert.equal(partial.failures, 0);
  assert.equal(partial.lastLoadedAt, null);
  assert.equal(partial.lastOutcomeAt, null);

  // A skill named like an Object prototype key must not leak inherited values.
  writeSkill(dir, 'constructor', '---\ndescription: Proto key\n---\nBody');
  assert.deepEqual(store.get('constructor').usage, DEFAULT_USAGE);
  assert.equal(store.load('constructor').usage.loads, 1);
  assert.equal(store.recordOutcome('tostring', true), null);
});

test('usage write failures never make load or recordOutcome throw', async (t) => {
  const { dir, store } = makeStore(t);
  await store.init();
  store.create({ name: 'best-effort', description: 'desc', body: 'body' });

  // Making .usage.json a directory forces the atomic rename to fail.
  fs.mkdirSync(path.join(dir, '.usage.json'));
  const loaded = store.load('best-effort');
  assert.equal(loaded.usage.loads, 1);
  assert.equal(typeof loaded.usage.lastLoadedAt, 'string');

  const outcome = store.recordOutcome('best-effort', true);
  assert.equal(outcome.successes, 1);
  assert.equal(typeof outcome.lastOutcomeAt, 'string');
  assert.equal(Object.hasOwn(store.get('best-effort').usage, 'loads'), true);

  // No temp files are left behind by the failed atomic write.
  const leftovers = fs.readdirSync(dir).filter((name) => name.startsWith('.usage-') && name.endsWith('.tmp'));
  assert.deepEqual(leftovers, []);
});

test('corrupt or missing skill entries are skipped without throwing', async (t) => {
  const { dir, store } = makeStore(t);
  await store.init();
  writeSkill(dir, 'good', '---\ndescription: Good\n---\nGood body');
  fs.mkdirSync(path.join(dir, 'no-file'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'not-md'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'not-md', 'README.md'), 'ignore me', 'utf8');
  // SKILL.md that is a directory cannot be read as a skill file.
  fs.mkdirSync(path.join(dir, 'bad-md', 'SKILL.md'), { recursive: true });
  writeSkill(dir, 'UPPER', '---\ndescription: Invalid name\n---\nBody');
  fs.mkdirSync(path.join(dir, '.hidden'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.hidden', 'SKILL.md'), '---\ndescription: hidden\n---\nBody', 'utf8');

  const listed = store.list();
  assert.deepEqual(listed.map((item) => item.name), ['good']);

  assert.equal(store.get('no-file'), null);
  assert.equal(store.get('not-md'), null);
  assert.equal(store.get('bad-md'), null);
  assert.equal(store.load('bad-md'), null);
  assert.equal(store.recordOutcome('bad-md', true), null);
  assert.throws(() => store.update('bad-md', { body: 'x' }), Error);
});

test('symlinked skill directories escaping the store are ignored and never written', async (t) => {
  const { dir, store } = makeStore(t);
  await store.init();
  const outside = makeTempDir(t, 'spa-skills-outside-');
  const outsideSkill = writeSkill(
    outside,
    'escape',
    '---\nname: escape\ndescription: Outside\n---\nsecret body',
  );
  const linkPath = path.join(dir, 'escape');
  let linked = false;
  try {
    fs.symlinkSync(outside, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
    linked = true;
  } catch {
    linked = false;
  }
  if (!linked) return; // Symlink creation is unavailable on this machine.

  assert.equal(store.get('escape'), null);
  assert.deepEqual(store.list(), []);
  assert.equal(store.load('escape'), null);
  assert.equal(store.recordOutcome('escape', true), null);
  assert.throws(
    () => store.create({ name: 'escape', description: 'new', body: 'new' }),
    Error,
  );
  assert.equal(store.remove('escape'), false);

  const before = fs.readFileSync(outsideSkill, 'utf8');
  assert.equal(before.includes('secret body'), true);
  assert.throws(() => store.update('escape', { body: 'changed' }), Error);
  assert.throws(() => store.create({ name: 'escape', description: 'over', body: 'over', overwrite: true }), Error);
  assert.equal(fs.readFileSync(outsideSkill, 'utf8'), before);
});

test('parseSkillMarkdown helper handles frontmatter, missing frontmatter, and tags', () => {
  const parsed = parseSkillMarkdown(
    '---\nname: demo\ndescription: Demo skill\ntags: [a, "b c"]\nunknown: kept\n---\nLine one\nLine two',
    'fallback',
  );
  assert.equal(parsed.name, 'demo');
  assert.equal(parsed.description, 'Demo skill');
  assert.equal(parsed.version, '1.0.0');
  assert.equal(parsed.risk, 'read');
  assert.deepEqual(parsed.tags, ['a', 'b c']);
  assert.equal(parsed.body, 'Line one\nLine two');
  assert.equal(parsed.frontmatter.unknown, 'kept');
  assert.equal(parsed.hasFrontmatter, true);

  const noFrontmatter = parseSkillMarkdown('\n# Title\nRest of body', 'dir-name');
  assert.equal(noFrontmatter.name, 'dir-name');
  assert.equal(noFrontmatter.description, '# Title');
  assert.equal(noFrontmatter.hasFrontmatter, false);
  assert.equal(noFrontmatter.body, '\n# Title\nRest of body');

  const unterminated = parseSkillMarkdown('---\nname: broken\nbody', 'fallback');
  assert.equal(unterminated.hasFrontmatter, false);
  assert.equal(unterminated.name, 'fallback');
  assert.equal(unterminated.body, '---\nname: broken\nbody');

  const crlf = parseSkillMarkdown('---\r\ndescription: CRLF\r\ntags: x, y\r\n---\r\nBody\r\n', 'crlf');
  assert.equal(crlf.description, 'CRLF');
  assert.deepEqual(crlf.tags, ['x', 'y']);
  assert.equal(crlf.body, 'Body\n');
});
