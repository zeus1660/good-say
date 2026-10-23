"""Compare BF16 streaming block sizes with one fixed prepared voice; offline, no playback."""
import argparse,json,os,time
from pathlib import Path
os.environ['HF_HUB_OFFLINE']='1'
os.environ['TRANSFORMERS_OFFLINE']='1'
import mlx.core as mx
import numpy as np
import soundfile as sf
from mlx_audio.tts.utils import load_model
from mac_qwen_session import PreparedQwenVoice
p=argparse.ArgumentParser(description=__doc__)
p.add_argument('--model-dir',type=Path,required=True)
p.add_argument('--reference-audio',type=Path,required=True)
p.add_argument('--reference-text-file',type=Path,required=True)
p.add_argument('--output',type=Path,required=True)
p.add_argument('--long',action='store_true')
p.add_argument('--intervals',type=float,nargs='+',default=[0.24,0.5,1.0])
a=p.parse_args()
if any(not 0.08 <= interval <= 2 for interval in a.intervals):p.error('Intervals must be in [0.08, 2] seconds')
a.output.mkdir(parents=True,exist_ok=False)
r={'result':'running','reference_uploaded':False,'audio_played':False,'microphone_opened':False,'cases':[],
 'scope':'Single run per interval/text; warm model, same seed and sampling defaults. Chunk tuning only, not a quality or long-session pass.'}
def save(): (a.output/'report.json').write_text(json.dumps(r,ensure_ascii=False,indent=2))
session=None
save()
try:
 model=load_model(str(a.model_dir))
 session=PreparedQwenVoice(model,a.reference_audio,a.reference_text_file.read_text().strip())
 r['model_source']=json.loads((a.model_dir/'goodsay-model-source.json').read_text())
 r['reference_sha256']=session.reference_sha256
 for c in session.generate('你好，我们现在开始会议。','Chinese'): mx.eval(c.audio)
 cases=[('zh-negation','Chinese','我不是要求今天发布，而是要求今天完成检查。'),
        ('en-negation','English','I am not asking for a release today. I am asking for the checks to be completed today.')]
 if a.long:
  cases=[('zh-long','Chinese','在跨语言交流中，我们希望每个人都能用自然的声音表达自己的想法。系统先显示听到的原文，再补充翻译，最后播放译声。对方开始说话时，正在播放的声音应该及时停止，字幕仍然保留。如果网络暂时中断，本地功能应当继续工作。今天的测试只检查本机生成速度，不代表所有会议场景都已经完成验证。我们会逐项记录结果，再决定下一步的改进。'),
         ('en-long','English','When people speak different languages, a conversation should still feel natural. The system first shows the original words, then adds the translation and prepares the spoken response. If another person starts speaking, the current voice should stop while the subtitles remain visible. Local features should continue working when the network is unavailable. This recording checks how quickly one computer can produce a longer passage. It does not prove that every meeting scenario is ready. We will review the results carefully and improve the parts that still need attention.')]
 for interval in a.intervals:
  for name,language,text in cases:
   t=time.perf_counter();chunks=[];events=[];rate=None
   for c in session.generate(text,language,interval=interval,max_tokens=768 if a.long else 512):
    mx.eval(c.audio);data=np.asarray(c.audio,dtype=np.float32).reshape(-1).copy()
    if not len(data):continue
    if not np.isfinite(data).all():raise ValueError('Invalid PCM')
    if rate is not None and rate!=int(c.sample_rate):raise ValueError('Sample rate changed')
    rate=int(c.sample_rate);chunks.append(data)
    events.append({'at':time.perf_counter()-t,'seconds':len(data)/rate})
   elapsed=time.perf_counter()-t
   if not chunks:raise ValueError('No audio')
   data=np.concatenate(chunks);seconds=len(data)/rate
   previous=0;minimum=0
   for e in events:minimum=max(minimum,e['at']-previous);previous+=e['seconds']
   file=f'interval-{interval}-{name}.wav';sf.write(a.output/file,data,rate,subtype='PCM_16')
   entry={'interval':interval,'id':name,'text':text,'file':file,'first_pcm_seconds':events[0]['at'],
    'seconds':seconds,'generation_seconds':elapsed,'rtf':elapsed/seconds,'chunks':events,
    'steady_rtf_after_first_chunk':(events[-1]['at']-events[0]['at'])/(seconds-events[0]['seconds']) if len(events)>1 else None,
    'retrospective_gapless_start_delay_seconds':minimum,'peak_mlx_bytes':mx.get_peak_memory()}
   r['cases'].append(entry);save()
   print(json.dumps({k:entry[k] for k in ['interval','id','first_pcm_seconds','rtf','seconds']}),flush=True)
 r['result']='generated; user quality review and repeated stability measurements still required'
except BaseException as e:r['result']='failed';r['error']=repr(e);raise
finally:
 if session:session.close()
 save()
