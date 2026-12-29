/**
 * Device whitelist + key path helpers for remote access.
 */
import fs from 'node:fs';
import path from 'node:path';
import { resolveHome } from '../config.js';
import { publicKeyFromB64, RemoteError } from './crypto.js';

function homeOf(config) {
  return config?.home || resolveHome();
}

export function resolveHostKeyPath(config, override) {
  if (typeof override === 'string' && override.trim()) return path.resolve(override);
  const configured = config?.remote?.hostKeyPath;
  if (typeof configured === 'string' && configured.trim()) return path.resolve(configured);
  return path.join(homeOf(config), 'data', 'remote-host-key.pem');
}

export function resolveDevicesPath(config, override) {
  if (typeof override === 'string' && override.trim()) return path.resolve(override);
  const configured = config?.remote?.devicesPath;
  if (typeof configured === 'string' && configured.trim()) return path.resolve(configured);
  return path.join(homeOf(config), 'data', 'remote-devices.json');
}

/** Read device public keys from the JSON file. Corrupt/missing file = empty (fail closed). */
export function readDevicesFile(file) {
  if (!file || !fs.existsSync(file)) return [];
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return [];
  }
  const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.devices) ? parsed.devices : []);
  return list.filter((x) => typeof x === 'string' && x.length > 0 && x.length <= 256);
}

/** Union of config.remote.devices and the persisted device file. */
export function loadAuthorizedDevices({ config, devicesPath } = {}) {
  const configured = Array.isArray(config?.remote?.devices)
    ? config.remote.devices.filter((x) => typeof x === 'string' && x.length > 0 && x.length <= 256)
    : [];
  const file = devicesPath ? path.resolve(devicesPath) : resolveDevicesPath(config);
  const fromFile = readDevicesFile(file);
  return Array.from(new Set([...configured, ...fromFile]));
}

/**
 * Persist a newly paired device public key (SPKI DER base64url). Writes the file
 * atomically with mode 0600. Returns { added, devices }.
 */
export function saveAuthorizedDevice(publicKey, { config, devicesPath } = {}) {
  if (typeof publicKey !== 'string' || !publicKey || publicKey.length > 256) {
    throw new RemoteError('BAD_KEY', 'invalid device public key');
  }
  try { publicKeyFromB64(publicKey, 'device public key'); } catch {
    throw new RemoteError('BAD_KEY', 'device public key must be EC P-256 SPKI DER base64url');
  }
  const file = devicesPath ? path.resolve(devicesPath) : resolveDevicesPath(config);
  const existing = loadAuthorizedDevices({ config, devicesPath: file });
  if (existing.includes(publicKey)) return { added: false, devices: existing };
  const next = [...existing, publicKey];
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const payload = `${JSON.stringify({ v: 1, devices: next }, null, 2)}\n`;
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, payload, { encoding: 'utf8', mode: 0o600 });
  if (process.platform !== 'win32') {
    try { fs.chmodSync(tmp, 0o600); } catch { /* best effort */ }
  }
  fs.renameSync(tmp, file);
  if (process.platform !== 'win32') {
    try { fs.chmodSync(file, 0o600); } catch { /* best effort */ }
  }
  return { added: true, devices: next };
}
