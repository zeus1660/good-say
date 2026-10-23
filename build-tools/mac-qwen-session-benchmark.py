"""BF16 stream + preloaded reference/session comparison; no network/microphone/playback."""
import argparse,hashlib,importlib.metadata,json,os,time
from pathlib import Path
os.environ['HF_HUB_OFFLINE']='1'
os.environ['TRANSFORMERS_OFFLINE']='1'
import mlx.core as mx
import numpy as np
import soundfile as sf
from mlx_audio.tts.utils import load_model
from mac_qwen_session import PreparedQwenVoice

CASES=[('zh-short','Chinese','你好，我们现在开始会议。'),
       ('en-short','English',"Hello, let's start the meeting now."),
       ('zh-negation','Chinese','我不是要求今天发布，而是要求今天完成检查。'),
       ('en-negation','English','I am not asking for a release today. I am asking for the checks to be completed today.')]
p=argparse.ArgumentParser(description=__doc__)
p.add_argument('--model-dir',type=Path,required=True)
p.add_argument('--reference-audio',type=Path,required=True)
p.add_argument('--reference-text-file',type=Path,required=True)
p.add_argument('--output',type=Path,required=True)
a=p.parse_args();a.output.mkdir(parents=True,exist_ok=False)
ref_text=a.reference_text_file.read_text().strip()
report={'mode':'BF16 prepared voice streaming comparison','reference_uploaded':False,
 'microphone_opened':False,'audio_played':False,'quality_review':'pending_user',
 'model_source':json.loads((a.model_dir/'goodsay-model-source.json').read_text()),
 'packages':{k:importlib.metadata.version(k) for k in ['mlx','mlx-audio','numpy']},
 'seed_per_request':0,'cases':[],'result':'running',
 'scope':'One resident model/process. Baseline first warmed. PCM timing excludes output hardware, ASR and translation. No change to weights or sampling defaults.'}
def save(): (a.output/'report.json').write_text(json.dumps(report,ensure_ascii=False,indent=2))
def collect(iterator,case,phase):
 start=time.perf_counter();chunks=[];trace=[];rate=None;first=None
 try:
  for c in iterator:
   mx.eval(c.audio);data=np.asarray(c.audio,dtype=np.float32).reshape(-1).copy()
   if not len(data):continue
   if not np.isfinite(data).all():raise ValueError('Invalid samples')
   if rate is not None and rate!=int(c.sample_rate):raise ValueError('Sample rate changed')
   rate=int(c.sample_rate);at=time.perf_counter()-start
   if first is None:first=at
   trace.append({'arrived_seconds':at,'duration_seconds':len(data)/rate});chunks.append(data)
 finally:iterator.close()
 elapsed=time.perf_counter()-start
 if not chunks:raise ValueError('No audio')
 pcm=np.concatenate(chunks);duration=len(pcm)/rate
 previous=0;minimum_start=0
 for block in trace:
  minimum_start=max(minimum_start,block['arrived_seconds']-previous)
  previous+=block['duration_seconds']
 file=f'{phase}-{case[0]}.wav';sf.write(a.output/file,pcm,rate,subtype='PCM_16')
 entry={'phase':phase,'id':case[0],'language':case[1],'text':case[2],
 'file':file,'first_pcm_seconds':first,'generation_seconds':elapsed,'duration_seconds':duration,
 'rtf':elapsed/duration,'chunks':trace,'peak_mlx_bytes':mx.get_peak_memory(),
 'retrospective_min_start_delay_for_gapless_seconds':minimum_start,
 'gapless_metric_note':'From observed arrivals only; not an online buffering algorithm or acoustic latency.'}
 report['cases'].append(entry);save()
 print(json.dumps({k:entry[k] for k in ['phase','id','first_pcm_seconds','rtf','duration_seconds']}),flush=True)
 return pcm
session=None
save()
try:
 start=time.perf_counter();model=load_model(str(a.model_dir));mx.synchronize()
 report['model_load_seconds']=time.perf_counter()-start
 # Warm kernels and upstream reference-code cache before baseline measurements.
 mx.random.seed(0);start=time.perf_counter()
 for c in model.generate(text=CASES[0][2],lang_code='Chinese',ref_audio=str(a.reference_audio),ref_text=ref_text,stream=True,streaming_interval=0.5,verbose=False,max_tokens=512):mx.eval(c.audio)
 report['warmup_seconds']=time.perf_counter()-start
 baseline={}
 for case in CASES:
  mx.random.seed(0)
  baseline[case[0]]=collect(model.generate(text=case[2],lang_code=case[1],ref_audio=str(a.reference_audio),ref_text=ref_text,stream=True,streaming_interval=0.5,verbose=False,max_tokens=512),case,'baseline-stream')
 session=PreparedQwenVoice(model,a.reference_audio,ref_text)
 report['reference_prepare_seconds']=session.prepare_seconds
 report['reference_sha256']=session.reference_sha256
 report['cache_equivalence']={}
 for case in CASES:
  pcm=collect(session.generate(case[2],case[1]),case,'prepared-stream')
  old=baseline[case[0]]
  report['cache_equivalence'][case[0]]={'same_shape':old.shape==pcm.shape,'bit_identical_float_pcm':bool(np.array_equal(old,pcm)),
   'max_abs_difference':float(np.max(np.abs(old-pcm))) if old.shape==pcm.shape else None}
  save()
 report['speaker_embedding_cache_hits']=session.cache_hits
 # Complete-utterance comparator with the same seed as each streaming request.
 for case in CASES:
  collect(session.generate(case[2],case[1],stream=False),case,'prepared-full')
 report['result']='generated; compare PCM identity and user listening before product integration'
except BaseException as e:
 report['result']='failed';report['error']=repr(e);raise
finally:
 if session is not None:session.close()
 save()
