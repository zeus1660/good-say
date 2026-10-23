"""Causal energy-pause planning for offline evaluation; not a speech classifier."""
import math

def plan_energy_endpoints(pcm, *, min_seconds=2, max_seconds=6, pause_seconds=0.24, rms_threshold=0.008):
    if not (math.isfinite(min_seconds) and math.isfinite(max_seconds) and 0.5 <= min_seconds <= max_seconds <= 10):
        raise ValueError('invalid duration bounds')
    if not (math.isfinite(pause_seconds) and 0.1 <= pause_seconds <= 1 and math.isfinite(rms_threshold) and 0 < rms_threshold < 1):
        raise ValueError('invalid pause or threshold')
    segments=[];begin=0;quiet=0
    for offset in range(0,len(pcm),320):
        frame=pcm[offset:offset+320];end=offset+len(frame)
        if any(not math.isfinite(v) for v in frame):raise ValueError('nonfinite PCM')
        rms=math.sqrt(sum(v*v for v in frame)/len(frame))
        quiet=quiet+len(frame) if rms<rms_threshold else 0
        reason='pause' if end-begin>=min_seconds*16000 and quiet>=pause_seconds*16000 else None
        if end-begin>=max_seconds*16000:reason='max-duration'
        if reason:segments.append((begin,end,reason));begin=end;quiet=0
    if begin<len(pcm):segments.append((begin,len(pcm),'end-of-input'))
    return segments
