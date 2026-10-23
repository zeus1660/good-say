import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MeetingVoiceQueue } from '../src/services/meetingVoiceQueue.ts';

const state = (overrides = {}) => ({
  active: true, targetLanguage: 'en', startedAt: 1,
  segments: [], translations: {}, translating: [], failed: [],
  ...overrides,
});
const segment = (index, source = 'mic') => ({ segmentIndex: index, source, text: '原文', version: 1, startMs: index * 1000, endMs: index * 1000 + 500 });

test('partial translation is silent; settled text plays once', () => {
  const queue = new MeetingVoiceQueue();
  const partial = state({ segments: [segment(0)], translations: { 'mic:0': 'Hello' }, translating: ['mic:0'] });
  queue.ingest(partial);
  assert.equal(queue.take(), undefined);
  queue.ingest({ ...partial, translating: [] });
  assert.deepEqual(queue.take(), { key: 'mic:0', text: 'Hello', language: 'en' });
  queue.ingest({ ...partial, translating: [] });
  assert.equal(queue.take(), undefined);
});

test('enabling during a meeting never replays earlier translations', () => {
  const queue = new MeetingVoiceQueue();
  const previous = state({ segments: [segment(0)], translations: { 'mic:0': 'Earlier' } });
  queue.markExisting(previous);
  queue.ingest({ ...previous, segments: [segment(0), segment(1)], translations: { ...previous.translations, 'mic:1': 'New' } });
  assert.equal(queue.take()?.text, 'New');
  assert.equal(queue.take(), undefined);
});

test('dual tracks stay distinct and waiting text is bounded to two', () => {
  const queue = new MeetingVoiceQueue();
  queue.ingest(state({ segments: [segment(0, 'mic'), segment(0, 'system'), segment(1, 'mic')],
    translations: { 'mic:0': 'A', 'system:0': 'B', 'mic:1': 'C' } }));
  assert.equal(queue.skipped, 1);
  assert.deepEqual([queue.take()?.text, queue.take()?.text, queue.take()], ['B', 'C', undefined]);
});

test('inactive, unsupported, failed and overlong text are not voiced', () => {
  const queue = new MeetingVoiceQueue();
  const sample = state({ segments: [segment(0)], translations: { 'mic:0': 'Bonjour' } });
  queue.ingest({ ...sample, active: false });
  queue.ingest({ ...sample, targetLanguage: 'fr' });
  queue.ingest({ ...sample, failed: ['mic:0'] });
  assert.equal(queue.take(), undefined);
  queue.ingest({ ...sample, translations: { 'mic:0': 'x'.repeat(601) } });
  assert.equal(queue.skipped, 1);
  assert.equal(queue.take(), undefined);
});
