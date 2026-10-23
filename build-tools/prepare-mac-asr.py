"""Download a pinned public GGUF from saved HF metadata, then verify SHA256."""
import argparse,concurrent.futures,hashlib,json,os,re,time,urllib.request
from pathlib import Path
import truststore
truststore.inject_into_ssl()
p=argparse.ArgumentParser(description=__doc__);p.add_argument('--metadata',type=Path,required=True);p.add_argument('--filename',required=True);a=p.parse_args()
if Path(a.filename).name!=a.filename:raise ValueError('Expected a filename')
d=json.loads(a.metadata.read_text());revision=d['sha']
if not re.fullmatch('[0-9a-f]{40}',revision):raise ValueError('Expected pinned revision')
v=next(v for v in d['siblings'] if v['rfilename']==a.filename);size=v['size'];expected=v['lfs']['sha256'];root=a.metadata.parent;dest=root/a.filename
if dest.exists():
 with dest.open('rb') as f:assert hashlib.file_digest(f,'sha256').hexdigest()==expected
 print('Existing model verified');raise SystemExit
url=f"https://huggingface.co/{d['id']}/resolve/{revision}/{a.filename}"
part=root/(a.filename+'.part');fd=os.open(part,os.O_RDWR|os.O_CREAT,0o600);os.ftruncate(fd,size);started=time.monotonic()
def fetch(span):
 start,end=span
 for attempt in range(3):
  try:
   request=urllib.request.Request(url+'?download=true&part='+str(start),headers={'Range':f'bytes={start}-{end}'})
   with urllib.request.urlopen(request,timeout=45) as response:
    if response.status!=206 or response.headers.get('Content-Range')!=f'bytes {start}-{end}/{size}':raise RuntimeError('Range mismatch')
    pos=start
    while pos<=end:
     data=response.read(min(1024**2,end-pos+1))
     if not data:raise RuntimeError('Short range')
     if os.pwrite(fd,data,pos)!=len(data):raise RuntimeError('Short write')
     pos+=len(data)
   return
  except Exception:
   if attempt==2:raise
   time.sleep(attempt+1)
try:
 step=32*1024**2;spans=[(s,min(s+step-1,size-1)) for s in range(0,size,step)]
 with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
  done=0
  for future in concurrent.futures.as_completed([pool.submit(fetch,v) for v in spans]):
   future.result();done+=1
   if done%10==0 or done==len(spans):print('Ranges verified',done,'/',len(spans),flush=True)
 os.fsync(fd)
 with part.open('rb') as f:actual=hashlib.file_digest(f,'sha256').hexdigest()
 if actual!=expected:raise RuntimeError('Final model hash mismatch')
finally:os.close(fd)
part.rename(dest)
(root/'goodsay-model-source.json').write_text(json.dumps({'repo_id':d['id'],'revision':revision,'file':a.filename,'bytes':size,'sha256':actual,'license':d.get('cardData',{}).get('license')},indent=2));print('Downloaded and SHA256 verified in seconds',round(time.monotonic()-started,2),flush=True)
