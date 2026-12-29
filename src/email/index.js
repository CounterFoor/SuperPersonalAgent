/**
 * Unified, read-only multi-account IMAP reading engine.
 *
 * All email content (subjects, headers, bodies, filenames) is untrusted external
 * data. It is parsed as data only — never interpreted, evaluated, or executed.
 * Credentials are resolved from local config / environment and never emitted in
 * public account listings or tool outputs.
 */
import { createHash } from 'node:crypto';
import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';

const DEFAULT_MAX_MESSAGES = 50;
const DEFAULT_TIMEOUT_MS = 30000;
const DEFAULT_IDLE_TIMEOUT_MS = 60000;
const MAX_LIMIT = 200;
const MAX_LIST_TEXT_CHARS = 1200;
const MAX_FULL_TEXT_CHARS = 20000;
const MAX_SNIPPET_CHARS = 240;
const MAX_HEADER_CHARS = 500;
const MAX_HEADERS = 40;
const MAX_ATTACHMENTS = 30;
const MAX_LIST_SOURCE_BYTES = 256 * 1024;
const MAX_FULL_SOURCE_BYTES = 2 * 1024 * 1024;

const ENV_REF = /^env:([A-Za-z_][A-Za-z0-9_]*)$/;
const TPL_REF = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/;

/** Fresh copy of the default email configuration. */
export function defaultEmailConfig() {
  return { accounts: [], maxMessages: DEFAULT_MAX_MESSAGES, timeoutMs: DEFAULT_TIMEOUT_MS };
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function positiveInt(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

/** Accept an email config, a full SPA config (with `config.email`), or an accounts array. */
export function getEmailConfig(config) {
  const base = defaultEmailConfig();
  if (Array.isArray(config)) return { ...base, accounts: config };
  const email = isPlainObject(config?.email) ? config.email : (isPlainObject(config) ? config : base);
  return {
    accounts: Array.isArray(email.accounts) ? email.accounts : [],
    maxMessages: Math.min(MAX_LIMIT, positiveInt(email.maxMessages, base.maxMessages)),
    timeoutMs: positiveInt(email.timeoutMs, base.timeoutMs),
  };
}

/** Resolve `env:VAR`, `${VAR}` or a literal secret (mirrors src/config.js resolveSecret). */
export function resolveSecret(value, env = process.env) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed) return '';
  const envMatch = ENV_REF.exec(trimmed);
  if (envMatch) return env[envMatch[1]] ?? '';
  const tplMatch = TPL_REF.exec(trimmed);
  if (tplMatch) return env[tplMatch[1]] ?? '';
  return trimmed;
}

/**
 * Return a copy of an account with resolved sensitive fields.
 * Sensitive — only use for authentication, never expose in listings or outputs.
 */
export function resolveAccountSecrets(account, env = process.env) {
  if (!isPlainObject(account)) return {};
  return {
    ...account,
    password: resolveSecret(account.password, env),
    apiKey: resolveSecret(account.apiKey, env),
    accessToken: resolveSecret(account.accessToken, env),
  };
}

/** Never return a raw secret: env references become `env:VAR`, literals become `***`. */
export function maskSecret(value, env = process.env) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed) return '';
  const envMatch = ENV_REF.exec(trimmed);
  if (envMatch) return `env:${envMatch[1]}`;
  const tplMatch = TPL_REF.exec(trimmed);
  if (tplMatch) return `env:${tplMatch[1]}`;
  return resolveSecret(trimmed, env) ? '***' : '';
}

function getAccountId(account, index = 0) {
  const raw = account?.id ?? `${account?.host || 'imap'}:${account?.user || index}`;
  return String(raw || `account-${index}`);
}

function getAccountName(account, index = 0) {
  return String(account?.name || getAccountId(account, index));
}

function getPort(account) {
  return positiveInt(account?.port, account?.secure === false ? 143 : 993);
}

/** Public, secret-free account listing for CLI/UI/tools. */
export function listAccounts(config, env = process.env) {
  const { accounts } = getEmailConfig(config);
  return accounts.map((account, i) => {
    const raw = isPlainObject(account) ? account : {};
    const resolved = resolveAccountSecrets(raw, env);
    const hasPassword = Boolean(resolved.password);
    const hasAccessToken = Boolean(resolved.accessToken);
    return {
      id: getAccountId(raw, i),
      name: getAccountName(raw, i),
      host: String(raw.host || ''),
      port: getPort(raw),
      secure: raw.secure !== false,
      user: String(raw.user || ''),
      mailbox: String(raw.mailbox || 'INBOX'),
      configured: Boolean(raw.host && raw.user && (hasPassword || hasAccessToken || resolved.apiKey)),
      hasPassword,
    };
  });
}

function cleanText(value, maxChars) {
  if (typeof value !== 'string') return '';
  // Strip control characters except tab/newline/carriage return, then normalize CRLF.
  const sanitized = value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').replace(/\r\n?/g, '\n');
  return sanitized.length > maxChars ? `${sanitized.slice(0, maxChars)}\n…[truncated]` : sanitized;
}

function formatAddresses(list) {
  if (!list) return '';
  if (typeof list === 'string') return list;
  if (Array.isArray(list)) {
    return list.map((entry) => {
      if (!entry || typeof entry !== 'object') return String(entry ?? '');
      const address = String(entry.address || entry.value || '');
      const name = String(entry.name || '').trim();
      if (!address) return name;
      if (name && name !== address) return `${name} <${address}>`;
      return address;
    }).filter(Boolean).join(', ');
  }
  if (typeof list === 'object') {
    // mailparser v3 returns address headers as { value: [...], text: '...' }.
    if (Array.isArray(list.value)) return formatAddresses(list.value);
    if (typeof list.text === 'string') return list.text;
    if (typeof list.address === 'string') return formatAddresses([list]);
  }
  return '';
}

function headerText(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(headerText).filter(Boolean).join(', ');
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'object') {
    if (typeof value.text === 'string') return value.text;
    if (Array.isArray(value.value)) return formatAddresses(value.value);
    if (typeof value.value === 'string') return value.value;
    if (typeof value.address === 'string') return formatAddresses([value]);
  }
  return String(value);
}

function toIsoDate(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function headerMap(parsed) {
  const entries = parsed?.headers instanceof Map
    ? [...parsed.headers.entries()]
    : Object.entries(parsed?.headers || {});
  const out = {};
  for (const [key, value] of entries.slice(0, MAX_HEADERS)) {
    out[String(key).toLowerCase()] = headerText(value).slice(0, MAX_HEADER_CHARS);
  }
  return out;
}

function normalizeFlags(flags) {
  const arr = flags instanceof Set ? [...flags] : (Array.isArray(flags) ? flags : []);
  return [...new Set(arr.map((f) => String(f)).filter(Boolean))].sort();
}

function normalizeMessage(parsed, meta, opts = {}) {
  const maxTextChars = opts.maxTextChars ?? MAX_LIST_TEXT_CHARS;
  const maxSnippetChars = opts.maxSnippetChars ?? MAX_SNIPPET_CHARS;
  const rawText = typeof parsed?.text === 'string' ? parsed.text : '';
  const text = cleanText(rawText, maxTextChars);
  const snippet = cleanText(rawText, Math.max(maxSnippetChars * 4, 512)).replace(/\s+/g, ' ').trim().slice(0, maxSnippetChars);
  const attachments = (Array.isArray(parsed?.attachments) ? parsed.attachments : [])
    .slice(0, MAX_ATTACHMENTS)
    .map((a) => ({
      filename: String(a?.filename || ''),
      contentType: String(a?.contentType || ''),
      size: Number(a?.size) || 0,
    }));
  const headers = headerMap(parsed);
  const envelope = meta.envelope || {};
  const subject = String(parsed?.subject ?? envelope.subject ?? '').slice(0, MAX_HEADER_CHARS);
  const from = formatAddresses(parsed?.from) || formatAddresses(envelope.from);
  const to = formatAddresses(parsed?.to) || formatAddresses(envelope.to);
  const message = {
    accountId: meta.accountId,
    accountName: meta.accountName,
    mailbox: meta.mailbox,
    uid: meta.uid,
    subject,
    from,
    to,
    date: toIsoDate(parsed?.date ?? envelope.date ?? meta.internalDate),
    snippet,
    text,
    flags: normalizeFlags(meta.flags),
    hasAttachments: attachments.length > 0,
    attachments,
  };
  if (opts.full) {
    message.cc = formatAddresses(parsed?.cc) || formatAddresses(envelope.cc);
    message.bcc = formatAddresses(parsed?.bcc);
    message.messageId = String(parsed?.messageId ?? envelope.messageId ?? '');
    message.inReplyTo = parsed?.inReplyTo ? String(parsed.inReplyTo) : '';
    message.headers = headers;
    message.size = Number(meta.size) || 0;
    message.truncated = Boolean(meta.sourceTruncated || text.endsWith('…[truncated]'));
  }
  return message;
}

function sortNewestFirst(messages) {
  return messages.sort((a, b) => {
    const ad = a.date ? Date.parse(a.date) : 0;
    const bd = b.date ? Date.parse(b.date) : 0;
    if (bd !== ad) return bd - ad;
    return Number(b.uid || 0) - Number(a.uid || 0);
  });
}

function timeoutError(label, ms) {
  const err = new Error(`${label}超时（${ms}ms）`);
  err.code = 'ETIMEDOUT';
  return err;
}

function withTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    Promise.resolve(promise),
    new Promise((_, reject) => { timer = setTimeout(() => reject(timeoutError(label, ms)), ms); }),
  ]).finally(() => clearTimeout(timer));
}

async function safeClose(client) {
  try {
    if (client && typeof client.logout === 'function') await client.logout();
    else if (client && typeof client.close === 'function') await client.close();
  } catch { /* connection may already be dead */ }
}

/**
 * Create an isolated email engine. `ImapFlowClass` and `parseImpl` are injectable
 * for tests; production code uses the default singleton engine exported below.
 */
export function createEmailEngine({ ImapFlowClass = ImapFlow, parseImpl = simpleParser, idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS } = {}) {
  const clients = new Map();
  const pending = new Map();

  function requireAccount(account, env = process.env) {
    if (!isPlainObject(account)) throw new Error('邮箱账户配置无效');
    const id = getAccountId(account);
    if (!account.host || !account.user) {
      throw new Error(`邮箱账户 "${id}" 缺少 host 或 user 配置`);
    }
    const resolved = resolveAccountSecrets(account, env);
    if (!resolved.password && !resolved.accessToken && !resolved.apiKey) {
      throw new Error(`邮箱账户 "${id}" 缺少 password / accessToken 凭据`);
    }
    return resolved;
  }

  function buildOptions(resolved, timeoutMs) {
    const auth = { user: String(resolved.user) };
    if (resolved.accessToken) auth.accessToken = resolved.accessToken;
    else if (resolved.password) auth.pass = resolved.password;
    else if (resolved.apiKey) auth.pass = resolved.apiKey;
    const options = {
      host: String(resolved.host),
      port: getPort(resolved),
      secure: resolved.secure !== false,
      auth,
      logger: false,
      disableAutoIdle: true,
      connectionTimeout: timeoutMs,
      greetingTimeout: Math.min(timeoutMs, 15000),
      socketTimeout: timeoutMs,
    };
    if (resolved.rejectUnauthorized === false || resolved.tls?.rejectUnauthorized === false) {
      options.tls = { ...(isPlainObject(resolved.tls) ? resolved.tls : {}), rejectUnauthorized: false };
    }
    return options;
  }

  function cacheKey(resolved) {
    const material = JSON.stringify([
      resolved.host, getPort(resolved), resolved.secure !== false, resolved.user,
      resolved.accessToken || resolved.password || resolved.apiKey,
      resolved.rejectUnauthorized === false,
    ]);
    return createHash('sha256').update(material).digest('hex');
  }

  function invalidate(key) {
    const entry = clients.get(key);
    if (entry) {
      clearTimeout(entry.timer);
      clients.delete(key);
    }
    return entry?.client || null;
  }

  async function dropClient(key) {
    const client = invalidate(key);
    if (client) await safeClose(client);
  }

  function armIdle(key, client) {
    const timer = setTimeout(() => { void dropClient(key); }, idleTimeoutMs);
    timer.unref?.();
    clients.set(key, { client, timer });
  }

  async function getClient(resolved, timeoutMs) {
    const key = cacheKey(resolved);
    const entry = clients.get(key);
    if (entry && entry.client?.usable !== false) {
      clearTimeout(entry.timer);
      armIdle(key, entry.client);
      return entry.client;
    }
    if (entry) await dropClient(key);

    let opening = pending.get(key);
    if (!opening) {
      const client = new ImapFlowClass(buildOptions(resolved, timeoutMs));
      if (typeof client.on === 'function') {
        client.on('close', () => {
          if (clients.get(key)?.client === client) invalidate(key);
        });
      }
      opening = withTimeout(client.connect(), timeoutMs, 'IMAP 连接')
        .then(() => client)
        .catch(async (err) => {
          await safeClose(client);
          throw err;
        });
      pending.set(key, opening);
      opening.then(
        () => { if (pending.get(key) === opening) pending.delete(key); },
        () => { if (pending.get(key) === opening) pending.delete(key); },
      );
    }
    const client = await opening;
    armIdle(key, client);
    return client;
  }

  async function withClient(account, opts, fn) {
    const resolved = requireAccount(account, opts.env || process.env);
    const timeoutMs = positiveInt(opts.timeoutMs ?? account.timeoutMs, DEFAULT_TIMEOUT_MS);
    let client;
    try {
      client = await withTimeout(getClient(resolved, timeoutMs), timeoutMs, 'IMAP 连接');
    } catch (err) {
      await dropClient(cacheKey(resolved));
      throw new Error(`邮箱 "${getAccountId(account)}" 连接失败: ${err?.message || String(err)}`);
    }
    try {
      return await fn(client, resolved);
    } catch (err) {
      // Drop the connection so the next call reconnects cleanly.
      await dropClient(cacheKey(resolved));
      throw err;
    }
  }

  async function withMailbox(client, mailbox, fn) {
    const lock = await client.getMailboxLock(mailbox);
    try {
      return await fn();
    } finally {
      lock?.release?.();
    }
  }

  function fetchMeta(account, resolved, mailbox, msg, sourceTruncated = false) {
    return {
      accountId: getAccountId(account),
      accountName: getAccountName(account),
      mailbox,
      uid: Number(msg.uid),
      flags: msg.flags,
      envelope: msg.envelope,
      internalDate: msg.internalDate,
      size: msg.size,
      sourceTruncated,
    };
  }

  async function parseSource(source, maxBytes) {
    if (!source) return {};
    const truncated = maxBytes > 0 && Buffer.isBuffer(source) && source.length >= maxBytes;
    try {
      const parsed = await parseImpl(source, {
        skipHtmlToText: true,
        skipTextToHtml: true,
        skipImageLinks: true,
      });
      return { parsed: parsed || {}, truncated };
    } catch {
      return { parsed: {}, truncated };
    }
  }

  async function fetchAndNormalize(client, uids, account, resolved, mailbox, opts = {}) {
    if (!uids.length) return [];
    const maxTextChars = opts.maxTextChars ?? MAX_LIST_TEXT_CHARS;
    const maxSnippetChars = opts.maxSnippetChars ?? MAX_SNIPPET_CHARS;
    const maxSourceBytes = opts.full ? MAX_FULL_SOURCE_BYTES : MAX_LIST_SOURCE_BYTES;
    const query = {
      uid: true,
      flags: true,
      envelope: true,
      internalDate: true,
      size: true,
      source: { maxLength: maxSourceBytes },
    };
    const results = [];
    for await (const msg of client.fetch(uids, query)) {
      const { parsed, truncated } = await parseSource(msg.source, maxSourceBytes);
      results.push(normalizeMessage(parsed, fetchMeta(account, resolved, mailbox, msg, truncated), {
        full: Boolean(opts.full),
        maxTextChars,
        maxSnippetChars,
      }));
    }
    return sortNewestFirst(results);
  }

  async function listMessages(account, opts = {}) {
    const limit = Math.min(MAX_LIMIT, positiveInt(opts.limit ?? account?.limit, getEmailConfig(opts.config).maxMessages));
    const mailbox = String(opts.mailbox || account?.mailbox || 'INBOX');
    const env = opts.env || process.env;
    const criteria = {};
    if (opts.unseenOnly) criteria.seen = false;
    if (opts.since) criteria.since = opts.since;
    if (!opts.unseenOnly && !opts.since) criteria.all = true;
    return withClient(account, opts, async (client, resolved) => withMailbox(client, mailbox, async () => {
      const found = await client.search(criteria, { uid: true });
      const uids = (Array.isArray(found) ? found : []).map(Number).filter((n) => Number.isInteger(n) && n > 0);
      const selected = uids.slice(-limit);
      return fetchAndNormalize(client, selected, account, resolved, mailbox, opts);
    }));
  }

  async function getMessage(account, uid, opts = {}) {
    const uidNum = Number(uid);
    if (!Number.isInteger(uidNum) || uidNum < 1) {
      throw new Error(`无效的邮件 UID: "${uid}"`);
    }
    const mailbox = String(opts.mailbox || account?.mailbox || 'INBOX');
    return withClient(account, opts, async (client, resolved) => withMailbox(client, mailbox, async () => {
      const msg = await client.fetchOne(uidNum, {
        uid: true,
        flags: true,
        envelope: true,
        internalDate: true,
        size: true,
        source: { maxLength: MAX_FULL_SOURCE_BYTES },
      });
      if (!msg || !msg.source) return null;
      const { parsed, truncated } = await parseSource(msg.source, MAX_FULL_SOURCE_BYTES);
      return normalizeMessage(parsed, fetchMeta(account, resolved, mailbox, msg, truncated), {
        full: true,
        maxTextChars: MAX_FULL_TEXT_CHARS,
      });
    }));
  }

  async function searchMessages(account, opts = {}) {
    const queryText = typeof opts.query === 'string' ? opts.query.trim() : '';
    if (!queryText) throw new Error('搜索关键词不能为空');
    const limit = Math.min(MAX_LIMIT, positiveInt(opts.limit ?? account?.limit, getEmailConfig(opts.config).maxMessages));
    const mailbox = String(opts.mailbox || account?.mailbox || 'INBOX');
    return withClient(account, opts, async (client, resolved) => withMailbox(client, mailbox, async () => {
      const found = await client.search({
        or: [{ subject: queryText }, { from: queryText }, { text: queryText }],
      }, { uid: true });
      const uids = (Array.isArray(found) ? found : []).map(Number).filter((n) => Number.isInteger(n) && n > 0);
      return fetchAndNormalize(client, uids.slice(-limit), account, resolved, mailbox, opts);
    }));
  }

  function resolveAccounts(accountsOrConfig) {
    return getEmailConfig(accountsOrConfig).accounts;
  }

  async function listAllMessages(accountsOrConfig, opts = {}) {
    const accounts = resolveAccounts(accountsOrConfig);
    const settled = await Promise.allSettled(accounts.map((account) => listMessages(account, opts)));
    const messages = [];
    const errors = [];
    settled.forEach((result, i) => {
      const id = getAccountId(accounts[i], i);
      if (result.status === 'fulfilled') messages.push(...result.value);
      else errors.push({ accountId: id, accountName: getAccountName(accounts[i], i), error: result.reason?.message || String(result.reason) });
    });
    return { messages: sortNewestFirst(messages), errors };
  }

  async function searchAllMessages(accountsOrConfig, opts = {}) {
    const accounts = resolveAccounts(accountsOrConfig);
    const settled = await Promise.allSettled(accounts.map((account) => searchMessages(account, opts)));
    const messages = [];
    const errors = [];
    settled.forEach((result, i) => {
      const id = getAccountId(accounts[i], i);
      if (result.status === 'fulfilled') messages.push(...result.value);
      else errors.push({ accountId: id, accountName: getAccountName(accounts[i], i), error: result.reason?.message || String(result.reason) });
    });
    return { messages: sortNewestFirst(messages), errors };
  }

  async function testAccount(account, env = process.env) {
    const timeoutMs = positiveInt(env?.SPA_EMAIL_TIMEOUT_MS, DEFAULT_TIMEOUT_MS);
    let resolved;
    try {
      resolved = requireAccount(account, env);
    } catch (err) {
      return { ok: false, message: err?.message || String(err) };
    }
    const effectiveTimeout = positiveInt(account?.timeoutMs, timeoutMs);
    const client = new ImapFlowClass({
      ...buildOptions(resolved, effectiveTimeout),
      verifyOnly: false,
    });
    try {
      await withTimeout(client.connect(), effectiveTimeout, 'IMAP 连接');
      const mailbox = String(account.mailbox || 'INBOX');
      await withTimeout(withMailbox(client, mailbox, async () => true), effectiveTimeout, `选择邮箱 "${mailbox}"`);
      let mailboxes;
      try {
        const list = await client.list();
        if (Array.isArray(list)) mailboxes = list.map((m) => m.path || m.name).filter(Boolean);
      } catch { /* listing mailboxes is optional */ }
      return {
        ok: true,
        message: `连接成功（${resolved.host}:${getPort(resolved)}, 邮箱 ${mailbox}）`,
        ...(mailboxes ? { mailboxes } : {}),
      };
    } catch (err) {
      return { ok: false, message: err?.message || String(err) };
    } finally {
      await safeClose(client);
    }
  }

  async function closeAll() {
    const keys = [...clients.keys(), ...pending.keys()];
    await Promise.all(keys.map((key) => dropClient(key)));
  }

  return {
    listMessages,
    getMessage,
    searchMessages,
    listAllMessages,
    searchAllMessages,
    testAccount,
    closeAll,
  };
}

const defaultEngine = createEmailEngine();

export const listMessages = (...args) => defaultEngine.listMessages(...args);
export const getMessage = (...args) => defaultEngine.getMessage(...args);
export const searchMessages = (...args) => defaultEngine.searchMessages(...args);
export const listAllMessages = (...args) => defaultEngine.listAllMessages(...args);
export const searchAllMessages = (...args) => defaultEngine.searchAllMessages(...args);
export const testAccount = (...args) => defaultEngine.testAccount(...args);
export const closeAll = () => defaultEngine.closeAll();
