"""Offline CPU batch ASR on realtime-paced fixed slices. Not native streaming or VAD."""
import argparse,json,subprocess,time,select
from pathlib import Path
parser=argparse.ArgumentParser(description=__doc__)
for name in ['worker','model','pcm','output']:parser.add_argument('--'+name,type=Path,required=True)
parser.add_argument('--slice-seconds',type=float,default=4)
a=parser.parse_args();
if not 0.5<=a.slice_seconds<=10:parser.error('slice seconds must be 0.5 to 10')
block=int(a.slice_seconds*16000); out=a.output;out.mkdir(parents=True,exist_ok=False)
log=(out/'stderr.log').open('w');p=None;r={'scope':'CPU Qwen ASR, fixed slices delivered at recording time; no native streaming, VAD, TTS, playback or network. Boundaries may cut words.','slice_seconds':a.slice_seconds,'runs':[]}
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
 p=subprocess.Popen([str(a.worker),str(a.model),str(a.pcm),'zh','cpu'],stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=log,text=True)
 r['ready']=recv('ready');save();started=time.monotonic();total=a.pcm.stat().st_size//4
 for offset in range(0,total,block):
  count=min(block,total-offset);due=(offset+count)/16000
  time.sleep(max(0,started+due-time.monotonic()));submitted=time.monotonic()-started
  p.stdin.write(f'slice {offset} {count}\n');p.stdin.flush();v=recv();v.update(audio_start_seconds=offset/16000,audio_end_seconds=due,submitted_at_seconds=submitted,completed_at_seconds=time.monotonic()-started);r['runs'].append(v);save()
 r['result']='completed'
except BaseException as e:r['result']='failed';r['error']=repr(e);raise
finally:
 if p:
  try:p.stdin.write('exit\n');p.stdin.flush();p.wait(5)
  except Exception:p.kill();p.wait()
  r['exit_code']=p.returncode
 log.close();save();print({k:v for k,v in r.items() if k!='runs'});print('compute seconds',[v['run_seconds'] for v in r['runs']])
