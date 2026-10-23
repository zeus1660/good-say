import os,json,hashlib,shutil
from pathlib import Path
os.environ['HF_HUB_DISABLE_XET']='1'
import truststore
truststore.inject_into_ssl()
from huggingface_hub import HfApi,snapshot_download,hf_hub_download
import argparse
p=argparse.ArgumentParser(description='Download and verify a pinned English-only Chatterbox Turbo comparison model. Never uploads recordings.')
p.add_argument('--evaluation-root', type=Path, required=True)
base=p.parse_args().evaluation_root
base.mkdir(parents=True,exist_ok=True)
repo='mlx-community/chatterbox-turbo-fp16';rev='b2d0a13aa7cfff0a06d9acb247ae91c8f19a6d75'
if shutil.disk_usage(base).free < 6*1024**3: raise RuntimeError('Need 6 GiB free')
dest=base/'models/chatterbox-turbo-fp16'
api=HfApi(); info=api.model_info(repo,revision=rev,files_metadata=True)
snapshot_download(repo,revision=rev,local_dir=str(dest),max_workers=2)
manifest={'repo_id':repo,'revision':rev,'license':info.card_data.to_dict().get('license'),'weights':[]}
for f in info.siblings:
 if f.lfs:
  p=dest/f.rfilename
  with p.open('rb') as stream: actual=hashlib.file_digest(stream,'sha256').hexdigest()
  if actual!=f.lfs.sha256: raise RuntimeError('Checksum mismatch '+f.rfilename)
  manifest['weights'].append({'path':f.rfilename,'sha256':actual,'bytes':f.size})
tok=hf_hub_download('mlx-community/S3TokenizerV2','model.safetensors',revision='e0c9886f0e1c35ae85b1f27277416fb19fc72bec')
with open(tok,'rb') as stream: actual=hashlib.file_digest(stream,'sha256').hexdigest()
if actual!='928726bc1f206a613d36b8f49e297eae9c5593a21bf9b92ddfe2c23f85eb92cc': raise RuntimeError('Tokenizer checksum mismatch')
manifest['speech_tokenizer']={'repo_id':'mlx-community/S3TokenizerV2','revision':'e0c9886f0e1c35ae85b1f27277416fb19fc72bec','path':tok,'sha256':actual}
(dest/'goodsay-model-source.json').write_text(json.dumps(manifest,indent=2))
print('Downloaded and verified replacement model and speech tokenizer.',flush=True)
print((dest/'config.json').read_text(),flush=True)
