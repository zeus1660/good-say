"""Audit recorded batch results; script alignment is not manually verified ASR accuracy."""
import argparse,json,statistics
from pathlib import Path
p=argparse.ArgumentParser(description=__doc__);p.add_argument('--batch',type=Path,required=True);p.add_argument('--reference-text',type=Path,required=True);a=p.parse_args()
def clean(s):return ''.join(c.lower() for c in s if c.isalnum())
def edits(x,y):
 row=list(range(len(y)+1))
 for i,c in enumerate(x,1):
  v=[i]
  for j,d in enumerate(y,1):v.append(min(v[-1]+1,row[j]+1,row[j-1]+(c!=d)))
  row=v
 return row[-1]
def summary(values):return {'min':min(values),'median':statistics.median(values),'max':max(values)} if values else None
batch=json.loads((a.batch/'batch-report.json').read_text());ref=clean(a.reference_text.read_text());r={'result':batch['result'],'quality_scope':'Character differences against saved reading script; actual audio not manually transcribed. No formal CER claim.','reference_characters':len(ref),'stages':[]};expected=None
for stage in batch['stages']:
 source=json.loads(Path(stage['report']).read_text());entry={'name':stage['name'],'completed':stage['completed'],'error':source.get('error'),'asr_ready':source.get('asr_ready',source.get('ready')),'asr_exit_code':source.get('asr_exit_code',source.get('exit_code')),'tts_exit_code':source.get('tts_exit_code')}
 rounds=source.get('asr_runs',[{'segments':source.get('runs',[])}]);audits=[]
 for run in rounds:
  segments=run.get('segments',[]);texts=[v['text'] for v in segments]
  if expected is None and segments:expected=texts
  if segments:audits.append({'segments':len(segments),'edits_vs_script':edits(ref,clean(''.join(texts))),'segment_texts_equal_baseline':texts==expected,'first_text_seconds':segments[0]['completed_at_seconds'],'last_result_seconds':segments[-1]['completed_at_seconds'],'max_submit_lag_seconds':max(v['submitted_at_seconds']-v['audio_end_seconds'] for v in segments)})
 entry['round_audits']=audits;tts=source.get('tts_runs',[])
 entry['tts_rounds']=len(tts)
 for key in ['first_pcm_seconds','rtf','generation_seconds','trace_minimum_start_buffer_seconds','active_mlx_bytes','cache_mlx_bytes']:entry[key]=summary([v[key] for v in tts if key in v])
 entry['swap_before']=source.get('swap_before');entry['swap_after']=source.get('swap_after');r['stages'].append(entry)
(a.batch/'summary.json').write_text(json.dumps(r,ensure_ascii=False,indent=2));print(json.dumps(r,ensure_ascii=False,indent=2))
