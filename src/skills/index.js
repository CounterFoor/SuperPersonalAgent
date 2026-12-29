import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

const NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const USAGE_FILENAME = '.usage.json';
const SKILL_FILENAME = 'SKILL.md';
const DEFAULT_VERSION = '1.0.0';
const DEFAULT_RISK = 'read';
const DESCRIPTION_LIMIT = 200;

function defaultUsage() {
  return {
    loads: 0,
    successes: 0,
    failures: 0,
    lastLoadedAt: null,
    lastOutcomeAt: null,
  };
}

function cloneUsage(raw) {
  const usage = defaultUsage();
  if (!raw || typeof raw !== 'object') return usage;
  const count = (value) => (
    typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0
  );
  usage.loads = count(raw.loads);
  usage.successes = count(raw.successes);
  usage.failures = count(raw.failures);
  usage.lastLoadedAt = typeof raw.lastLoadedAt === 'string' ? raw.lastLoadedAt : null;
  usage.lastOutcomeAt = typeof raw.lastOutcomeAt === 'string' ? raw.lastOutcomeAt : null;
  return usage;
}

function validateName(name) {
  if (typeof name !== 'string' || !NAME_RE.test(name)) {
    throw new Error(`Invalid skill name: ${String(name)}`);
  }
  return name;
}

function isInside(root, target) {
  const rel = path.relative(root, target);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function toSingleLine(value) {
  return String(value ?? '').replace(/\r\n|\r|\n/g, ' ');
}

function normalizeTags(tags) {
  let items;
  if (Array.isArray(tags)) items = tags;
  else if (typeof tags === 'string') items = tags.split(',');
  else items = [];
  return items
    .map((tag) => toSingleLine(tag).replace(/[,[\]]/g, ' ').trim())
    .filter((tag) => tag.length > 0);
}

function stripQuotes(value) {
  const s = String(value ?? '').trim();
  if (s.length >= 2) {
    const first = s[0];
    const last = s[s.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return s.slice(1, -1);
    }
  }
  return s;
}

function parseTags(raw) {
  if (raw === undefined || raw === null) return [];
  if (Array.isArray(raw)) return normalizeTags(raw);
  let s = String(raw).trim();
  if (!s) return [];
  if (s.startsWith('[') && s.endsWith(']')) {
    s = s.slice(1, -1);
  }
  return s
    .split(',')
    .map((item) => stripQuotes(item).trim())
    .filter((item) => item.length > 0);
}

function firstNonEmptyLine(body) {
  for (const line of String(body ?? '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed) return trimmed;
  }
  return '';
}

/**
 * Parse a SKILL.md document into metadata plus body.
 * Tolerates a missing or unterminated frontmatter block.
 */
export function parseSkillMarkdown(text, fallbackName = '') {
  const source = String(text ?? '').replace(/^\uFEFF/, '');
  const lines = source.split(/\r?\n/);
  const frontmatter = {};
  let hasFrontmatter = false;
  let body = source;

  if (lines.length > 0 && lines[0].trim() === '---') {
    let closing = -1;
    for (let i = 1; i < lines.length; i += 1) {
      if (lines[i].trim() === '---') {
        closing = i;
        break;
      }
    }
    if (closing !== -1) {
      hasFrontmatter = true;
      for (let i = 1; i < closing; i += 1) {
        const line = lines[i];
        if (!line.trim()) continue;
        const colon = line.indexOf(':');
        if (colon <= 0) continue;
        const key = line.slice(0, colon).trim();
        const value = stripQuotes(line.slice(colon + 1).trim());
        if (key) frontmatter[key] = value;
      }
      body = lines.slice(closing + 1).join('\n');
    }
  }

  const fmName = typeof frontmatter.name === 'string' ? frontmatter.name.trim() : '';
  const fmDescription = typeof frontmatter.description === 'string' ? frontmatter.description.trim() : '';
  const fmVersion = typeof frontmatter.version === 'string' ? frontmatter.version.trim() : '';
  const fmRisk = typeof frontmatter.risk === 'string' ? frontmatter.risk.trim() : '';
  const fmWhen = typeof frontmatter.whenToUse === 'string' ? frontmatter.whenToUse.trim() : '';
  const fallback = String(fallbackName ?? '').trim();
  const description = fmDescription || firstNonEmptyLine(body).slice(0, DESCRIPTION_LIMIT);

  return {
    name: fmName || fallback,
    description,
    version: fmVersion || DEFAULT_VERSION,
    tags: parseTags(frontmatter.tags),
    risk: fmRisk || DEFAULT_RISK,
    whenToUse: fmWhen,
    body,
    frontmatter,
    hasFrontmatter,
  };
}

function formatField(key, value) {
  const line = toSingleLine(value);
  return line === '' ? `${key}:` : `${key}: ${line}`;
}

function formatSkillMarkdown(skill) {
  const version = toSingleLine(skill.version) || DEFAULT_VERSION;
  const risk = toSingleLine(skill.risk) || DEFAULT_RISK;
  const tags = normalizeTags(skill.tags);
  const lines = [
    '---',
    formatField('name', skill.name),
    formatField('description', skill.description),
    formatField('version', version),
    `tags: [${tags.join(', ')}]`,
    formatField('risk', risk),
    formatField('whenToUse', skill.whenToUse),
    '---',
  ];
  return `${lines.join('\n')}\n${skill.body}`;
}

/**
 * Turn an arbitrary name into a valid skill slug, or fall back to
 * `skill-<timestamp>` when nothing usable is left.
 */
function sanitizeImportName(raw) {
  let name = String(raw ?? '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (name.length > 64) {
    name = name.slice(0, 64).replace(/-+$/g, '');
  }
  if (!NAME_RE.test(name)) {
    name = `skill-${Date.now()}`;
  }
  return name;
}

export class SkillStore {
  constructor({ dir, config = {} } = {}) {
    if (typeof dir !== 'string' || dir.trim() === '') {
      throw new Error('SkillStore requires a skills directory (dir)');
    }
    this.dir = path.resolve(dir);
    this.config = config;
    this._tmpSeq = 0;
    this._nonce = randomBytes(6).toString('hex');
  }

  async init() {
    fs.mkdirSync(this.dir, { recursive: true });
    return this;
  }

  list() {
    const usageMap = this._readUsage();
    let entries;
    try {
      entries = fs.readdirSync(this.dir, { withFileTypes: true });
    } catch {
      return [];
    }
    const items = [];
    for (const entry of entries) {
      const name = entry.name;
      if (!name || name.startsWith('.') || !NAME_RE.test(name)) continue;
      const skill = this._readSkill(name, { includeBody: false, usageMap });
      if (skill) items.push(skill);
    }
    items.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    return items;
  }

  get(name, { includeBody = true } = {}) {
    validateName(name);
    const usageMap = this._readUsage();
    return this._readSkill(name, { includeBody, usageMap });
  }

  load(name) {
    validateName(name);
    const usageMap = this._readUsage();
    const skill = this._readSkill(name, { includeBody: true, usageMap });
    if (!skill) return null;
    const usage = this._usageFor(usageMap, name);
    usage.loads += 1;
    usage.lastLoadedAt = new Date().toISOString();
    usageMap[name] = usage;
    this._writeUsage(usageMap);
    skill.usage = cloneUsage(usage);
    return skill;
  }

  create({
    name,
    description,
    body,
    version = DEFAULT_VERSION,
    tags = [],
    risk = DEFAULT_RISK,
    whenToUse = '',
    overwrite = false,
  } = {}) {
    validateName(name);
    if (typeof description !== 'string' || description.trim() === '') {
      throw new Error('Skill description must be a non-empty string');
    }
    if (typeof body !== 'string' || body.trim() === '') {
      throw new Error('Skill body must be a non-empty string');
    }
    const skillDir = this._prepareSkillDirForWrite(name);
    const file = this._skillFilePathForWrite(skillDir);
    if (fs.existsSync(file) && !overwrite) {
      throw new Error(`Skill already exists: ${name}`);
    }
    fs.mkdirSync(skillDir, { recursive: true });
    const record = {
      name,
      description,
      body,
      version: version === undefined || version === null || version === '' ? DEFAULT_VERSION : String(version),
      tags: normalizeTags(tags),
      risk: risk === undefined || risk === null || risk === '' ? DEFAULT_RISK : String(risk),
      whenToUse: whenToUse === undefined || whenToUse === null ? '' : String(whenToUse),
    };
    fs.writeFileSync(file, formatSkillMarkdown(record), 'utf8');
    return this.get(name);
  }

  update(name, patch = {}) {
    validateName(name);
    const existing = this.get(name);
    if (!existing) throw new Error(`Skill not found: ${name}`);
    const next = {
      name,
      description: existing.description,
      body: existing.body,
      version: existing.version,
      tags: [...existing.tags],
      risk: existing.risk,
      whenToUse: existing.whenToUse,
    };
    if (patch && typeof patch === 'object') {
      if (Object.hasOwn(patch, 'description') && patch.description !== undefined) {
        if (typeof patch.description !== 'string' || patch.description.trim() === '') {
          throw new Error('Skill description must be a non-empty string');
        }
        next.description = patch.description;
      }
      if (Object.hasOwn(patch, 'body') && patch.body !== undefined) {
        if (typeof patch.body !== 'string' || patch.body.trim() === '') {
          throw new Error('Skill body must be a non-empty string');
        }
        next.body = patch.body;
      }
      if (Object.hasOwn(patch, 'version') && patch.version !== undefined) {
        next.version = String(patch.version);
      }
      if (Object.hasOwn(patch, 'tags') && patch.tags !== undefined) {
        next.tags = normalizeTags(patch.tags);
      }
      if (Object.hasOwn(patch, 'risk') && patch.risk !== undefined) {
        next.risk = String(patch.risk);
      }
      if (Object.hasOwn(patch, 'whenToUse') && patch.whenToUse !== undefined) {
        next.whenToUse = String(patch.whenToUse);
      }
    }
    const skillDir = this._prepareSkillDirForWrite(name);
    const file = this._skillFilePathForWrite(skillDir);
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(file, formatSkillMarkdown(next), 'utf8');
    return this.get(name);
  }

  remove(name) {
    validateName(name);
    const skillDir = path.join(this.dir, name);
    if (!isInside(this.dir, skillDir)) {
      throw new Error(`Invalid skill name: ${String(name)}`);
    }
    let stat;
    try {
      stat = fs.lstatSync(skillDir);
    } catch {
      return false;
    }
    if (stat.isSymbolicLink()) {
      try {
        const realRoot = fs.realpathSync(this.dir);
        const realTarget = fs.realpathSync(skillDir);
        if (!isInside(realRoot, realTarget)) return false;
      } catch {
        return false;
      }
    } else if (!stat.isDirectory()) {
      return false;
    }
    fs.rmSync(skillDir, { recursive: true, force: true });
    // Best-effort: a removed skill should not carry stale stats into a later create.
    try {
      const usageMap = this._readUsage();
      if (Object.hasOwn(usageMap, name)) {
        delete usageMap[name];
        this._writeUsage(usageMap);
      }
    } catch {
      // Usage cleanup is best-effort; the skill itself is already gone.
    }
    return true;
  }

  importFrom(sourcePath, { overwrite = false } = {}) {
    if (typeof sourcePath !== 'string' || sourcePath.trim() === '') {
      throw new Error('importFrom requires a sourcePath');
    }
    const resolved = path.resolve(sourcePath);
    const stat = fs.statSync(resolved);
    let file;
    if (stat.isDirectory()) {
      file = path.join(resolved, SKILL_FILENAME);
    } else {
      file = resolved;
    }
    // Destination is always derived from a validated name; realpath is for reading only.
    const realFile = fs.realpathSync(file);
    const text = fs.readFileSync(realFile, 'utf8');
    const parsed = parseSkillMarkdown(text, '');
    const fmName = typeof parsed.frontmatter.name === 'string' ? parsed.frontmatter.name.trim() : '';
    let rawName;
    if (fmName) {
      rawName = fmName;
    } else {
      const base = path.basename(file);
      if (base.toLowerCase() === SKILL_FILENAME.toLowerCase()) {
        rawName = path.basename(path.dirname(file));
      } else {
        rawName = base.replace(/\.md$/i, '');
      }
    }
    const name = sanitizeImportName(rawName);
    return this.create({
      name,
      description: parsed.description,
      body: parsed.body,
      version: parsed.version,
      tags: parsed.tags,
      risk: parsed.risk,
      whenToUse: parsed.whenToUse,
      overwrite: Boolean(overwrite),
    });
  }

  recordOutcome(name, success) {
    validateName(name);
    const usageMap = this._readUsage();
    const skill = this._readSkill(name, { includeBody: false, usageMap });
    if (!skill) return null;
    const usage = this._usageFor(usageMap, name);
    if (success) usage.successes += 1;
    else usage.failures += 1;
    usage.lastOutcomeAt = new Date().toISOString();
    usageMap[name] = usage;
    this._writeUsage(usageMap);
    return cloneUsage(usage);
  }

  _realRoot() {
    try {
      return fs.realpathSync(this.dir);
    } catch {
      return this.dir;
    }
  }

  _usageFor(usageMap, name) {
    return Object.hasOwn(usageMap, name) ? cloneUsage(usageMap[name]) : defaultUsage();
  }

  _readUsage() {
    const map = Object.create(null);
    try {
      const raw = fs.readFileSync(path.join(this.dir, USAGE_FILENAME), 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const key of Object.keys(parsed)) {
          if (NAME_RE.test(key) && parsed[key] && typeof parsed[key] === 'object') {
            map[key] = cloneUsage(parsed[key]);
          }
        }
      }
    } catch {
      // Missing, unreadable, or corrupt usage file: start from empty stats.
    }
    return map;
  }

  _writeUsage(usageMap) {
    const target = path.join(this.dir, USAGE_FILENAME);
    this._tmpSeq += 1;
    const tmp = path.join(this.dir, `.usage-${process.pid}-${this._tmpSeq}-${this._nonce}.tmp`);
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify(usageMap, null, 2), 'utf8');
      fs.renameSync(tmp, target);
    } catch {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        // Best-effort usage persistence: never fail load()/recordOutcome().
      }
    }
  }

  _skillDirForRead(name) {
    validateName(name);
    const skillDir = path.join(this.dir, name);
    if (!isInside(this.dir, skillDir)) return null;
    return skillDir;
  }

  _prepareSkillDirForWrite(name) {
    validateName(name);
    const skillDir = path.join(this.dir, name);
    if (!isInside(this.dir, skillDir)) {
      throw new Error(`Invalid skill name: ${String(name)}`);
    }
    let existing = null;
    try {
      existing = fs.lstatSync(skillDir);
    } catch {
      // Not present yet; it will be created inside this.dir.
    }
    if (existing) {
      const realRoot = this._realRoot();
      let realSkillDir = null;
      try {
        realSkillDir = fs.realpathSync(skillDir);
      } catch {
        realSkillDir = null;
      }
      if (realSkillDir !== null && !isInside(realRoot, realSkillDir)) {
        throw new Error(`Skill path escapes skills directory: ${name}`);
      }
      if (!existing.isDirectory() && !existing.isSymbolicLink()) {
        throw new Error(`Skill path is not a directory: ${name}`);
      }
      if (existing.isSymbolicLink() && realSkillDir === null) {
        throw new Error(`Skill path is broken: ${name}`);
      }
    }
    return skillDir;
  }

  _skillFilePathForWrite(skillDir) {
    const file = path.join(skillDir, SKILL_FILENAME);
    let stat = null;
    try {
      stat = fs.lstatSync(file);
    } catch {
      return file;
    }
    if (stat.isSymbolicLink()) {
      const realRoot = this._realRoot();
      let realFile = null;
      try {
        realFile = fs.realpathSync(file);
      } catch {
        throw new Error('Skill file is a broken symbolic link');
      }
      if (!isInside(realRoot, realFile)) {
        throw new Error('Skill file escapes skills directory');
      }
      return file;
    }
    if (!stat.isFile()) {
      throw new Error('Skill file is not a regular file');
    }
    return file;
  }

  _readSkill(name, { includeBody = true, usageMap = null } = {}) {
    const skillDir = this._skillDirForRead(name);
    if (!skillDir) return null;
    const file = path.join(skillDir, SKILL_FILENAME);
    let stat;
    let raw;
    try {
      const realRoot = fs.realpathSync(this.dir);
      const realFile = fs.realpathSync(file);
      if (!isInside(realRoot, realFile)) return null;
      stat = fs.statSync(realFile);
      if (!stat.isFile()) return null;
      raw = fs.readFileSync(realFile, 'utf8');
    } catch {
      return null;
    }
    let parsed;
    try {
      parsed = parseSkillMarkdown(raw, name);
    } catch {
      return null;
    }
    const map = usageMap || this._readUsage();
    const skill = {
      name,
      description: parsed.description,
      version: parsed.version,
      tags: parsed.tags,
      risk: parsed.risk,
      whenToUse: parsed.whenToUse,
      path: file,
      updatedAt: stat.mtime.toISOString(),
      usage: this._usageFor(map, name),
    };
    if (includeBody) skill.body = parsed.body;
    else skill.bodyLength = parsed.body.length;
    return skill;
  }
}
