import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { stageWindowsRuntime } from '../src-tauri/copy-dlls.cjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'goodsay-runtime-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stage = join(root, 'staged');
  const artifacts = join(root, 'custom-target', 'x86_64-pc-windows-msvc', 'release');
  const redist = join(root, 'redist');
  const crt = join(redist, 'x64', 'Microsoft.VC143.CRT');
  for (const dir of [stage, artifacts, crt]) mkdirSync(dir, { recursive: true });
  for (const name of ['transcribe.dll', 'ggml.dll', 'ggml-base.dll', 'ggml-cpu-x64.dll', 'ggml-vulkan.dll']) {
    writeFileSync(join(stage, name), name);
  }
  writeFileSync(join(artifacts, 'DirectML.dll'), 'current DirectML');
  const libraries = ['msvcp140.dll', 'msvcp140_1.dll', 'vcruntime140.dll', 'vcruntime140_1.dll'];
  for (const name of libraries) writeFileSync(join(crt, name), name);
  return { stage, artifacts, redist, crt, libraries };
}

test('stages current artifact and MSVC DLLs beside transcribe', t => {
  const { stage, artifacts, redist, libraries } = fixture(t);
  writeFileSync(join(stage, 'DirectML.dll'), 'stale DirectML');
  stageWindowsRuntime(stage, artifacts, redist);
  assert.equal(readFileSync(join(stage, 'DirectML.dll'), 'utf8'), 'current DirectML');
  for (const name of libraries) assert.equal(readFileSync(join(stage, name), 'utf8'), name);
  assert.equal(readFileSync(join(stage, 'transcribe.dll'), 'utf8'), 'transcribe.dll');
});

test('missing runtime fails before copying any supplementary DLL', t => {
  const { stage, artifacts, redist, crt } = fixture(t);
  rmSync(join(crt, 'vcruntime140_1.dll'));
  assert.throws(() => stageWindowsRuntime(stage, artifacts, redist), /vcruntime140_1.dll/);
  assert.equal(existsSync(join(stage, 'DirectML.dll')), false);
  rmSync(join(artifacts, 'DirectML.dll'));
  assert.throws(() => stageWindowsRuntime(stage, artifacts, redist), /DirectML.dll/);
});

test('CPU lane permits absent Vulkan, but never an absent CPU backend', t => {
  const { stage, artifacts, redist } = fixture(t);
  rmSync(join(stage, 'ggml-vulkan.dll'));
  assert.throws(() => stageWindowsRuntime(stage, artifacts, redist), /ggml-vulkan.dll/);
  stageWindowsRuntime(stage, artifacts, redist, true);
  rmSync(join(stage, 'ggml-cpu-x64.dll'));
  assert.throws(() => stageWindowsRuntime(stage, artifacts, redist, true), /CPU backend/);
});
