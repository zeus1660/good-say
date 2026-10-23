import unittest,random
from mac_audio_endpoints import plan_energy_endpoints
class EndpointChecks(unittest.TestCase):
 def test_empty(self):self.assertEqual(plan_energy_endpoints([]),[])
 def test_continuous_forced_limit(self):self.assertEqual(plan_energy_endpoints([0.1]*100000),[(0,96000,'max-duration'),(96000,100000,'end-of-input')])
 def test_partial_frame(self):self.assertEqual(plan_energy_endpoints([0.1]*319),[(0,319,'end-of-input')])
 def test_quiet_boundary(self):self.assertEqual(plan_energy_endpoints([0.1]*32000+[0.0]*3840),[(0,35840,'pause')])
 def test_invalid_parameters(self):
  for kwargs in [{'min_seconds':0},{'max_seconds':11},{'pause_seconds':float('nan')},{'rms_threshold':0}]:
   with self.subTest(kwargs=kwargs),self.assertRaises(ValueError):plan_energy_endpoints([],**kwargs)
 def test_nonfinite(self):
  for v in [float('nan'),float('inf'),-float('inf')]:
   with self.assertRaises(ValueError):plan_energy_endpoints([v])
 def test_coverage_and_causality(self):
  random.seed(1);pcm=[random.choice([0.0,0.0,0.1]) for _ in range(110123)]
  full=plan_energy_endpoints(pcm,min_seconds=.5,max_seconds=1)
  self.assertEqual(full[0][0],0);self.assertEqual(full[-1][1],len(pcm))
  self.assertTrue(all(a[1]==b[0] for a,b in zip(full,full[1:])))
  for boundary in [16000,50000,90000]:
   prefix=plan_energy_endpoints(pcm[:boundary],min_seconds=.5,max_seconds=1)
   self.assertEqual([v for v in prefix if v[2]!='end-of-input'],[v for v in full if v[1]<=boundary and v[2]!='end-of-input'])
if __name__=='__main__':unittest.main()
