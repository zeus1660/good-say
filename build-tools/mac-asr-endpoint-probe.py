"""Offline CPU batch ASR on realtime-paced causal energy-pause endpoints. Not neural VAD or native streaming."""
import argparse,json,subprocess,time,select,math,array,hashlib
from pathlib import Path
from mac_audio_endpoints import plan_energy_endpoints
parser=argparse.ArgumentParser(description=__doc__)
for name in ['worker','model','pcm','output']:parser.add_argument('--'+name,type=Path,required=True)
parser.add_argument('--threads',type=int,choices=range(1,9),default=2)
parser.add_argument('--min-seconds',type=float,default=2)
parser.add_argument('--max-seconds',type=float,default=6)
parser.add_argument('--pause-seconds',type=float,default=0.24)
parser.add_argument('--rms-threshold',type=float,default=0.008)
a=parser.parse_args();
if not 0.5<=a.min_seconds<=a.max_seconds<=10:parser.error('invalid duration bounds')
if not 0.1<=a.pause_seconds<=1 or not 0<a.rms_threshold<1:parser.error('invalid pause or RMS threshold')
# Causal 20ms frames: use only samples received through the current frame.
# No sample is removed, no cross-segment overlap or text deduplication is applied.
pcm=array.array('f');pcm.frombytes(a.pcm.read_bytes())
segments=plan_energy_endpoints(pcm,min_seconds=a.min_seconds,max_seconds=a.max_seconds,pause_seconds=a.pause_seconds,rms_threshold=a.rms_threshold)
out=a.output;out.mkdir(parents=True,exist_ok=False)
log=(out/'stderr.log').open('w');p=None;r={'scope':'CPU Qwen ASR, causal energy-pause endpoint planning replayed at recording time; no neural VAD, native streaming, TTS, playback or network. All samples retained.','endpoint_parameters':{'min_seconds':a.min_seconds,'max_seconds':a.max_seconds,'pause_seconds':a.pause_seconds,'rms_threshold':a.rms_threshold},'input_sha256':hashlib.sha256(a.pcm.read_bytes()).hexdigest(),'runs':[]}
def save():(out/'report.json').write_text(json.dumps(r,ensure_ascii=False,indent=2))
def recv(expected='result'):
 if not select.select([p.stdout],[],[],60)[0]:raise TimeoutError('ASR response timeout')
 line=p.stdout.readline()
 if not line:raise RuntimeError('ASR worker exited before response')
 v=json.loads(line)
 if v.get('status',0)!=0 or v['kind']=='error':raise RuntimeError(str(v))
 if v.get('kind')!=expected:raise RuntimeError('Unexpected ASR response kind')
 return v
try:
 p=subprocess.Popen([str(a.worker),str(a.model),str(a.pcm),'zh','cpu','-1',str(a.threads)],stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=log,text=True)
 r['ready']=recv('ready');save();started=time.monotonic();total=a.pcm.stat().st_size//4
 for offset,end,reason in segments:
  count=end-offset;due=end/16000
  time.sleep(max(0,started+due-time.monotonic()));submitted=time.monotonic()-started
  p.stdin.write(f'slice {offset} {count}\n');p.stdin.flush();v=recv();v.update(endpoint_reason=reason,audio_start_seconds=offset/16000,audio_end_seconds=due,submitted_at_seconds=submitted,completed_at_seconds=time.monotonic()-started);r['runs'].append(v);save()
 r['result']='completed'
except BaseException as e:r['result']='failed';r['error']=repr(e);raise
finally:
 if p:
  try:p.stdin.write('exit\n');p.stdin.flush();p.wait(5)
  except Exception:p.kill();p.wait()
  r['exit_code']=p.returncode
 log.close();save();print({k:v for k,v in r.items() if k!='runs'});print('compute seconds',[v['run_seconds'] for v in r['runs']])
