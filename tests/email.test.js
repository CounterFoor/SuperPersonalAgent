import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  defaultEmailConfig,
  getEmailConfig,
  resolveSecret,
  resolveAccountSecrets,
  maskSecret,
  listAccounts,
  createEmailEngine,
  listMessages,
  getMessage,
  searchMessages,
  listAllMessages,
  searchAllMessages,
  testAccount,
  closeAll,
} from '../src/email/index.js';
import { createEmailTools } from '../src/tools/email.js';
import { ToolRegistry } from '../src/tools/index.js';

const STORES = new Map();
const INSTANCES = [];

function rawMime({ subject, from, to, date, text, attachment = false, messageId = 'msg' }) {
  const encSubject = `=?UTF-8?B?${Buffer.from(subject, 'utf8').toString('base64')}?=`;
  const headers = [
    `From: ${from}`,
    `To: ${to}`,
    `Subject: ${encSubject}`,
    `Date: ${new Date(date).toUTCString()}`,
    `Message-ID: <${messageId}@example.com>`,
    'MIME-Version: 1.0',
  ];
  if (attachment) {
    const b = 'SPA_BOUNDARY';
    headers.push(`Content-Type: multipart/mixed; boundary="${b}"`);
    return [
      headers.join('\r\n'), '',
      `--${b}`,
      'Content-Type: text/plain; charset=utf-8',
      'Content-Transfer-Encoding: base64', '',
      Buffer.from(text, 'utf8').toString('base64'),
      `--${b}`,
      'Content-Type: application/pdf; name="report.pdf"',
      'Content-Disposition: attachment; filename="report.pdf"',
      'Content-Transfer-Encoding: base64', '',
      Buffer.from('%PDF-1.4').toString('base64'),
      `--${b}--`, '',
    ].join('\r\n');
  }
  headers.push('Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: base64');
  return `${headers.join('\r\n')}\r\n\r\n${Buffer.from(text, 'utf8').toString('base64')}\r\n`;
}

class MockImapFlow extends EventEmitter {
  constructor(options) {
    super();
    this.options = options;
    this.connected = false;
    this.usable = false;
    this.mailbox = null;
    this.store = STORES.get(`${options.host}:${options.auth.user}`);
    if (!this.store) throw new Error(`Unexpected IMAP target ${options.host}:${options.auth.user}`);
    INSTANCES.push(this);
  }

  async connect() {
    if (this.store.failConnect) throw new Error('认证失败（密码错误）');
    this.connected = true;
    this.usable = true;
  }

  async getMailboxLock(mailbox) {
    this.mailbox = mailbox;
    return { release: () => { this.mailbox = null; } };
  }

  async search(criteria) {
    this.store.lastSearch = criteria;
    if (this.store.failSearch) throw new Error('SEARCH 命令失败');
    let items = this.store.messages.filter((m) => m.mailbox === this.mailbox);
    if (criteria.seen === false) items = items.filter((m) => !m.flags.includes('\\Seen'));
    if (criteria.since) {
      const since = new Date(criteria.since);
      items = items.filter((m) => new Date(m.date) >= since);
    }
    if (criteria.or) {
      const q = criteria.or[0].subject.toLowerCase();
      items = items.filter((m) => `${m.subject} ${m.body || ''}`.toLowerCase().includes(q));
    }
    return items.map((m) => m.uid).sort((a, b) => a - b);
  }

  _asFetchMessage(m) {
    return {
      seq: m.uid,
      uid: m.uid,
      flags: new Set(m.flags),
      source: Buffer.from(m.raw),
      envelope: { subject: m.subject, date: new Date(m.date) },
      internalDate: new Date(m.date),
      size: Buffer.byteLength(m.raw),
    };
  }

  async *fetch(uids, query) {
    this.store.lastFetchQuery = query;
    for (const uid of uids) {
      const m = this.store.messages.find((x) => x.uid === uid && x.mailbox === this.mailbox);
      if (m) yield this._asFetchMessage(m);
    }
  }

  async fetchOne(uid, query) {
    this.store.lastFetchQuery = query;
    const m = this.store.messages.find((x) => x.uid === uid && x.mailbox === this.mailbox);
    return m ? this._asFetchMessage(m) : false;
  }

  async list() {
    return this.store.mailboxes || [{ path: 'INBOX' }, { path: 'Archive' }];
  }

  async logout() {
    this.usable = false;
    this.connected = false;
    this.emit('close');
  }

  async close() {
    this.usable = false;
    this.emit('close');
  }
}

function setupStores() {
  STORES.clear();
  INSTANCES.length = 0;
  STORES.set('imap.gmail.com:alice@gmail.com', {
    messages: [
      {
        uid: 11, mailbox: 'INBOX', flags: ['\\Seen'], date: '2026-01-10T10:00:00Z', subject: '周报', body: '本周进展：完成邮件引擎',
        raw: rawMime({
          subject: '周报', from: 'Bob <bob@example.com>', to: 'alice@gmail.com',
          date: '2026-01-10T10:00:00Z', text: '本周进展：完成邮件引擎', attachment: true, messageId: 'g11',
        }),
      },
      {
        uid: 12, mailbox: 'INBOX', flags: [], date: '2026-01-12T10:00:00Z', subject: '发票通知', body: '您的发票已开具，金额 100 元。',
        raw: rawMime({
          subject: '发票通知', from: 'billing@example.com', to: 'alice@gmail.com',
          date: '2026-01-12T10:00:00Z', text: '您的发票已开具，金额 100 元。', messageId: 'g12',
        }),
      },
    ],
  });
  STORES.set('imap.qq.com:12345@qq.com', {
    messages: [
      {
        uid: 5, mailbox: 'INBOX', flags: ['\\Flagged'], date: '2026-01-15T10:00:00Z', subject: '服务器告警', body: 'CPU 使用率过高。',
        raw: rawMime({
          subject: '服务器告警', from: 'ops@qq.com', to: '12345@qq.com',
          date: '2026-01-15T10:00:00Z', text: 'CPU 使用率过高。', messageId: 'q5',
        }),
      },
    ],
  });
}

const ENV = { ALICE_PASS: 'super-secret-gmail-app-password', QQ_PASS: 'qq-auth-code-1234' };
const CONFIG = {
  email: {
    maxMessages: 50,
    timeoutMs: 5000,
    accounts: [
      {
        id: 'gmail', name: 'Gmail 主号', host: 'imap.gmail.com', port: 993, secure: true,
        user: 'alice@gmail.com', password: 'env:ALICE_PASS', mailbox: 'INBOX',
      },
      {
        id: 'qq', name: 'QQ 邮箱', host: 'imap.qq.com', port: 993, secure: true,
        user: '12345@qq.com', password: '${QQ_PASS}', mailbox: 'INBOX', limit: 10,
      },
    ],
  },
};

function makeEngine() {
  return createEmailEngine({ ImapFlowClass: MockImapFlow, idleTimeoutMs: 30000 });
}

test('defaultEmailConfig, secret resolution and masking', () => {
  assert.deepEqual(defaultEmailConfig(), { accounts: [], maxMessages: 50, timeoutMs: 30000 });
  assert.equal(resolveSecret('env:ALICE_PASS', ENV), ENV.ALICE_PASS);
  assert.equal(resolveSecret('${QQ_PASS}', ENV), ENV.QQ_PASS);
  assert.equal(resolveSecret('literal-pass', ENV), 'literal-pass');
  assert.equal(resolveSecret('', ENV), '');
  assert.equal(resolveSecret('env:MISSING', ENV), '');

  const resolved = resolveAccountSecrets(CONFIG.email.accounts[0], ENV);
  assert.equal(resolved.password, ENV.ALICE_PASS);
  assert.notEqual(CONFIG.email.accounts[0].password, ENV.ALICE_PASS);
  assert.equal(maskSecret('env:ALICE_PASS', ENV), 'env:ALICE_PASS');
  assert.equal(maskSecret('${QQ_PASS}', ENV), 'env:QQ_PASS');
  assert.equal(maskSecret('literal-pass', ENV), '***');

  const accounts = listAccounts(CONFIG, ENV);
  assert.equal(accounts.length, 2);
  assert.deepEqual(accounts[0], {
    id: 'gmail', name: 'Gmail 主号', host: 'imap.gmail.com', port: 993, secure: true,
    user: 'alice@gmail.com', mailbox: 'INBOX', configured: true, hasPassword: true,
  });
  assert.equal(accounts[1].hasPassword, true);
  assert.equal(JSON.stringify(accounts).includes(ENV.ALICE_PASS), false);
  assert.equal(JSON.stringify(accounts).includes(ENV.QQ_PASS), false);

  const unconfigured = listAccounts({ accounts: [{ id: 'x', host: 'imap.example.com', user: 'u', password: 'env:MISSING' }] }, ENV);
  assert.equal(unconfigured[0].configured, false);
  assert.equal(unconfigured[0].hasPassword, false);
  assert.equal(getEmailConfig(CONFIG).maxMessages, 50);
});

test('multi-account listMessages normalization, newest first and error isolation', async () => {
  setupStores();
  const engine = makeEngine();
  const result = await engine.listAllMessages(CONFIG, { env: ENV });
  assert.deepEqual(result.errors, []);
  assert.equal(result.messages.length, 3);
  assert.deepEqual(result.messages.map((m) => [m.accountId, m.uid]), [['qq', 5], ['gmail', 12], ['gmail', 11]]);
  const first = result.messages[0];
  assert.equal(first.subject, '服务器告警');
  assert.equal(first.accountName, 'QQ 邮箱');
  assert.equal(first.mailbox, 'INBOX');
  assert.equal(first.from, 'ops@qq.com');
  assert.equal(first.date, '2026-01-15T10:00:00.000Z');
  assert.deepEqual(first.flags, ['\\Flagged']);
  assert.equal(first.hasAttachments, false);
  assert.ok(first.snippet.includes('CPU'));
  assert.equal(first.text.includes('CPU'), true);

  const withAttachment = result.messages.find((m) => m.uid === 11);
  assert.equal(withAttachment.hasAttachments, true);
  assert.deepEqual(withAttachment.attachments, [{ filename: 'report.pdf', contentType: 'application/pdf', size: 8 }]);
  assert.equal(withAttachment.flags[0], '\\Seen');

  const badConfig = { accounts: [...CONFIG.email.accounts, { id: 'broken', host: 'imap.down.local', user: 'nobody', password: 'env:ALICE_PASS' }] };
  const partial = await engine.listAllMessages(badConfig, { env: ENV });
  assert.equal(partial.messages.length, 3);
  assert.equal(partial.errors.length, 1);
  assert.equal(partial.errors[0].accountId, 'broken');
  assert.match(partial.errors[0].error, /连接失败/);
  await engine.closeAll();
});

test('getMessage, searchMessages, testAccount, closeAll and client caching', async () => {
  setupStores();
  const engine = makeEngine();
  const account = CONFIG.email.accounts[0];
  const msg = await engine.getMessage(account, 11, { env: ENV });
  assert.equal(msg.uid, 11);
  assert.equal(msg.accountId, 'gmail');
  assert.equal(msg.subject, '周报');
  assert.equal(msg.messageId, '<g11@example.com>');
  assert.equal(msg.headers.subject.includes('周报'), true);
  assert.equal(msg.hasAttachments, true);
  assert.equal(msg.text.includes('完成邮件引擎'), true);
  assert.equal(await engine.getMessage(account, 9999, { env: ENV }), null);

  const hits = await engine.searchMessages(account, { query: '发票', limit: 10, env: ENV });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].uid, 12);
  assert.deepEqual(STORES.get('imap.gmail.com:alice@gmail.com').lastSearch.or.map((x) => Object.keys(x)[0]), ['subject', 'from', 'text']);
  const allHits = await engine.searchAllMessages(CONFIG, { query: '告警', env: ENV });
  assert.deepEqual(allHits.errors, []);
  assert.equal(allHits.messages.length, 1);
  assert.equal(allHits.messages[0].accountId, 'qq');

  const unseen = await engine.listMessages(account, { unseenOnly: true, env: ENV });
  assert.deepEqual(unseen.map((m) => m.uid), [12]);
  const since = await engine.listMessages(account, { since: '2026-01-11', env: ENV });
  assert.deepEqual(since.map((m) => m.uid), [12]);

  const ok = await engine.testAccount(account, ENV);
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.mailboxes, ['INBOX', 'Archive']);
  const bad = await engine.testAccount({ ...account, password: 'env:WRONG' }, ENV);
  assert.equal(bad.ok, false);
  const invalid = await engine.testAccount({ id: 'empty', host: 'imap.example.com', user: 'u' }, ENV);
  assert.equal(invalid.ok, false);

  // Reuse cached client for the same account (no duplicate connections).
  await engine.listMessages(account, { env: ENV });
  await engine.listMessages(account, { env: ENV });
  const gmailClients = INSTANCES.filter((c) => c.options.host === 'imap.gmail.com' && c.usable);
  assert.equal(gmailClients.length, 1);
  await engine.closeAll();
  assert.equal(INSTANCES.filter((c) => c.usable).length, 0);
});

test('createEmailTools definitions and read-only execution', async () => {
  setupStores();
  const engine = makeEngine();
  const tools = createEmailTools({ config: CONFIG, env: ENV, engine });
  assert.deepEqual(tools.map((t) => t.name), ['email_accounts', 'email_list', 'email_read', 'email_search']);
  assert.equal(tools.every((t) => t.risk === 'read'), true);
  assert.equal(tools.every((t) => t.parallelSafe === true), true);
  assert.equal(tools.every((t) => typeof t.handler === 'function'), true);

  const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
  const registry = new ToolRegistry({ config: { tools: { approval: 'ask' } } });
  registry.registerMany(tools);
  const accountsRes = await registry.execute('email_accounts', {});
  assert.equal(accountsRes.ok, true);
  const accounts = JSON.parse(accountsRes.output);
  assert.equal(accounts.accounts.length, 2);
  assert.equal(accountsRes.output.includes(ENV.ALICE_PASS), false);

  const listRes = await registry.execute('email_list', { limit: 10 });
  assert.equal(listRes.ok, true);
  const list = JSON.parse(listRes.output);
  assert.equal(list.messages.length, 3);
  assert.equal(list.messages[0].accountId, 'qq');
  assert.ok(list.messages.every((m) => m.uid && m.accountId));
  assert.equal('text' in list.messages[0], false);

  const readRes = await registry.execute('email_read', { accountId: 'gmail', uid: 11 });
  assert.equal(readRes.ok, true);
  const read = JSON.parse(readRes.output);
  assert.equal(read.message.uid, 11);
  assert.equal(read.message.accountId, 'gmail');
  assert.equal(read.message.headers.subject.includes('周报'), true);
  assert.equal(readRes.output.includes(ENV.ALICE_PASS), false);

  const searchRes = await registry.execute('email_search', { query: '告警' });
  assert.equal(searchRes.ok, true);
  const search = JSON.parse(searchRes.output);
  assert.equal(search.messages.length, 1);
  assert.equal(search.messages[0].accountId, 'qq');

  const unknown = await registry.execute('email_read', { accountId: 'nope', uid: 1 });
  assert.equal(unknown.ok, false);
  assert.match(unknown.error, /未找到邮箱账户/);
  await engine.closeAll();
});

test('default exported functions are wired to the default engine', () => {
  assert.equal(typeof listMessages, 'function');
  assert.equal(typeof getMessage, 'function');
  assert.equal(typeof searchMessages, 'function');
  assert.equal(typeof listAllMessages, 'function');
  assert.equal(typeof searchAllMessages, 'function');
  assert.equal(typeof testAccount, 'function');
  assert.equal(typeof closeAll, 'function');
});
