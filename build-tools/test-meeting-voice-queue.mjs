import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MeetingVoiceQueue } from '../src/services/meetingVoiceQueue.ts';

const state = (overrides = {}) => ({
  active: true, targetLanguage: 'en', trackTargets: { mic: 'en', system: 'zh' }, startedAt: 1,
  segments: [], translations: {}, completedTranslations: {}, translating: [], failed: [],
  ...overrides,
});
const segment = (index, source = 'mic') => ({ segmentIndex: index, source, text: '原文', version: 1, confirmed: true, startMs: index * 1000, endMs: index * 1000 + 500 });

test('partial translation is silent; settled text plays once', () => {
  const queue = new MeetingVoiceQueue();
  const partial = state({ segments: [segment(0)], translations: { 'mic:0': 'Hello' },
    completedTranslations: { 'mic:0': 1 }, translating: ['mic:0'] });
  queue.ingest(partial);
  assert.equal(queue.take(), undefined);
  queue.ingest({ ...partial, translating: [] });
  const item = queue.take();
  assert.deepEqual({ key: item?.key, text: item?.text, language: item?.language },
    { key: 'mic:0', text: 'Hello', language: 'en' });
  assert.ok(item.estimatedSeconds > 0);
  queue.ingest({ ...partial, translating: [] });
  assert.equal(queue.take(), undefined);
});

test('enabling during a meeting never replays earlier translations', () => {
  const queue = new MeetingVoiceQueue();
  const previous = state({ segments: [segment(0)], translations: { 'mic:0': 'Earlier' },
    completedTranslations: { 'mic:0': 1 } });
  queue.markExisting(previous);
  queue.ingest({ ...previous, segments: [segment(0), segment(1)], translations: { ...previous.translations, 'mic:1': 'New' },
    completedTranslations: { ...previous.completedTranslations, 'mic:1': 1 } });
  assert.equal(queue.take()?.text, 'New');
  assert.equal(queue.take(), undefined);
});

test('dual tracks stay distinct and backlog is reported without dropping speech', () => {
  const queue = new MeetingVoiceQueue();
  queue.ingest(state({ segments: [segment(0, 'mic'), segment(0, 'system'), segment(1, 'mic')],
    translations: { 'mic:0': 'A', 'system:0': 'B', 'mic:1': 'C'.repeat(145) },
    completedTranslations: { 'mic:0': 1, 'system:0': 1, 'mic:1': 1 } }));
  assert.equal(queue.overloaded, true);
  assert.deepEqual([queue.take()?.key, queue.take()?.language, queue.take()?.key, queue.take()],
    ['mic:0', 'zh', 'mic:1', undefined]);
});

test('inactive, unsupported, failed, unconfirmed and incomplete text are not voiced', () => {
  const queue = new MeetingVoiceQueue();
  const sample = state({ segments: [segment(0)], translations: { 'mic:0': 'Bonjour' },
    completedTranslations: { 'mic:0': 1 } });
  queue.ingest({ ...sample, active: false });
  queue.ingest({ ...sample, trackTargets: { mic: 'fr', system: 'zh' } });
  queue.ingest({ ...sample, failed: ['mic:0'] });
  queue.ingest({ ...sample, segments: [{ ...segment(0), confirmed: false }] });
  queue.ingest({ ...sample, completedTranslations: {} });
  assert.equal(queue.take(), undefined);
  queue.ingest(sample);
  assert.equal(queue.take()?.text, 'Bonjour');
});
