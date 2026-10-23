"""Fault injection against the probe driver; no model loaded or audio played."""
import unittest,tempfile,pathlib,subprocess,sys,json,struct
class ProtocolChecks(unittest.TestCase):
 def run_case(self,mode):
  with tempfile.TemporaryDirectory() as directory:
   root=pathlib.Path(directory);worker=root/'fake-worker';pcm=root/'audio.f32';pcm.write_bytes(struct.pack('<f',0))
   body="#!/usr/bin/env python3\nimport sys,json\nprint(json.dumps({'kind':'ready'}),flush=True)\nfor line in sys.stdin:\n if line.strip()=='exit':break\n"
   if mode=='eof':body+=' break\n'
   elif mode=='error':body+=" print(json.dumps({'kind':'error','status':2}),flush=True)\n"
   elif mode=='wrong-kind':body+=" print(json.dumps({'kind':'ready','status':0}),flush=True)\n"
   elif mode=='malformed':body+=" print('invalid-json',flush=True)\n"
   else:body+=" print(json.dumps({'kind':'result','status':0,'text':'example','run_seconds':0}),flush=True)\n"
   worker.write_text(body);worker.chmod(0o700)
   result=subprocess.run([sys.executable,str(pathlib.Path(__file__).with_name('mac-asr-endpoint-probe.py')),'--worker',str(worker),'--model',str(root/'unused.gguf'),'--pcm',str(pcm),'--output',str(root/'result')],capture_output=True,text=True,timeout=10)
   report=json.loads((root/'result/report.json').read_text());self.assertEqual(report['exit_code'],0)
   self.assertEqual(result.returncode==0,mode=='success');self.assertEqual(report['result'],'completed' if mode=='success' else 'failed')
 def test_faults_and_success(self):
  for mode in ['success','eof','error','wrong-kind','malformed']:
   with self.subTest(mode=mode):self.run_case(mode)
if __name__=='__main__':unittest.main()
