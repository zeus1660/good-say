"""Experimental voice admission policy. No OS/model actions; caller handles events.
Not wired to the client. Thresholds require sustained-load validation.
A pause invalidates old audio; resumption requires fresh normal-pressure samples.
"""
from dataclasses import dataclass
import math

@dataclass(frozen=True)
class Decision:
    action: str
    reason: str
    generation: int

class VoiceResourcePolicy:
    def __init__(self, session_id, *, swap_growth_mib=1536, stable_seconds=15, cooldown_seconds=10, max_auto_resumes=1):
        values=(swap_growth_mib,stable_seconds,cooldown_seconds)
        if not isinstance(session_id,str) or not session_id.strip() or any(not isinstance(v,(int,float)) or not math.isfinite(v) for v in values) or swap_growth_mib<=0 or stable_seconds<5 or cooldown_seconds<0 or type(max_auto_resumes) is not int or max_auto_resumes<0:raise ValueError('invalid policy')
        self.session_id=session_id;self.state='running';self.generation=0
        self.swap_limit=swap_growth_mib;self.stable_seconds=stable_seconds;self.cooldown=cooldown_seconds;self.remaining=max_auto_resumes
        self.last_time=None;self.last_swap=None;self.baseline=None;self.stable_since=None;self.warning_since=None;self.paused_at=None
    def _pause(self, now, reason):
        if self.state=='running':
            self.state='paused';self.generation+=1;self.paused_at=now;self.stable_since=None
            return Decision('pause',reason,self.generation)
        self.stable_since=None
        return Decision('hold',reason,self.generation)
    def observe(self, now, pressure, swap_used_mib):
        if self.state=='stopped':return Decision('hold','session stopped',self.generation)
        if not isinstance(now,(int,float)) or not math.isfinite(now) or (self.last_time is not None and now<=self.last_time):
            return Decision('ignore','stale or invalid timestamp',self.generation)
        gap=None if self.last_time is None else now-self.last_time
        self.last_time=now
        if pressure not in (1,2,4) or not isinstance(swap_used_mib,(int,float)) or not math.isfinite(swap_used_mib) or swap_used_mib<0:
            self.last_swap=None
            return self._pause(now,'memory monitor unavailable')
        if self.baseline is None:self.baseline=swap_used_mib
        rate=0 if self.last_swap is None or gap is None else (swap_used_mib-self.last_swap)/gap
        self.last_swap=swap_used_mib
        if gap is not None and gap>5:self.stable_since=None;self.warning_since=None
        if pressure==2:
            if self.warning_since is None:self.warning_since=now
        else:self.warning_since=None
        if self.state=='running':
            if pressure==4:return self._pause(now,'critical memory pressure')
            if swap_used_mib-self.baseline>self.swap_limit:return self._pause(now,'swap growth limit')
            if self.warning_since is not None and now-self.warning_since>=4:return self._pause(now,'sustained memory warning')
            return Decision('continue','within resource budget',self.generation)
        # Swap need not shrink. Require normal pressure and a stable rate instead.
        if pressure!=1 or rate>8:
            self.stable_since=None
            return Decision('hold','resources not stable',self.generation)
        if self.stable_since is None:self.stable_since=now
        if self.remaining>0 and now-self.stable_since>=self.stable_seconds and now-self.paused_at>=self.cooldown:
            self.remaining-=1;self.state='running';self.generation+=1;self.baseline=swap_used_mib;self.stable_since=None;self.warning_since=None
            return Decision('resume','stable resources after cooldown',self.generation)
        return Decision('hold','waiting for stable samples or explicit new session',self.generation)
    def accepts_audio(self, session_id, generation):
        return self.state=='running' and self.session_id==session_id and self.generation==generation
    def stop(self):
        if self.state!='stopped':self.generation+=1;self.state='stopped'
        return Decision('stop','session stopped',self.generation)
