// Hermetic stdio MCP fixture for stdout-flood and stderr-leak hardening tests.
const FLOOD_ON_CALL = process.env.MCP_FLOOD_ON_CALL === '1';
const SECRET_STDERR_ON_INIT = process.env.MCP_SECRET_STDERR_ON_INIT === '1';
const SECRET_STDERR_ON_CALL = process.env.MCP_SECRET_STDERR_ON_CALL === '1';
const LONG_STDERR = process.env.MCP_LONG_STDERR === '1';
const FAKE_SECRET = 'sk-live-secret-ABCDEF123456';

const TOOLS = [
  { name: 'flood', description: 'Provoke a stdout flood or stderr leak', inputSchema: { type: 'object', properties: {} } },
];

let buffer = '';
let flooding = false;

function write(payload) {
  process.stdout.write(JSON.stringify(payload) + '\n');
}

function leakSecretStderr() {
  if (LONG_STDERR) process.stderr.write('X'.repeat(3000) + '\n');
  process.stderr.write(
    `MCP fatal error: Authorization: Bearer ${FAKE_SECRET} api_key=super-secret-9988 token=tok-777888\n`,
  );
}

function floodStdout() {
  if (flooding) return;
  flooding = true;
  const chunk = 'A'.repeat(64 * 1024);
  let count = 0;
  const step = () => {
    if (count++ >= 160) {
      process.exit(0);
      return;
    }
    try {
      if (!process.stdout.write(chunk)) process.stdout.once('drain', step);
      else setImmediate(step);
    } catch {
      process.exit(0);
    }
  };
  step();
}

function handleMessage(msg) {
  if (!msg || typeof msg !== 'object' || msg.id === undefined || msg.id === null) return;
  const respond = (result) => write({ jsonrpc: '2.0', id: msg.id, result });
  switch (msg.method) {
    case 'initialize':
      if (SECRET_STDERR_ON_INIT) {
        leakSecretStderr();
        process.exit(1);
      }
      respond({
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'flood-mcp-server', version: '0.1.0' },
      });
      return;
    case 'tools/list':
      respond({ tools: TOOLS });
      return;
    case 'tools/call':
      if (SECRET_STDERR_ON_CALL) {
        leakSecretStderr();
        process.exit(1);
      }
      if (FLOOD_ON_CALL) {
        floodStdout();
        return;
      }
      respond({ content: [{ type: 'text', text: 'ok' }], isError: false });
      return;
    default:
      write({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } });
  }
}

process.stdout.on('error', () => process.exit(0));
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += String(chunk);
  let idx;
  while ((idx = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, idx).replace(/\r$/, '');
    buffer = buffer.slice(idx + 1);
    if (!line.trim()) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    handleMessage(msg);
  }
});
process.stdin.on('end', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));
