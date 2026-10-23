import unittest
from mac_resource_policy import VoiceResourcePolicy
class ResourceChecks(unittest.TestCase):
 def policy(self):return VoiceResourcePolicy('session-a')
 def test_invalid_policy(self):
  for kwargs in [{'swap_growth_mib':float('nan')},{'cooldown_seconds':float('inf')},{'max_auto_resumes':.5},{'stable_seconds':0}]:
   with self.subTest(kwargs=kwargs),self.assertRaises(ValueError):VoiceResourcePolicy('s',**kwargs)
  with self.assertRaises(ValueError):VoiceResourcePolicy('  ')
 def test_critical_pause_rejects_old_audio(self):
  p=self.policy();self.assertTrue(p.accepts_audio('session-a',0));self.assertEqual(p.observe(0,4,1000).action,'pause');self.assertFalse(p.accepts_audio('session-a',0));self.assertFalse(p.accepts_audio('session-a',1))
 def test_recovery_without_swap_shrinking(self):
  p=self.policy();p.observe(0,1,1000);p.observe(2,4,2600)
  for now in range(4,20,2):self.assertEqual(p.observe(now,1,2600).action,'hold')
  self.assertEqual(p.observe(20,1,2600).action,'resume');self.assertEqual(p.generation,2);self.assertFalse(p.accepts_audio('session-a',0));self.assertTrue(p.accepts_audio('session-a',2));self.assertFalse(p.accepts_audio('other',2))
 def test_growth_pauses(self):
  p=self.policy();p.observe(0,1,1000);self.assertEqual(p.observe(2,1,2600).action,'pause')
 def test_sustained_warning(self):
  p=self.policy();self.assertEqual(p.observe(0,2,100).action,'continue');p.observe(2,2,100);self.assertEqual(p.observe(4,2,100).action,'pause')
 def test_missing_monitor(self):
  for pressure,swap in [(None,100),(1,None),(1,float('nan')),(4,-1)]:
   with self.subTest(pressure=pressure,swap=swap):self.assertEqual(self.policy().observe(0,pressure,swap).action,'pause')
 def test_stale_sample_cannot_resume(self):
  p=self.policy();p.observe(4,4,100);self.assertEqual(p.observe(2,1,100).action,'ignore');self.assertEqual(p.state,'paused')
 def test_sparse_samples_reset_stability(self):
  p=self.policy();p.observe(0,4,100);p.observe(2,1,100);self.assertEqual(p.observe(30,1,100).action,'hold');self.assertEqual(p.state,'paused')
 def test_no_reload_loop(self):
  p=self.policy();p.observe(0,4,100)
  for now in range(2,20,2):p.observe(now,1,100)
  self.assertEqual(p.state,'running');self.assertEqual(p.observe(20,4,100).action,'pause')
  for now in range(22,60,2):self.assertEqual(p.observe(now,1,100).action,'hold')
 def test_stop_never_resumes(self):
  p=self.policy();p.stop();self.assertEqual(p.observe(10,1,0).action,'hold');self.assertFalse(p.accepts_audio('session-a',p.generation))
 def test_rising_swap_blocks_recovery(self):
  p=self.policy();p.observe(0,4,100)
  for now in range(2,40,2):self.assertEqual(p.observe(now,1,100+now*16).action,'hold')
if __name__=='__main__':unittest.main()
