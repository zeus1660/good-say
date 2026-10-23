"""Offline native ASR + prepared BF16 TTS overlap probe. No recording/playback/network."""
import argparse,hashlib,json,multiprocessing,os,select,subprocess,time,traceback,re
from pathlib import Path
os.environ['HF_HUB_OFFLINE']='1';os.environ['TRANSFORMERS_OFFLINE']='1'
TEXT='在跨语言交流中，我们希望每个人都能用自然的声音表达自己的想法。系统先显示听到的原文，再补充翻译，最后播放译声。对方开始说话时，正在播放的声音应该及时停止，字幕仍然保留。如果网络暂时中断，本地功能应当继续工作。今天的测试只检查本机生成速度，不代表所有会议场景都已经完成验证。我们会逐项记录结果，再决定下一步的改进。'
def tts_worker(pipe,model_dir,reference,text,cache_limit_mib):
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
   started=time.perf_counter();first=None;frames=0;rate=None;events=[]
   for chunk in session.generate(command['text'],'Chinese',max_tokens=768):
    mx.eval(chunk.audio);audio=np.asarray(chunk.audio,dtype=np.float32).reshape(-1)
    if not len(audio):continue
    if not np.isfinite(audio).all():raise ValueError('Invalid PCM')
    if rate is not None and rate!=int(chunk.sample_rate):raise ValueError('Sample rate changed')
    rate=int(chunk.sample_rate);frames+=len(audio)
    first=first if first is not None else time.perf_counter()-started
    events.append({'at':time.perf_counter()-started,'seconds':len(audio)/rate})
   pipe.send({'kind':'done','first_pcm_seconds':first,'generation_seconds':time.perf_counter()-started,
    'seconds':frames/rate if rate else 0,'chunks':events,'peak_mlx_bytes':mx.get_peak_memory()})
 except BaseException as e:
  try:pipe.send({'kind':'error','error':repr(e)})
  except Exception:pass
  traceback.print_exc()
 finally:
  if session:session.close()
  pipe.close()
def main():
 p=argparse.ArgumentParser(description=__doc__)
 for name in ['model-dir','reference-audio','reference-text-file','asr-worker','asr-model','asr-pcm','output']:p.add_argument('--'+name,type=Path,required=True)
 p.add_argument('--asr-language',default='zh')
 p.add_argument('--asr-backend',choices=['metal','cpu'],default='metal')
 p.add_argument('--mlx-cache-limit-mib',type=int,default=256)
 p.add_argument('--max-swap-growth-mib',type=float,default=1536)
 a=p.parse_args();a.output.mkdir(parents=True,exist_ok=False)
 r={'result':'running','audio_played':False,'microphone_opened':False,'reference_uploaded':False,'network_used':False,
  'scope':'Native ASR and BF16 TTS only, fixed local recordings. Translation API and full client not exercised. TTS sends timing metadata, not playback PCM, to parent.',
  'mlx_cache_limit_mib':a.mlx_cache_limit_mib,'asr_model':str(a.asr_model),'asr_runs':[],'tts_runs':[]}
 def save():(a.output/'report.json').write_text(json.dumps(r,ensure_ascii=False,indent=2))
 def system_memory():
  try:return subprocess.check_output(['/usr/sbin/sysctl','vm.swapusage'],text=True).strip()
  except Exception:return 'unavailable'
 def swap_used():
  match=re.search(r'used =\s*([0-9.]+)M',system_memory())
  return float(match.group(1)) if match else None
 baseline_swap=swap_used();last_guard=0
 def guard():
  nonlocal last_guard
  if time.monotonic()-last_guard<2:return
  last_guard=time.monotonic();used=swap_used()
  if baseline_swap is not None and used is not None and used-baseline_swap>a.max_swap_growth_mib:
   r['swap_at_abort']=system_memory();raise RuntimeError('Swap growth exceeded resource limit')
 asr=None;worker=None;pipe=None;log=None;save()
 try:
  r['swap_before']=system_memory()
  r['tts_model_source']=json.loads((a.model_dir/'goodsay-model-source.json').read_text())
  with a.asr_model.open('rb') as source:r['asr_model_sha256']=hashlib.file_digest(source,'sha256').hexdigest()
  r['asr_audio_seconds']=a.asr_pcm.stat().st_size/4/16000
  r['asr_input_sha256']=hashlib.sha256(a.asr_pcm.read_bytes()).hexdigest()
  log=(a.output/'asr-stderr.log').open('w')
  asr=subprocess.Popen([str(a.asr_worker),str(a.asr_model),str(a.asr_pcm),a.asr_language,a.asr_backend],stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=log,text=True,bufsize=1)
  def asr_receive(timeout=90):
   deadline=time.monotonic()+timeout
   while not select.select([asr.stdout],[],[],0.25)[0]:
    guard()
    if time.monotonic()>deadline:raise TimeoutError('ASR worker response timeout')
   line=asr.stdout.readline()
   if not line:raise RuntimeError(f'ASR exited ({asr.poll()})')
   value=json.loads(line)
   if value.get('kind')=='error' or value.get('status',0)!=0:raise RuntimeError(f'ASR failure: {value}')
   if value.get('kind')=='result' and not value.get('text','').strip():raise RuntimeError('ASR returned empty transcription')
   return value
  r['asr_worker_pid']=asr.pid
  r['asr_ready']=asr_receive();save()
  ctx=multiprocessing.get_context('spawn');pipe,child=ctx.Pipe()
  worker=ctx.Process(target=tts_worker,args=(child,str(a.model_dir),str(a.reference_audio),a.reference_text_file.read_text().strip(),a.mlx_cache_limit_mib))
  worker.start();child.close();r['tts_worker_pid']=worker.pid;save()
  def tts_receive(timeout=90):
   deadline=time.monotonic()+timeout
   while not pipe.poll(0.25):
    guard()
    if time.monotonic()>deadline:raise TimeoutError('TTS worker response timeout')
   v=pipe.recv()
   if v['kind']=='error':raise RuntimeError(v['error'])
   return v
  r['tts_ready']=tts_receive();r['scheduling']={'policies':['burst','paced'],'asr_jobs_per_policy':5,'paced_interval_seconds':5,'paced_initial_delay_seconds':1.5};save()
  pipe.send({'kind':'generate','text':'你好，我们现在开始会议。'});tts_receive()
  # Both models resident for all comparisons; active computation is varied.
  for i in range(2):
   asr.stdin.write('run\n');asr.stdin.flush();v=asr_receive();v.update(phase='asr-alone',index=i);r['asr_runs'].append(v);save()
  pipe.send({'kind':'generate','text':TEXT});v=tts_receive();v['phase']='tts-alone';v['rtf']=v['generation_seconds']/v['seconds'];r['tts_runs'].append(v);save()
  # Same five fixed offline ASR jobs for both policies. Paced jobs deliberately wait.
  for policy,interval,initial_delay in [('burst',0,0),('paced',5,1.5)]:
   started=time.perf_counter();pipe.send({'kind':'generate','text':TEXT})
   pending=False;tts_done=False;count=0;deadline=started+180;submitted=None
   while not tts_done or pending or count<5:
    guard();now=time.perf_counter()
    if now>deadline:raise TimeoutError('Overlap phase timeout')
    due=started+initial_delay+count*interval
    if not pending and count<5 and now>=due:
     asr.stdin.write('run\n');asr.stdin.flush();pending=True;submitted=now
    readers=([pipe.fileno()] if not tts_done else [])+([asr.stdout] if pending else [])
    ready=select.select(readers,[],[],0.05)[0]
    if not tts_done and pipe.fileno() in ready:
     v=tts_receive(1);v['phase']='overlap-'+policy;v['rtf']=v['generation_seconds']/v['seconds']
     supplied=0;required=0
     for chunk in v['chunks']:
      required=max(required,chunk['at']-supplied);supplied+=chunk['seconds']
     v['trace_minimum_start_buffer_seconds']=required
     r['tts_runs'].append(v);tts_done=True;save()
    if pending and asr.stdout in ready:
     v=asr_receive(1);v.update(phase='overlap-'+policy,index=count,
      submitted_at_seconds=submitted-started,completed_at_seconds=time.perf_counter()-started,
      policy_wait_seconds=submitted-started,tts_still_generating=not tts_done)
     r['asr_runs'].append(v);count+=1;pending=False;save()
   r['overlap_'+policy+'_seconds']=time.perf_counter()-started
  r['asr_workload_note']='Each policy runs the same five prerecorded batch jobs. Burst submits immediately; paced submits at 1.5, 6.5, 11.5, 16.5, 21.5 seconds at earliest. Policy wait is intentional, not measured real speech latency. This does not simulate live audio capture or translation.'
  r['swap_after']=system_memory()
  r['result']='overlap probe completed; compare latency and memory, not full simultaneous-interpretation certification'
 except BaseException as e:r['result']='failed';r['error']=repr(e);raise
 finally:
  if pipe is not None:
   try:pipe.send({'kind':'exit'})
   except Exception:pass
  if worker is not None:
   worker.join(5)
   if worker.is_alive():worker.terminate();worker.join(3);r['tts_forced_shutdown']=True
   if worker.is_alive():worker.kill();worker.join(5);r['tts_killed']=True
   if worker.is_alive():r['cleanup_error']='TTS child still alive after kill'
   r['tts_exit_code']=worker.exitcode
  if pipe is not None:pipe.close()
  if asr is not None:
   try:asr.stdin.write('exit\n');asr.stdin.flush();asr.wait(5)
   except Exception:asr.kill();asr.wait();r['asr_forced_shutdown']=True
   r['asr_exit_code']=asr.returncode
  if log:log.close()
  save();print(json.dumps({k:v for k,v in r.items() if k not in ['asr_runs','tts_runs']},ensure_ascii=False,indent=2),flush=True)
if __name__=='__main__':main()
