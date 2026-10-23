"""Repeated causal-endpoint Chinese ASR + BF16 TTS overlap probe. No recording/playback/network."""
import math,array
import argparse,hashlib,json,multiprocessing,os,select,subprocess,time,traceback,re
from pathlib import Path
from mac_audio_endpoints import plan_energy_endpoints
os.environ['HF_HUB_OFFLINE']='1';os.environ['TRANSFORMERS_OFFLINE']='1'
TEXT='在跨语言交流中，我们希望每个人都能用自然的声音表达自己的想法。系统先显示听到的原文，再补充翻译，最后播放译声。对方开始说话时，正在播放的声音应该及时停止，字幕仍然保留。如果网络暂时中断，本地功能应当继续工作。今天的测试只检查本机生成速度，不代表所有会议场景都已经完成验证。我们会逐项记录结果，再决定下一步的改进。'
def tts_worker(pipe,model_dir,reference,text,cache_limit_mib,cancel_event):
 session=None
 try:
  import mlx.core as mx
  mx.set_cache_limit(int(cache_limit_mib*1024*1024))
  import numpy as np
  from mlx_audio.tts.utils import load_model
  from mac_qwen_session import PreparedQwenVoice
  start=time.perf_counter();model=load_model(model_dir);session=PreparedQwenVoice(model,reference,text)
  pipe.send({'kind':'ready','load_and_reference_seconds':time.perf_counter()-start})
  while True:
   command=pipe.recv()
   if command['kind']=='exit':return
   if command['kind']=='trim':
    mx.synchronize();mx.clear_cache();pipe.send({'kind':'trimmed','active_mlx_bytes':mx.get_active_memory(),'cache_mlx_bytes':mx.get_cache_memory()});continue
   started=time.perf_counter();first=None;frames=0;rate=None;events=[];audio_digest=hashlib.sha256()
   for chunk in session.generate(command['text'],'Chinese',max_tokens=768,cancelled=cancel_event.is_set):
    mx.eval(chunk.audio);audio=np.asarray(chunk.audio,dtype=np.float32).reshape(-1)
    if not len(audio):continue
    if not np.isfinite(audio).all():raise ValueError('Invalid PCM')
    audio_digest.update(audio.tobytes())
    if rate is not None and rate!=int(chunk.sample_rate):raise ValueError('Sample rate changed')
    rate=int(chunk.sample_rate);frames+=len(audio)
    first=first if first is not None else time.perf_counter()-started
    events.append({'at':time.perf_counter()-started,'seconds':len(audio)/rate})
   pipe.send({'kind':'cancelled' if cancel_event.is_set() else 'done','first_pcm_seconds':first,'generation_seconds':time.perf_counter()-started,
    'seconds':frames/rate if rate else 0,'pcm_sha256':audio_digest.hexdigest(),'chunks':events,'peak_mlx_bytes':mx.get_peak_memory(),'active_mlx_bytes':mx.get_active_memory(),'cache_mlx_bytes':mx.get_cache_memory()})
 except BaseException as e:
  try:pipe.send({'kind':'error','error':repr(e)})
  except Exception:pass
  traceback.print_exc()
 finally:
  if session:session.close()
  pipe.close()
from mac_resource_policy import VoiceResourcePolicy

def main():
 p=argparse.ArgumentParser(description='Actual BF16 process cancellation/reload with one injected critical-pressure sample; no playback or ASR.')
 for name in ['model-dir','reference-audio','reference-text-file','output']:p.add_argument('--'+name,type=Path,required=True)
 a=p.parse_args();a.output.mkdir(parents=True,exist_ok=False)
 r={'result':'running','scope':'Real BF16 generation/cancel/worker exit/reload. Critical-pressure event is injected, recovery samples are actual macOS readings. No ASR, microphone, playback, cloud or product integration.','events':[],'workers':[]}
 policy=VoiceResourcePolicy('recovery-test');ctx=multiprocessing.get_context('spawn');worker=None;pipe=None;cancel=None;baseline=None
 def save():(a.output/'report.json').write_text(json.dumps(r,indent=2))
 def memory():
  raw=subprocess.check_output(['/usr/sbin/sysctl','vm.swapusage'],text=True)
  match=re.search(r'used =\s*([0-9.]+)M',raw)
  pressure=int(subprocess.check_output(['/usr/sbin/sysctl','-n','kern.memorystatus_vm_pressure_level'],text=True).strip())
  if not match:raise RuntimeError('Swap monitor unavailable')
  return pressure,float(match.group(1))
 baseline=memory()[1];last_check=0
 def guard():
  nonlocal last_check
  if time.monotonic()-last_check<2:return
  last_check=time.monotonic();pressure,swap=memory()
  r.setdefault('actual_resource_samples',[]).append({'at':last_check,'pressure':pressure,'swap_mib':swap})
  if pressure==4 or swap-baseline>1536:raise RuntimeError('Actual resource protection; abort injected test')
 def receive(timeout=60):
  deadline=time.monotonic()+timeout
  while not pipe.poll(.1):
   guard()
   if time.monotonic()>deadline:raise TimeoutError('TTS worker timeout')
  value=pipe.recv()
  if value['kind']=='error':raise RuntimeError(value['error'])
  return value
 def start_worker():
  nonlocal worker,pipe,cancel
  pipe,child=ctx.Pipe();cancel=ctx.Event()
  worker=ctx.Process(target=tts_worker,args=(child,str(a.model_dir),str(a.reference_audio),a.reference_text_file.read_text().strip(),256,cancel))
  worker.start();child.close();r['workers'].append({'pid':worker.pid});ready=receive();r['workers'][-1]['ready']=ready;save()
 def close_worker():
  nonlocal worker,pipe
  if worker is None:return
  try:pipe.send({'kind':'exit'})
  except Exception:pass
  worker.join(5)
  if worker.is_alive():worker.terminate();worker.join(3);r['workers'][-1]['terminated']=True
  if worker.is_alive():worker.kill();worker.join(5);r['workers'][-1]['killed']=True
  r['workers'][-1]['exit_code']=worker.exitcode
  if worker.is_alive():raise RuntimeError('Worker cleanup failed')
  pipe.close();worker=None;pipe=None;save()
 try:
  started=time.monotonic();start_worker()
  short='你好，我们现在开始会议。';pipe.send({'kind':'generate','text':short});r['before']=receive();save()
  pressure,swap=memory();policy.observe(time.monotonic(),pressure,swap)
  pipe.send({'kind':'generate','text':TEXT});until=time.monotonic()+1.5
  while time.monotonic()<until:guard();time.sleep(.05)
  _,swap=memory();decision=policy.observe(time.monotonic(),4,swap);r['events'].append({'injected_critical':True,**decision.__dict__})
  if decision.action!='pause':raise RuntimeError('Policy failed to pause')
  cancel_started=time.monotonic();cancel.set();r['cancelled_generation']=receive();r['cancel_ack_seconds']=time.monotonic()-cancel_started
  if r['cancelled_generation']['kind']!='cancelled':raise RuntimeError('Generation completed before injection; test not exercised')
  r['old_generation_rejected_while_paused']=not policy.accepts_audio('recovery-test',0)
  close_worker();save();deadline=time.monotonic()+60
  while policy.state=='paused':
   if time.monotonic()>deadline:raise TimeoutError('Actual resources did not stabilize for recovery')
   pressure,swap=memory();decision=policy.observe(time.monotonic(),pressure,swap);r['events'].append(decision.__dict__);save()
   if decision.action=='resume':break
   time.sleep(2)
  r['old_generation_rejected_after_resume']=not policy.accepts_audio('recovery-test',0)
  if policy.state!='running':raise RuntimeError('Recovery not admitted')
  start_worker();pipe.send({'kind':'generate','text':short});r['after']=receive()
  r['resumed_pcm_equals_before']=r['before']['pcm_sha256']==r['after']['pcm_sha256']
  r['new_generation_admitted']=policy.accepts_audio('recovery-test',policy.generation)
  if not all(r[k] for k in ['old_generation_rejected_while_paused','old_generation_rejected_after_resume','resumed_pcm_equals_before','new_generation_admitted']):raise RuntimeError('Recovery invariant failed')
  r['result']='completed';r['elapsed_seconds']=time.monotonic()-started
 except BaseException as e:r['result']='failed';r['error']=repr(e);raise
 finally:
  close_worker();save();print(json.dumps({k:v for k,v in r.items() if k not in ['actual_resource_samples','before','after','cancelled_generation','events']},indent=2),flush=True)
if __name__=='__main__':main()
