import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { productionDependencyPaths, stageAppPayload } from '../scripts/build-app.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

test('productionDependencyPaths keeps top-level production packages only', () => {
  const lock = {
    packages: {
      '': { name: 'root' },
      'node_modules/foo': { version: '1.0.0' },
      'node_modules/@scope/bar': { version: '2.0.0' },
      'node_modules/devtool': { version: '1.0.0', dev: true },
      'node_modules/optional-tool': { version: '1.0.0', optional: true },
      'node_modules/foo/node_modules/nested': { version: '1.1.0' }
    }
  };
  assert.deepEqual(productionDependencyPaths(lock), ['node_modules/@scope/bar', 'node_modules/foo']);
});

test('stageAppPayload copies runtime files and production dependencies into Resources/app', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'spa-app-bundle-'));
  try {
    write(path.join(root, 'package.json'), JSON.stringify({ name: 'spa-test', version: '1.2.3', type: 'module' }));
    write(path.join(root, 'LICENSE'), 'MIT\n');
    write(path.join(root, 'desktop', 'main.cjs'), "// main\n");
    write(path.join(root, 'desktop', 'preload.cjs'), "// preload\n");
    write(path.join(root, 'src', 'cli.js'), "// cli\n");
    write(path.join(root, 'native', 'macos', 'SPAComputer.swift'), "// helper\n");
    write(path.join(root, 'node_modules', 'foo', 'package.json'), JSON.stringify({ name: 'foo', version: '1.0.0' }));
    write(path.join(root, 'node_modules', '@scope', 'bar', 'package.json'), JSON.stringify({ name: '@scope/bar', version: '2.0.0' }));
    write(path.join(root, 'node_modules', 'devtool', 'package.json'), JSON.stringify({ name: 'devtool', version: '1.0.0' }));
    write(path.join(root, 'package-lock.json'), JSON.stringify({
      lockfileVersion: 3,
      packages: {
        '': { name: 'spa-test' },
        'node_modules/foo': { version: '1.0.0' },
        'node_modules/@scope/bar': { version: '2.0.0' },
        'node_modules/devtool': { version: '1.0.0', dev: true }
      }
    }));

    const resourcesDir = path.join(root, 'dist', 'SPA.app', 'Contents', 'Resources');
    const staged = stageAppPayload({ root, resourcesDir });
    const appDir = path.join(resourcesDir, 'app');

    assert.equal(staged.appDir, appDir);
    assert.deepEqual(staged.dependencies, ['node_modules/@scope/bar', 'node_modules/foo']);
    assert.equal(JSON.parse(fs.readFileSync(path.join(appDir, 'package.json'), 'utf8')).main, 'desktop/main.cjs');
    assert.ok(fs.existsSync(path.join(appDir, 'desktop', 'main.cjs')));
    assert.ok(fs.existsSync(path.join(appDir, 'src', 'cli.js')));
    assert.ok(fs.existsSync(path.join(appDir, 'native', 'macos', 'SPAComputer.swift')));
    assert.ok(fs.existsSync(path.join(appDir, 'LICENSE')));
    assert.ok(fs.existsSync(path.join(appDir, 'node_modules', 'foo', 'package.json')));
    assert.ok(fs.existsSync(path.join(appDir, 'node_modules', '@scope', 'bar', 'package.json')));
    assert.ok(!fs.existsSync(path.join(appDir, 'node_modules', 'devtool')));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('build:app script is registered and the launcher clears ELECTRON_RUN_AS_NODE', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.scripts['build:app'], 'node scripts/build-app.mjs');
  const source = fs.readFileSync(path.join(ROOT, 'scripts', 'build-app.mjs'), 'utf8');
  assert.match(source, /unset ELECTRON_RUN_AS_NODE/);
  assert.match(source, /desktop\/main\.cjs/);
  assert.match(source, /com\.spa\.desktop/);
});
