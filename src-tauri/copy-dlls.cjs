// build.rs stages transcribe; baseline supplies the exact Cargo artifact directory.
const fs = require('node:fs');
const path = require('node:path');

function stageWindowsRuntime(stage, artifactDir, redistDir, cpu = false) {
  const files = fs.existsSync(stage) ? fs.readdirSync(stage) : [];
  const required = ['transcribe.dll', 'ggml.dll', 'ggml-base.dll'];
  if (!cpu) required.push('ggml-vulkan.dll');
  for (const name of required) {
    if (!files.includes(name)) throw new Error(`Missing ${name}; run the Windows Cargo build before packaging.`);
  }
  if (!files.some(name => /^ggml-cpu.*\.dll$/i.test(name))) {
    throw new Error('Missing Windows CPU backend; run the Windows Cargo build before packaging.');
  }
  if (!artifactDir || !path.isAbsolute(artifactDir)) {
    throw new Error('Pass the absolute Cargo artifact directory.');
  }
  if (!redistDir) throw new Error('VCToolsRedistDir is missing; use the Visual Studio developer environment.');
  const crt = path.join(redistDir, 'x64', 'Microsoft.VC143.CRT');
  const sources = [
    path.join(artifactDir, 'DirectML.dll'),
    ...['msvcp140.dll', 'msvcp140_1.dll', 'vcruntime140.dll', 'vcruntime140_1.dll']
      .map(name => path.join(crt, name)),
  ];
  for (const source of sources) {
    if (!fs.existsSync(source)) throw new Error(`Missing required Windows runtime: ${source}`);
  }
  for (const source of sources) fs.copyFileSync(source, path.join(stage, path.basename(source)));
}

module.exports = { stageWindowsRuntime };
if (require.main === module) {
  const stage = path.join(__dirname, 'transcribe-libs');
  stageWindowsRuntime(stage, process.argv[2], process.env.VCToolsRedistDir, process.argv.includes('--cpu'));
  console.log(`Windows runtime ready in ${stage}; transcribe, DirectML and MSVC libraries staged before packaging.`);
}
