// Compatibility entry point. build.rs owns runtime collection using Cargo metadata.
// Never copy from target/release: explicit targets and custom CARGO_TARGET_DIR differ.
const fs = require('node:fs');
const path = require('node:path');
const stage = path.join(__dirname, 'transcribe-libs');
const files = fs.existsSync(stage) ? fs.readdirSync(stage) : [];
for (const required of ['transcribe.dll', 'ggml.dll', 'ggml-base.dll']) {
  if (!files.includes(required)) throw new Error(`Missing ${required}; run the Windows Cargo build before packaging.`);
}
if (!files.some(name => /^ggml-cpu.*\.dll$/i.test(name))) {
  throw new Error('Missing Windows CPU backend; run the Windows Cargo build before packaging.');
}
console.log(`Windows runtime ready in ${stage}; tauri.windows.conf.json bundles this directory.`);
