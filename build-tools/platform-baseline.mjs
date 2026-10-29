import { spawn, execFileSync } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const mode = process.argv[2] || 'check';
const cpu = process.argv.includes('--cpu');
const windowsTarget = 'x86_64-pc-windows-msvc';
if (!['check', 'release', 'bundle'].includes(mode) || process.argv.slice(3).some(arg => arg !== '--cpu')) {
  throw new Error('Usage: npm run baseline -- check|release|bundle [--cpu]');
}
if (!['darwin', 'win32'].includes(process.platform)) throw new Error('Use a native macOS or Windows build machine.');
if (cpu && process.platform !== 'win32') throw new Error('--cpu is a Windows baseline lane only.');
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const output = join(root, 'build-reports', `${stamp}-${process.platform}-${mode}`);
mkdirSync(output, { recursive: true });
const env = { ...process.env };
// The shipping Windows config still enables Vulkan. The explicit CPU CI lane
// verifies a base build without requiring Vulkan SDK; GPU validation is separate.
if (cpu) env.TRANSCRIBE_CMAKE_ARGS = `${env.TRANSCRIBE_CMAKE_ARGS || ''} -DTRANSCRIBE_VULKAN=OFF`.trim();
function inspect(command, args) {
  try { return execFileSync(command, args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim(); }
  catch { return 'unavailable'; }
}
const report = {
  started_at: new Date().toISOString(), mode, lane: cpu ? 'windows-cpu-baseline' : 'native-default',
  platform: process.platform, arch: process.arch, os: os.release(), memory_bytes: os.totalmem(),
  node: process.version, rust: inspect('rustc', ['--version']), cargo: inspect('cargo', ['--version']),
  cmake: inspect('cmake', ['--version']).split('\n')[0],
  source: { commit: inspect('git', ['rev-parse', 'HEAD']), branch: inspect('git', ['branch', '--show-current']),
    worktree_clean: inspect('git', ['status', '--porcelain']) === '' },
  steps: [], result: 'running', scope: 'Build only; does not prove audio, model performance, installation or GPU availability.',
};
async function run(label, command, args, cwd = root) {
  const step = { label, command: [command, ...args], started_at: new Date().toISOString(), log: `${label}.log` };
  report.steps.push(step);
  console.log(`Starting ${label}; log: ${join(output, step.log)}`);
  const log = createWriteStream(join(output, step.log));
  await new Promise((resolveStep, reject) => {
    const child = spawn(command, args, { cwd, env, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.pipe(log, { end: false });
    child.stderr.pipe(log, { end: false });
    child.once('error', error => { step.error = error.message; log.end(); reject(error); });
    child.once('close', (code, signal) => {
      step.exit_code = code; step.signal = signal; step.finished_at = new Date().toISOString();
      log.end(() => code === 0 ? resolveStep() : reject(new Error(`${label} failed (${code ?? signal}); see ${step.log}`)));
    });
  });
}
try {
  const tsc = join(root, 'node_modules/typescript/bin/tsc');
  if (!existsSync(tsc)) throw new Error('Dependencies are missing; run npm ci first.');
  if (mode === 'check') {
    await run('ui-types', process.execPath, [tsc, '-p', 'packages/goodsay-ui/tsconfig.json']);
    await run('ui-styles', process.execPath, ['copy-css.mjs'], join(root, 'packages/goodsay-ui'));
    await run('frontend-types', process.execPath, [tsc]);
    await run('frontend-build', process.execPath, [join(root, 'node_modules/vite/bin/vite.js'), 'build']);
    await run('rust-check', 'cargo', ['check', '--locked',
      ...(process.platform === 'win32' ? ['--target', windowsTarget] : [])], join(root, 'src-tauri'));
  } else {
    const cli = join(root, 'node_modules/@tauri-apps/cli/tauri.js');
    const targetArgs = process.platform === 'win32' ? ['--target', windowsTarget] : [];
    await run('tauri-release', process.execPath,
      [cli, 'build', '--ci', '--no-bundle', ...targetArgs, '--', '--locked']);
    if (process.platform === 'win32') {
      const metadata = JSON.parse(execFileSync('cargo', ['metadata', '--no-deps', '--format-version', '1'],
        { cwd: join(root, 'src-tauri'), env, encoding: 'utf8' }));
      const artifacts = join(metadata.target_directory, windowsTarget, 'release');
      await run('windows-runtime', process.execPath,
        [join(root, 'src-tauri/copy-dlls.cjs'), artifacts, ...(cpu ? ['--cpu'] : [])]);
    }
    if (mode === 'bundle') {
      // Stage all runtime DLLs before bundling. These unsigned artifacts are not release updates.
      await run('tauri-bundle', process.execPath, [cli, 'bundle', '--ci', ...targetArgs,
        '--bundles', process.platform === 'win32' ? 'nsis' : 'app', '--no-sign',
        '--config', JSON.stringify({ bundle: { createUpdaterArtifacts: false } })]);
    }
  }
  report.result = 'passed';
} catch (error) {
  report.result = 'failed'; report.error = error.message; process.exitCode = 1;
  console.error(error.message);
} finally {
  report.finished_at = new Date().toISOString();
  writeFileSync(join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(`Baseline ${report.result}: ${output}`);
}
