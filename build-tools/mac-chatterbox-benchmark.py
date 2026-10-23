"""Offline English voice-clone comparison on Apple Silicon; never uploads or plays audio."""
import argparse,hashlib,json,os,time
from pathlib import Path
from unittest.mock import patch
os.environ['HF_HUB_OFFLINE']='1'
import numpy as np
import soundfile as sf
import mlx.core as mx
from mlx_audio.tts.utils import load_model
import huggingface_hub

p=argparse.ArgumentParser(description=__doc__)
p.add_argument('--model-dir',type=Path,required=True)
p.add_argument('--reference-audio',type=Path,required=True)
p.add_argument('--output',type=Path,required=True)
a=p.parse_args();a.output.mkdir(parents=True,exist_ok=False)
source=json.loads((a.model_dir/'goodsay-model-source.json').read_text())
report={'model':source,'reference_audio_sha256':hashlib.sha256(a.reference_audio.read_bytes()).hexdigest(),'reference_uploaded':False,'audio_played':False,'quality_review':'not_reviewed','scope':'English-only Chatterbox Turbo FP16; tests Chinese reference to English output, not a multilingual replacement.','seed':0,'cases':[],'result':'running'}
def save(): (a.output/'report.json').write_text(json.dumps(report,indent=2))
save()
try:
 original=huggingface_hub.hf_hub_download
 def pinned_download(repo_id,filename,**kwargs):
  if repo_id=='mlx-community/S3TokenizerV2':
   kwargs['revision']=source['speech_tokenizer']['revision']
   kwargs['local_files_only']=True
  return original(repo_id,filename,**kwargs)
 t=time.perf_counter()
 with patch('huggingface_hub.hf_hub_download',pinned_download): model=load_model(str(a.model_dir.resolve()))
 mx.synchronize();report['model_load_seconds']=time.perf_counter()-t
 if model.tokenizer is None: raise RuntimeError('Text tokenizer missing')
 # Explicitly validate speech tokenizer loading: upstream logs and continues on failure.
 w=mx.load(source['speech_tokenizer']['path'])
 w=model._s3tokenizer.sanitize(w)
 model._s3tokenizer.load_weights(list(w.items()),strict=False)
 mx.eval(model._s3tokenizer.parameters())
 mx.random.seed(0)
 cases=[('en-short',"Hello, let's start the meeting now."),('en-negation','I am not asking for a release today. I am asking for the checks to be completed today.')]
 for name,text in cases:
  t=time.perf_counter();arrays=[];rate=None;first=None
  for chunk in model.generate(text=text,ref_audio=str(a.reference_audio.resolve()),stream=True,streaming_interval=0.5,max_tokens=400):
   mx.eval(chunk.audio);data=np.asarray(chunk.audio,dtype=np.float32).reshape(-1)
   if len(data)==0:continue
   if not np.isfinite(data).all():raise ValueError('Invalid samples')
   if first is None:first=time.perf_counter()-t
   if rate is not None and rate!=int(chunk.sample_rate):raise ValueError('Sample rate changed')
   rate=int(chunk.sample_rate);arrays.append(data)
  elapsed=time.perf_counter()-t
  if not arrays:raise ValueError('No generated audio')
  out=a.output/(name+'.wav');sf.write(out,np.concatenate(arrays),rate,subtype='PCM_16')
  duration=sf.info(out).duration
  item={'id':name,'text':text,'file':out.name,'seconds':duration,'synthesis_seconds':elapsed,'first_chunk_seconds':first,'rtf':elapsed/duration,'peak_mlx_bytes':mx.get_peak_memory()}
  report['cases'].append(item);save();print(json.dumps(item),flush=True)
 report['result']='generated; awaiting user listening review'
except Exception as e:
 report['result']='failed';report['error']=repr(e);raise
finally:save()
