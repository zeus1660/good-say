"""Local prepared-BF16 endurance probe. No playback, microphone or network."""
import argparse,hashlib,json,os,resource,statistics,subprocess,time
from pathlib import Path
os.environ['HF_HUB_OFFLINE']='1';os.environ['TRANSFORMERS_OFFLINE']='1'
import mlx.core as mx
import numpy as np
from mlx_audio.tts.utils import load_model
from mac_qwen_session import PreparedQwenVoice
p=argparse.ArgumentParser(description=__doc__)
p.add_argument('--model-dir',type=Path,required=True)
p.add_argument('--reference-audio',type=Path,required=True)
p.add_argument('--reference-text-file',type=Path,required=True)
p.add_argument('--output',type=Path,required=True)
p.add_argument('--minutes',type=float,default=10)
a=p.parse_args()
if not 1 <= a.minutes <= 60:p.error('Use 1..60 minutes')
a.output.mkdir(parents=True,exist_ok=False)
r={'result':'running','requested_minutes':a.minutes,'audio_played':False,'microphone_opened':False,'reference_uploaded':False,
 'model_source':json.loads((a.model_dir/'goodsay-model-source.json').read_text()),'requests':[],
 'scope':'Silent TTS-only endurance. Cancellation closes at a yielded chunk boundary; GPU-in-flight and real output cancellation are separate probes. No ASR/translation concurrency.'}
def save():(a.output/'report.json').write_text(json.dumps(r,ensure_ascii=False,indent=2))
def rss():
 try:return int(subprocess.check_output(['/bin/ps','-o','rss=','-p',str(os.getpid())],text=True).strip())*1024
 except Exception:return None
cases=[('Chinese','你好，我们现在开始会议。'),('English',"Hello, let's start the meeting now."),
 ('Chinese','我不是要求今天发布，而是要求今天完成检查。'),
 ('English','I am not asking for a release today. I am asking for the checks to be completed today.'),
 ('Chinese','请确认明天下午三点的会议安排。如果计划有变化，我们可以一起找到更合适的时间。'),
 ('English','Please confirm the meeting tomorrow afternoon. If the plan changes, we can find a better time together.')]
long=('English','When people speak different languages, a conversation should still feel natural. The system first shows the original words, then adds the translation and prepares the spoken response. If another person starts speaking, the current voice should stop while the subtitles remain visible. Local features should continue working when the network is unavailable. This recording checks how quickly one computer can produce a longer passage. It does not prove that every meeting scenario is ready. We will review the results carefully and improve the parts that still need attention.')
session=None;save()
try:
 t=time.perf_counter();model=load_model(str(a.model_dir));session=PreparedQwenVoice(model,a.reference_audio,a.reference_text_file.read_text().strip())
 r['startup_seconds']=time.perf_counter()-t;r['reference_sha256']=session.reference_sha256
 for chunk in session.generate(cases[0][1],cases[0][0]):mx.eval(chunk.audio)
 started=time.perf_counter();announced=started;index=0;needs_recovery=False
 while time.perf_counter()-started<a.minutes*60:
  language,text=long if index%12==11 else cases[index%len(cases)]
  cancel=index%5==3
  recovery=needs_recovery
  iterator=session.generate(text,language,seed=index,interval=0.5,max_tokens=768)
  began=time.perf_counter();first=None;frames=0;count=0;rate=None;digest=hashlib.sha256();cancelled=False
  for chunk in iterator:
   mx.eval(chunk.audio);pcm=np.asarray(chunk.audio,dtype=np.float32).reshape(-1)
   if not len(pcm):continue
   if not np.isfinite(pcm).all():raise ValueError('Invalid PCM')
   if rate is not None and rate!=int(chunk.sample_rate):raise ValueError('Sample rate changed')
   rate=int(chunk.sample_rate)
   first=first if first is not None else time.perf_counter()-began
   digest.update(pcm.tobytes());frames+=len(pcm);count+=1
   if cancel and count>=2:
    stop=time.perf_counter();iterator.close();close_seconds=time.perf_counter()-stop;cancelled=True;break
  if frames==0:raise ValueError('No audio after cancellation/recovery' if recovery else 'No audio')
  elapsed=time.perf_counter()-began
  record={'index':index,'language':language,'text':text,'seed':index,'cancelled':cancelled,'recovery_after_cancel':recovery,
   'first_pcm_seconds':first,'seconds':frames/rate,'generation_seconds':elapsed,'rtf':None if cancelled else elapsed/(frames/rate),
   'chunks':count,'pcm_sha256':digest.hexdigest(),'active_mlx_bytes':mx.get_active_memory(),'cached_mlx_bytes':mx.get_cache_memory(),
   'peak_mlx_bytes':mx.get_peak_memory(),'current_rss_bytes':rss(),'peak_rss_bytes':resource.getrusage(resource.RUSAGE_SELF).ru_maxrss}
  if cancelled:record['chunk_boundary_close_seconds']=close_seconds
  r['requests'].append(record);r['elapsed_seconds']=time.perf_counter()-started
  needs_recovery=cancelled;index+=1;save()
  if time.perf_counter()-announced>=60:
   announced=time.perf_counter();print(json.dumps({'elapsed_minutes':round(r['elapsed_seconds']/60,1),'requests':index,'cancellations':sum(x['cancelled'] for x in r['requests']),'active_mlx_gib':round(record['active_mlx_bytes']/1024**3,2)}),flush=True)
 # Ensure the last canceled task also has a subsequent recovery observation.
 if needs_recovery:
  count=0
  for c in session.generate(cases[0][1],cases[0][0]):mx.eval(c.audio);count+=int(c.audio.size>0)
  if not count:raise ValueError('Final recovery produced no audio')
  r['final_recovery_completed']=True
 r['elapsed_seconds']=time.perf_counter()-started
 completed=[x for x in r['requests'] if not x['cancelled']]
 def percentile(values,q):return float(np.percentile(values,q))
 r['summary']={'requests':len(r['requests']),'completed':len(completed),'cancelled':sum(x['cancelled'] for x in r['requests']),
  'recoveries':sum(x['recovery_after_cancel'] for x in r['requests'])+int(r.get('final_recovery_completed',False)),
  'first_pcm_p50_seconds':percentile([x['first_pcm_seconds'] for x in completed],50),'first_pcm_p95_seconds':percentile([x['first_pcm_seconds'] for x in completed],95),
  'rtf_p50':percentile([x['rtf'] for x in completed],50),'rtf_p95':percentile([x['rtf'] for x in completed],95),
  'active_mlx_last10_median_minus_first10_bytes':statistics.median([x['active_mlx_bytes'] for x in r['requests'][-10:]])-statistics.median([x['active_mlx_bytes'] for x in r['requests'][:10]])}
 r['result']='endurance interval completed without generation exceptions; not a production or concurrency certification'
except BaseException as e:r['result']='failed';r['error']=repr(e);raise
finally:
 if session:session.close()
 save()
 if 'summary' in r:print(json.dumps(r['summary'],indent=2),flush=True)
