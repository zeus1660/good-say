"""Link an offline ASR probe to an existing Mac Release build, without Cargo rebuild."""
import argparse,hashlib,json,platform,subprocess
from pathlib import Path
p=argparse.ArgumentParser(description=__doc__)
p.add_argument('--output',type=Path,required=True)
p.add_argument('--native-lib-dir',type=Path)
a=p.parse_args()
if platform.system()!='Darwin':p.error('Mac-only evaluation tool')
root=Path(__file__).resolve().parent.parent
files=([a.native_lib_dir/'transcribe-link.json'] if a.native_lib_dir else list((root/'src-tauri/target/release/build').glob('transcribe-cpp-sys-*/out/lib/transcribe-link.json')))
if len(files)!=1 or not files[0].is_file():p.error('Select one existing library with --native-lib-dir')
meta=files[0];out=meta.parent.parent;d=json.loads(meta.read_text())
if d.get('shared'):p.error('This linker expects the existing static Mac build')
a.output.parent.mkdir(parents=True,exist_ok=True)
source=root/'build-tools/mac-asr-worker.cpp'
cmd=['clang++','-std=c++17','-O2','-I'+str(out/'include'),str(source),'-L'+str(out/'lib')]
cmd+=['-l'+name for name in d['libraries']]
for name in d['frameworks']:cmd+=['-framework',name]
cmd+=['-o',str(a.output)]
subprocess.run(cmd,check=True)
record={'metadata_file':str(meta),'link_metadata':d,'command':cmd,'source_sha256':hashlib.sha256(source.read_bytes()).hexdigest(),'header_sha256':hashlib.sha256((out/'include/transcribe.h').read_bytes()).hexdigest()}
a.output.with_suffix('.build.json').write_text(json.dumps(record,indent=2))
print('Linked existing Release library; no Cargo rebuild.')
