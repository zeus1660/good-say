import assert from 'node:assert/strict';
import { test } from 'node:test';
import { VoiceResourcePolicy } from '../src/services/voiceResourcePolicy.ts';
import { VoiceSessionOwner } from '../src/services/voiceSessionOwner.ts';

const tick = () => new Promise((resolve) => setImmediate(resolve));
function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}
function harness() {
  const waiters = [];
  const events = [];
  const cancellations = [];
  const playback = [];
  let flushes = 0;
  let prepares = 0;
  let releases = 0;
  const provider = {
    id: 'local',
    async *synthesize(_request, _signal) {
      while (true) {
        const next = events.length ? events.shift() : await new Promise((resolve) => waiters.push(resolve));
        yield next;
        if (next.kind === 'completed') return;
      }
    },
    async cancel(sessionId, generation) { cancellations.push([sessionId, generation]); },
  };
  const sink = {
    async enqueue(event) { playback.push(event); },
    async flush() { flushes++; playback.length = 0; },
  };
  const model = {
    async prepare() { prepares++; },
    async release() { releases++; },
  };
  const owner = new VoiceSessionOwner('s1', provider, sink, model);
  const send = (event) => {
    if (waiters.length) waiters.shift()(event);
    else events.push(event);
  };
  return { owner, provider, sink, model, send, playback, cancellations,
    get flushes() { return flushes; },
    get prepares() { return prepares; },
    get releases() { return releases; },
  };
}
const request = (utteranceId) => ({ provider: 'local', modelId: 'bf16', voiceId: 'my-voice',
  text: '你好', language: 'zh', utteranceId });
const audio = (utteranceId, generation, sequence = 0) => ({ kind: 'audio', sessionId: 's1', utteranceId,
  generation, sequence, encoding: 'pcm-s16le', sampleRate: 24000, channels: 1, pcm: new Uint8Array([0, 0]) });
const done = (utteranceId, generation) => ({ kind: 'completed', sessionId: 's1', utteranceId, generation });

test('policy requires fresh stable normal samples and rejects prior generations', () => {
  const policy = new VoiceResourcePolicy('s1');
  assert.equal(policy.observe({ monotonicSeconds: 0, pressure: 1, swapUsedMiB: 100 }).action, 'continue');
  assert.equal(policy.observe({ monotonicSeconds: 2, pressure: 4, swapUsedMiB: 100 }).action, 'pause');
  assert.equal(policy.acceptsAudio('s1', 0), false);
  for (let time = 4; time < 20; time += 2) {
    assert.equal(policy.observe({ monotonicSeconds: time, pressure: 1, swapUsedMiB: 100 }).action, 'hold');
  }
  assert.equal(policy.observe({ monotonicSeconds: 20, pressure: 1, swapUsedMiB: 100 }).action, 'resume');
  assert.equal(policy.generation, 2);
  assert.equal(policy.acceptsAudio('s1', 0), false);
  assert.equal(policy.acceptsAudio('s1', 2), true);
});

test('monitor failure and sustained warning fail closed; resume is limited', () => {
  const missing = new VoiceResourcePolicy('s1');
  assert.equal(missing.observe({ monotonicSeconds: 0, pressure: null, swapUsedMiB: null }).action, 'pause');
  const warning = new VoiceResourcePolicy('s1');
  assert.equal(warning.observe({ monotonicSeconds: 0, pressure: 2, swapUsedMiB: 100 }).action, 'continue');
  assert.equal(warning.observe({ monotonicSeconds: 4, pressure: 2, swapUsedMiB: 100 }).action, 'pause');
  for (let time = 6; time <= 22; time += 2) {
    warning.observe({ monotonicSeconds: time, pressure: 1, swapUsedMiB: 100 });
  }
  assert.equal(warning.state, 'running');
  assert.equal(warning.observe({ monotonicSeconds: 24, pressure: 4, swapUsedMiB: 100 }).action, 'pause');
  for (let time = 26; time <= 60; time += 2) {
    assert.equal(warning.observe({ monotonicSeconds: time, pressure: 1, swapUsedMiB: 100 }).action, 'hold');
  }
  assert.equal(warning.state, 'paused');
});

test('pause flushes voice, keeps external captions, then admits only new generation', async () => {
  const h = harness();
  const captions = [{ source: '你好', translated: 'Hello' }];
  await h.owner.start();
  const first = h.owner.speak(request('u1'));
  h.send(audio('u1', 0));
  await tick();
  assert.equal(h.playback.length, 1);
  const pause = h.owner.observeResource({ monotonicSeconds: 0, pressure: 4, swapUsedMiB: 100 });
  assert.equal(h.owner.state, 'paused');
  assert.equal((await pause).action, 'pause');
  assert.equal(h.flushes, 1);
  assert.deepEqual(h.cancellations, [['s1', 0]]);
  assert.equal(h.releases, 1);
  h.send(audio('u1', 0, 1)); // A provider may yield after acknowledging cancellation.
  assert.equal(await first, 'canceled');
  assert.equal(h.playback.length, 0);
  assert.deepEqual(captions, [{ source: '你好', translated: 'Hello' }]);
  for (let time = 2; time <= 18; time += 2) {
    await h.owner.observeResource({ monotonicSeconds: time, pressure: 1, swapUsedMiB: 100 });
  }
  assert.equal(h.owner.state, 'ready');
  assert.equal(h.prepares, 2);
  const second = h.owner.speak(request('u2'));
  h.send(audio('u2', 2));
  h.send(done('u2', 2));
  assert.equal(await second, 'completed');
  assert.equal(h.playback.length, 1);
  await h.owner.stop();
});

test('pause waits for an in-flight sink write, then flushes it', async () => {
  const h = harness();
  const gate = deferred();
  const entered = deferred();
  h.sink.enqueue = async (event) => { h.playback.push(event); entered.resolve(); await gate.promise; };
  await h.owner.start();
  const speech = h.owner.speak(request('u1'));
  h.send(audio('u1', 0));
  await entered.promise;
  const pause = h.owner.observeResource({ monotonicSeconds: 0, pressure: 4, swapUsedMiB: 100 });
  assert.equal(h.owner.state, 'paused');
  gate.resolve();
  await pause;
  h.send(done('u1', 0));
  assert.equal(await speech, 'canceled');
  assert.equal(h.playback.length, 0);
  assert.equal(h.flushes, 1);
  await h.owner.stop();
});

test('malformed block fails closed and flushes playback', async () => {
  const h = harness();
  await h.owner.start();
  const speech = h.owner.speak(request('bad'));
  h.send(audio('bad', 0, 2));
  assert.equal(await speech, 'failed');
  assert.equal(h.owner.state, 'failed');
  assert.match(h.owner.lastError, /Invalid synthesis audio block/);
  assert.equal(h.flushes, 1);
  assert.equal(await h.owner.speak(request('later')), 'unavailable');
  await h.owner.stop();
});

test('only one synthesis runs; stopped session cannot resume', async () => {
  const h = harness();
  await h.owner.start();
  const speech = h.owner.speak(request('u1'));
  assert.equal(await h.owner.speak(request('u2')), 'busy');
  await h.owner.stop();
  h.send(done('u1', 0));
  assert.equal(await speech, 'canceled');
  assert.equal((await h.owner.observeResource({ monotonicSeconds: 30, pressure: 1, swapUsedMiB: 0 })).action, 'hold');
  assert.equal(await h.owner.speak(request('u3')), 'unavailable');
});

test('pause and stop during model preparation release once and never reprepare', async () => {
  const h = harness();
  const gate = deferred();
  const entered = deferred();
  h.model.prepare = async () => { entered.resolve(); await gate.promise; };
  const start = h.owner.start();
  await entered.promise;
  const pause = h.owner.observeResource({ monotonicSeconds: 0, pressure: 4, swapUsedMiB: 100 });
  const stop = h.owner.stop();
  gate.resolve();
  await Promise.all([start, pause, stop]);
  assert.equal(h.owner.state, 'stopped');
  assert.equal(h.releases, 1);
  assert.equal((await h.owner.observeResource({ monotonicSeconds: 30, pressure: 1, swapUsedMiB: 100 })).action, 'hold');
});
