// Hermetic stdio MCP server fixture for tests/mcp.test.js (zero dependencies).
import fs from 'node:fs';

const LOG_PATH = process.env.FAKE_MCP_LOG || '';
const PAGED = process.env.FAKE_MCP_PAGED === '1';
const PROTOCOL_VERSION = process.env.FAKE_MCP_PROTOCOL_VERSION || '2024-11-05';
const SLOW_CALL = process.env.FAKE_MCP_SLOW_CALL === '1';
const CRASH_ON_ECHO = process.env.FAKE_MCP_CRASH_ON_ECHO === '1';

const TOOLS = [
  {
    name: 'echo',
    description: 'Echo the given text',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string' }, mode: { type: 'string' } },
      required: ['text'],
    },
  },
  {
    name: 'fail',
    description: 'Always returns an isError result',
    inputSchema: { type: 'object', properties: {} },
  },
];

let buffer = '';
let nextServerId = 1;
const pendingServerRequests = new Map();

function write(payload) {
  process.stdout.write(JSON.stringify(payload) + '\n');
}

function logLine(line) {
  if (!LOG_PATH) return;
  try {
    fs.appendFileSync(LOG_PATH, line + '\n', 'utf8');
  } catch {
    // Logging is best-effort.
  }
}

function sendServerRequest(method, params = {}) {
  const id = `srv-${nextServerId++}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingServerRequests.delete(id);
      reject(new Error(`No client reply for "${method}"`));
    }, 3000);
    pendingServerRequests.set(id, { resolve, reject, timer });
    write({ jsonrpc: '2.0', id, method, params });
  });
}

async function handleMessage(msg) {
  if (!msg || typeof msg !== 'object') return;

  // Responses to requests initiated by this server.
  if (msg.id !== undefined && msg.id !== null && !('method' in msg)) {
    const entry = pendingServerRequests.get(msg.id);
    if (entry) {
      pendingServerRequests.delete(msg.id);
      clearTimeout(entry.timer);
      if (Object.prototype.hasOwnProperty.call(msg, 'error')) {
        const err = new Error(msg.error?.message || 'RPC error');
        err.code = msg.error?.code;
        entry.reject(err);
      } else entry.resolve(msg.result);
    }
    return;
  }

  // Notifications (no id) are intentionally silent.
  if (msg.id === undefined || msg.id === null) return;

  const respond = (result) => write({ jsonrpc: '2.0', id: msg.id, result });
  const respondError = (code, message) => write({ jsonrpc: '2.0', id: msg.id, error: { code, message } });

  switch (msg.method) {
    case 'initialize':
      respond({
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: 'fake-mcp-server', version: '0.1.0' },
      });
      return;

    case 'ping':
      respond({});
      return;

    case 'tools/list': {
      const cursor = msg.params?.cursor;
      if (!PAGED) {
        respond({ tools: TOOLS });
        return;
      }
      const index = Number(cursor || 0);
      if (!Number.isFinite(index) || index < 0 || index >= TOOLS.length) {
        respondError(-32602, `Invalid cursor: ${cursor}`);
        return;
      }
      const next = index + 1;
      respond({
        tools: [TOOLS[index]],
        ...(next < TOOLS.length ? { nextCursor: String(next) } : {}),
      });
      return;
    }

    case 'tools/call': {
      const name = msg.params?.name;
      const args = msg.params?.arguments || {};
      if (name === 'probe_ping') {
        try {
          const reply = await sendServerRequest('ping');
          respond({ content: [{ type: 'text', text: `ping reply: ${JSON.stringify(reply)}` }], isError: false });
        } catch (err) {
          respondError(-32000, err.message);
        }
        return;
      }
      if (name === 'probe_unknown') {
        try {
          await sendServerRequest('custom/unknown');
          respond({ content: [{ type: 'text', text: 'unexpected success' }], isError: false });
        } catch (err) {
          respond({ content: [{ type: 'text', text: `unknown error code: ${err.code ?? 'none'}` }], isError: false });
        }
        return;
      }
      if (CRASH_ON_ECHO && name === 'echo') {
        process.stderr.write('fake-mcp-server: fatal crash marker\n');
        process.exit(1);
      }
      if (SLOW_CALL && name === 'echo') {
        await new Promise((resolve) => setTimeout(resolve, 5000));
      }
      if (name === 'echo') {
        if (args.mode === 'mixed') {
          respond({
            content: [
              { type: 'text', text: 'first text' },
              { type: 'image', mimeType: 'image/png', data: 'AAAAAAAA' },
              { type: 'resource', resource: { uri: 'file:///demo.txt', text: 'resource body' } },
              { type: 'text', text: 'second text' },
            ],
            isError: false,
          });
        } else {
          respond({ content: [{ type: 'text', text: String(args.text ?? '') }], isError: false });
        }
        return;
      }
      if (name === 'fail') {
        respond({ content: [{ type: 'text', text: 'intentional failure' }], isError: true });
        return;
      }
      respondError(-32602, `Unknown tool: ${name}`);
      return;
    }

    default:
      respondError(-32601, `Method not found: ${msg.method}`);
  }
}

process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += String(chunk);
  let idx;
  while ((idx = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, idx).replace(/\r$/, '');
    buffer = buffer.slice(idx + 1);
    if (!line.trim()) continue;
    logLine(line);
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    void handleMessage(msg);
  }
});
process.stdin.on('end', () => {
  const rest = buffer.trim().replace(/\r$/, '');
  if (rest) {
    logLine(rest);
    try {
      void handleMessage(JSON.parse(rest));
    } catch {
      // Ignore malformed trailing line.
    }
  }
  process.exit(0);
});
process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));
