"""Run Chinese endpoint baseline and serial 4/6-thread BF16 overlap batches."""
import argparse,json,subprocess,sys,time
from pathlib import Path
p=argparse.ArgumentParser(description=__doc__)
for name in ['base','asr-model','worker','reference-audio','reference-text-file','output']:p.add_argument('--'+name,type=Path,required=True)
p.add_argument('--rounds',type=int,choices=range(1,11),default=3)
a=p.parse_args();a.output.mkdir(parents=True,exist_ok=False);root=Path(__file__).resolve().parent
r={'scope':'Local recorded-audio resource validation. No microphone, playback, translation API or cloud voice. Short serial batches, not full product or long-duration acceptance.','stages':[],'result':'running','rounds_per_thread_setting':a.rounds}
def save():(a.output/'batch-report.json').write_text(json.dumps(r,indent=2))
def run(name,script,args):
 out=a.output/name;started=time.monotonic();cmd=[sys.executable,str(root/script),*args,'--output',str(out)]
 with (a.output/(name+'.log')).open('w') as log:process=subprocess.run(cmd,stdout=log,stderr=subprocess.STDOUT)
 report=json.loads((out/'report.json').read_text()) if (out/'report.json').exists() else {}
 success=process.returncode==0 and report.get('result') not in ('failed','running',None)
 r['stages'].append({'name':name,'command':cmd,'exit_code':process.returncode,'seconds':time.monotonic()-started,'completed':success,'report':str(out/'report.json')});save();print(name,success,flush=True)
 return success
save()
common=['--worker',str(a.worker),'--model',str(a.asr_model),'--pcm',str(a.base/'probes/asr-reference-16k.f32'),'--threads','4']
try:
 if not run('baseline-t4','mac-asr-endpoint-probe.py',common):raise RuntimeError('Baseline failed; overlap skipped')
 for threads in [4,6]:
  args=['--model-dir',str(a.base/'models/qwen3-tts-1.7b-base-bf16'),'--reference-audio',str(a.reference_audio),'--reference-text-file',str(a.reference_text_file),'--asr-worker',str(a.worker),'--asr-model',str(a.asr_model),'--asr-pcm',str(a.base/'probes/asr-reference-16k.f32'),'--asr-language','zh','--asr-backend','cpu','--threads',str(threads),'--rounds',str(a.rounds)]
  if not run('overlap-t'+str(threads),'mac-asr-endpoint-tts-batch.py',args):raise RuntimeError('Overlap failed or resource guard fired; further high-load stages skipped')
 r['result']='completed'
except Exception as e:r['result']='failed';r['error']=str(e)
finally:save();print('Batch result:',r['result'],flush=True)
if r['result']!='completed':sys.exit(1)
