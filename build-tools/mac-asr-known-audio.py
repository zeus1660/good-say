"""Compare native streaming windows on existing generated English/Chinese audio; offline only."""
import argparse,json,subprocess,hashlib,re
from pathlib import Path
import numpy as np,soundfile as sf
from scipy.signal import resample_poly
p=argparse.ArgumentParser(description=__doc__)
p.add_argument('--source-report',type=Path,required=True);p.add_argument('--worker',type=Path,required=True);p.add_argument('--model',type=Path,required=True);p.add_argument('--output',type=Path,required=True)
p.add_argument('--language',choices=['English','Chinese'],default='English');p.add_argument('--model-family',choices=['parakeet','qwen'],default='parakeet')
a=p.parse_args();a.output.mkdir(parents=True,exist_ok=False)
cases=[v for v in json.loads(a.source_report.read_text())['cases'] if v['phase']=='prepared-stream' and v['language']==a.language]
r={'scope':'Generated-audio control, target TTS text is not manually audited acoustic ground truth. No TTS running concurrently. CPU; Parakeet uses realtime streaming, Qwen uses batch. No playback/network.','runs':[]}
def words(s):return [c.lower() for c in s if c.isalnum()] if a.language=='Chinese' else re.findall('[a-z0-9]+',s.lower())
def edits(x,y):
 row=list(range(len(y)+1))
 for i,w in enumerate(x,1):
  new=[i]
  for j,z in enumerate(y,1):new.append(min(new[-1]+1,row[j]+1,row[j-1]+(w!=z)))
  row=new
 return row[-1]
for case in cases:
 wav=a.source_report.parent/case['file'];audio,rate=sf.read(wav);pcm=a.output/(case['id']+'.f32');resample_poly(audio,16000,rate).astype('<f4').tofile(pcm)
 for right in ([13,3] if a.model_family=='parakeet' else [-1]):
  process=subprocess.run([str(a.worker),str(a.model),str(pcm),('zh' if a.language=='Chinese' else 'auto'),'cpu',str(right)],input=('run\nexit\n' if a.model_family=='qwen' else 'stream\nexit\n'),capture_output=True,text=True,timeout=90,check=True)
  rows=[json.loads(line) for line in process.stdout.splitlines()];updates=rows[1:]
  if not updates or updates[-1]['kind']!=('result' if a.model_family=='qwen' else 'stream-done') or any(v.get('status',0)!=0 for v in rows):raise RuntimeError('Stream failed')
  truth=words(case['text']);hyp=words(updates[-1]['text']);previous='';violations=0
  for v in updates:
   violations+=not v.get('committed','').startswith(previous);previous=v.get('committed','')
  r['runs'].append({'id':case['id'],'right_context':right,'audio_sha256':hashlib.sha256(wav.read_bytes()).hexdigest(),'duration_seconds':len(audio)/rate,'target_text':case['text'],'updates':updates,'edits_vs_tts_target':edits(truth,hyp),'target_units':len(truth),'unit':'character' if a.language=='Chinese' else 'word','commit_prefix_violations':violations if a.model_family=='parakeet' else None,'mode':'batch' if a.model_family=='qwen' else 'stream','first_commit_seconds':next((v['at_seconds'] for v in updates if v.get('committed')),None)})
  (a.output/'report.json').write_text(json.dumps(r,ensure_ascii=False,indent=2))
print(json.dumps([{k:v for k,v in x.items() if k not in ['updates','target_text','audio_sha256']} for x in r['runs']],indent=2))
