"""Exercise the exact JSONL BF16 worker used by the Tauri prototype.

No microphone, playback, cloud access or client window. Saves metadata only.
"""
import argparse
import base64
import hashlib
import json
import os
import select
import subprocess
import time
from pathlib import Path


def main():
    parser = argparse.ArgumentParser()
    for key in ('python', 'worker', 'model-dir', 'reference-dir', 'output'):
        parser.add_argument('--' + key, type=Path, required=True)
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=False)
    report = {'result': 'running', 'scope': 'Real BF16 worker JSONL output/cancel/reload; no Tauri window or playback.',
              'network_used': False, 'reference_uploaded': False, 'runs': [], 'workers': []}
    log = (args.output / 'worker-stderr.log').open('w')
    child = None

    def save():
        (args.output / 'report.json').write_text(json.dumps(report, ensure_ascii=False, indent=2))

    def receive(timeout=90):
        deadline = time.monotonic() + timeout
        while not select.select([child.stdout], [], [], 0.1)[0]:
            if child.poll() is not None:
                raise RuntimeError(f'Worker exited {child.returncode}')
            if time.monotonic() > deadline:
                raise TimeoutError('Worker JSONL timeout')
        line = child.stdout.readline()
        if not line:
            raise RuntimeError(f'Worker EOF {child.poll()}')
        return json.loads(line)

    def start():
        nonlocal child
        started = time.perf_counter()
        child = subprocess.Popen([str(args.python), str(args.worker), '--model-dir', str(args.model_dir),
                                  '--reference-dir', str(args.reference_dir)], stdin=subprocess.PIPE,
                                 stdout=subprocess.PIPE, stderr=log, text=True, bufsize=1,
                                 env={**os.environ, 'HF_HUB_OFFLINE': '1', 'TRANSFORMERS_OFFLINE': '1'})
        ready = receive()
        if ready.get('kind') != 'ready' or ready.get('sampleRate') != 24000:
            raise RuntimeError(f'Bad ready event: {ready}')
        report['workers'].append({'pid': child.pid, 'ready_seconds': time.perf_counter() - started})
        save()

    def stop():
        nonlocal child
        if child is None:
            return
        if child.poll() is None:
            child.kill()
        child.wait(timeout=10)
        if report['workers']:
            report['workers'][-1]['exit_code'] = child.returncode
        child.stdin.close()
        child.stdout.close()
        child = None
        save()

    def generate(utterance, language, text, cancel_after_first=False):
        command = {'kind': 'generate', 'sessionId': 'probe-session', 'utteranceId': utterance,
                   'generation': 0, 'text': text, 'language': language}
        child.stdin.write(json.dumps(command, ensure_ascii=False) + '\n')
        child.stdin.flush()
        started = time.perf_counter()
        digest = hashlib.sha256()
        sequence = 0
        frames = 0
        first = None
        while True:
            event = receive()
            if event.get('kind') == 'error':
                raise RuntimeError(event.get('message'))
            if (event.get('sessionId'), event.get('utteranceId'), event.get('generation')) != (
                    'probe-session', utterance, 0):
                raise RuntimeError('Wrong event identity')
            if event['kind'] == 'completed':
                if cancel_after_first:
                    raise RuntimeError('Long generation completed before cancellation')
                result = {'utterance': utterance, 'language': language, 'chunks': sequence,
                          'audio_seconds': frames / 24000, 'first_pcm_seconds': first,
                          'elapsed_seconds': time.perf_counter() - started,
                          'pcm_sha256': digest.hexdigest()}
                report['runs'].append(result)
                save()
                return result
            if event['kind'] != 'audio' or event['sequence'] != sequence or event['sampleRate'] != 24000 or event['channels'] != 1:
                raise RuntimeError('Invalid PCM event')
            pcm = base64.b64decode(event['pcmBase64'], validate=True)
            if not pcm or len(pcm) % 2:
                raise RuntimeError('Invalid PCM payload')
            first = first if first is not None else time.perf_counter() - started
            digest.update(pcm)
            frames += len(pcm) // 2
            sequence += 1
            if cancel_after_first:
                stopped = time.perf_counter()
                stop()
                result = {'utterance': utterance, 'cancel_after_first_chunk': True,
                          'first_pcm_seconds': first, 'kill_and_wait_seconds': time.perf_counter() - stopped,
                          'chunks_before_cancel': sequence}
                report['runs'].append(result)
                save()
                return result

    try:
        start()
        before = generate('zh-before', 'zh', '你好，我们现在开始会议。')
        generate('en-before', 'en', 'Hello, let us begin the meeting now.')
        generate('cancel', 'zh', '在跨语言交流中，我们希望每个人都能用自然的声音表达自己的想法。系统先显示听到的原文，再补充翻译，最后播放译声。', True)
        start()
        after = generate('zh-after', 'zh', '你好，我们现在开始会议。')
        report['reload_pcm_identical'] = before['pcm_sha256'] == after['pcm_sha256']
        if not report['reload_pcm_identical']:
            raise RuntimeError('PCM changed after process reload')
        report['result'] = 'completed'
    except BaseException as error:
        report['result'] = 'failed'
        report['error'] = repr(error)
        raise
    finally:
        stop()
        log.close()
        save()
        print(json.dumps(report, ensure_ascii=False, indent=2), flush=True)


if __name__ == '__main__':
    main()
