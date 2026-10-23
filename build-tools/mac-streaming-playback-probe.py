"""Mac P0 isolated MLX worker -> PCM playback -> cancellation probe.
No microphone, network or product UI integration. Optional local reference voice.
"""
import argparse
from datetime import datetime, timezone
import importlib.util
import json
import multiprocessing
from pathlib import Path
import platform
import time
import traceback


def worker(connection, model_dir, reference_audio=None, reference_text=None):
    voice_session = None
    try:
        import mlx.core as mx
        import numpy as np
        import importlib.metadata
        import resource
        from mlx_audio.tts.utils import load_model
        start = time.perf_counter()
        model = load_model(model_dir)
        mx.synchronize()
        load_seconds = time.perf_counter() - start
        if reference_audio:
            from mac_qwen_session import PreparedQwenVoice
            voice_session = PreparedQwenVoice(model, reference_audio, reference_text)
        connection.send({'kind': 'ready', 'load_seconds': load_seconds,
                         'reference_prepare_seconds': voice_session.prepare_seconds if voice_session else None,
                         'sample_rate': int(model.sample_rate),
                         'packages': {name: importlib.metadata.version(name) for name in ['mlx', 'mlx-audio', 'numpy', 'transformers']}})
        while True:
            command = connection.recv()
            if command['kind'] == 'exit':
                break
            if command['kind'] != 'generate':
                continue
            generation = command['generation']
            mx.random.seed(command['seed'])
            start = time.perf_counter()
            chunks = 0
            cancelled = False
            iterator = (voice_session.generate(command['text'], command['language'], seed=command['seed'])
                        if voice_session else model.generate(text=command['text'], lang_code=command['language'],
                                      stream=True, streaming_interval=0.5, verbose=False, max_tokens=512))
            for chunk in iterator:
                mx.eval(chunk.audio)
                audio = np.asarray(chunk.audio, dtype=np.float32).reshape(-1).copy()
                if audio.size:
                    if not np.isfinite(audio).all():
                        raise ValueError('Non-finite model audio')
                    connection.send({'kind': 'chunk', 'generation': generation, 'audio': audio,
                                     'sample_rate': int(chunk.sample_rate), 'produced_at': time.perf_counter()})
                    chunks += 1
                # A running model operation may finish after the parent cancels.
                # Parent rejects that old-generation chunk independently of this check.
                if connection.poll():
                    control = connection.recv()
                    if control['kind'] == 'exit':
                        iterator.close()
                        return
                    if control['kind'] == 'cancel' and control['generation'] == generation:
                        cancelled = True
                        break
            if cancelled:
                iterator.close()
                # This pinned model decoder holds chunk state; clear it after cancellation.
                model.speech_tokenizer.decoder.reset_streaming_state()
            connection.send({'kind': 'done', 'generation': generation, 'cancelled': cancelled,
                             'chunks': chunks, 'seconds': time.perf_counter() - start,
                             'peak_mlx_memory_bytes': mx.get_peak_memory(),
                             'peak_worker_rss_bytes': resource.getrusage(resource.RUSAGE_SELF).ru_maxrss})
    except Exception as error:
        try:
            connection.send({'kind': 'error', 'message': str(error), 'type': type(error).__name__})
        except (BrokenPipeError, EOFError):
            pass
        traceback.print_exc()
    finally:
        if voice_session is not None:
            voice_session.close()
        connection.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--model-dir', type=Path, required=True)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--play', action='store_true')
    parser.add_argument('--reference-audio', type=Path)
    parser.add_argument('--reference-text-file', type=Path)
    parser.add_argument('--device', type=int)
    parser.add_argument('--gain', type=float, default=0.08)
    args = parser.parse_args()
    if platform.system() != 'Darwin' or not args.play or not 0 < args.gain <= 0.2:
        parser.error('Requires macOS, explicit --play and gain (0, 0.2].')
    if not args.model_dir.is_dir():
        parser.error('A downloaded local model is required.')
    if bool(args.reference_audio) != bool(args.reference_text_file):
        parser.error('Provide both reference audio and transcript.')
    reference_text = args.reference_text_file.read_text().strip() if args.reference_text_file else None
    if reference_text is not None and not reference_text:
        parser.error('Reference transcript is empty.')
    import os
    os.environ['HF_HUB_OFFLINE'] = '1'
    os.environ['TRANSFORMERS_OFFLINE'] = '1'
    import sounddevice as sd
    spec = importlib.util.spec_from_file_location('playback_probe', Path(__file__).with_name('mac-playback-probe.py'))
    playback = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(playback)
    queue = playback.GenerationQueue()
    args.output.mkdir(parents=True, exist_ok=False)
    report = {'started_at': datetime.now(timezone.utc).isoformat(), 'audio_played': True,
              'mode': 'reference-clone-streaming-probe' if args.reference_audio else 'unconditioned-technical-probe',
              'reference_audio_used': bool(args.reference_audio), 'reference_uploaded': False,
              'microphone_opened': False, 'network_enabled': False, 'gain': args.gain,
              'scope': 'Isolated MLX worker and driver playback. Quality requires user listening. No ASR/translation concurrency, AEC or acoustic latency measurement.',
              'result': 'running', 'events': [], 'requests': [], 'late_chunks_rejected': 0,
              'peak_application_queued_frames': 0, 'platform': platform.platform()}
    source_file = args.model_dir / 'goodsay-model-source.json'
    if source_file.is_file():
        report['model_source'] = json.loads(source_file.read_text())
    def save():
        (args.output / 'report.json').write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n')
    save()
    context = multiprocessing.get_context('spawn')
    parent, child = context.Pipe()
    process = context.Process(target=worker, args=(child, str(args.model_dir.resolve()), str(args.reference_audio.resolve()) if args.reference_audio else None, reference_text))
    stream = None
    done = {}
    first_received = {}
    start = time.perf_counter()
    try:
        process.start()
        child.close()
        if not parent.poll(60):
            raise TimeoutError('Model did not load in 60 seconds.')
        ready = parent.recv()
        if ready['kind'] != 'ready':
            raise RuntimeError(str(ready))
        report['model_load_seconds'] = ready['load_seconds']
        report['packages'] = ready['packages']
        report['reference_prepare_seconds'] = ready['reference_prepare_seconds']
        report['worker_ready_seconds'] = time.perf_counter() - start
        rate = ready['sample_rate']
        report['sample_rate'] = rate
        device = sd.query_devices(device=args.device, kind='output')
        report['output_device'] = device['name']
        sd.check_output_settings(device=args.device, channels=1, samplerate=rate, dtype='float32')
        stream = sd.OutputStream(device=args.device, samplerate=rate, channels=1, dtype='float32',
                                 blocksize=256, latency='low', callback=queue.callback)
        stream.start()
        report['reported_output_latency_seconds'] = stream.latency
        def receive():
            if not parent.poll(0.005):
                if not process.is_alive():
                    raise RuntimeError('Model worker exited unexpectedly.')
                return
            message = parent.recv()
            kind = message['kind']
            if kind == 'error':
                raise RuntimeError(f"{message['type']}: {message['message']}")
            generation = message.get('generation')
            if kind == 'chunk':
                if message['sample_rate'] != rate:
                    raise ValueError('Model sample rate changed during playback.')
                first_received.setdefault(generation, time.perf_counter())
                accepted = queue.submit(generation, message['audio'] * args.gain)
                if not accepted:
                    report['late_chunks_rejected'] += 1
                else:
                    with queue.lock:
                        queued_frames = sum(len(x) for x in queue.queue) - queue.offset
                    report['peak_application_queued_frames'] = max(report['peak_application_queued_frames'], queued_frames)
                report['events'].append({'kind': 'chunk', 'generation': generation,
                                         'frames': len(message['audio']), 'accepted': accepted})
            elif kind == 'done':
                done[generation] = message
                queue.finish(generation)
                report['events'].append(message)
            save()
        def wait_until(predicate, seconds):
            deadline = time.perf_counter() + seconds
            while time.perf_counter() < deadline:
                if predicate():
                    return
                receive()
            raise TimeoutError('Playback/model stage timed out.')
        def request(generation, text, language):
            requested_at = time.perf_counter()
            report['requests'].append({'generation': generation, 'text': text, 'language': language,
                                       'requested_at_monotonic': requested_at, 'seed': 0})
            queue.expect(generation)
            parent.send({'kind': 'generate', 'generation': generation, 'text': text, 'language': language, 'seed': 0})
            return requested_at
        old = queue.generation
        requested = request(old, '如果模型正在加载，先显示原文和译文，等声音准备好后再开始播放，同时保留停止当前一句和清空待播队列的操作。', 'Chinese')
        wait_until(lambda: old in queue.first_output, 30)
        report['first_request_to_pcm_seconds'] = first_received[old] - requested
        report['first_request_to_output_callback_seconds'] = queue.first_output[old]['callback_monotonic'] - requested
        report['playback_began_before_old_generation_finished'] = old not in done
        # Keep consuming model chunks while the first voice starts, then interrupt.
        deadline = time.perf_counter() + 0.2
        while time.perf_counter() < deadline:
            receive()
        fresh, removed = queue.cancel()
        old_rendered = queue.rendered_frames.get(old, 0)
        cancelled_at = queue.cancel_at
        parent.send({'kind': 'cancel', 'generation': old})
        stream.abort()
        report['cancel_to_driver_abort_ack_seconds'] = time.perf_counter() - cancelled_at
        report['cancelled_queued_frames'] = removed
        wait_until(lambda: old in done, 20)
        report['cancel_to_worker_done_seconds'] = time.perf_counter() - cancelled_at
        report['worker_cancel_observed'] = done[old]['cancelled']
        stream.start()
        next_requested = request(fresh, 'Hello, we can continue the conversation now.', 'English')
        wait_until(lambda: fresh in done and not queue.queue, 30)
        if fresh not in queue.first_output:
            raise RuntimeError('New-generation audio never reached output.')
        report['next_request_to_pcm_seconds'] = first_received[fresh] - next_requested
        report['next_request_to_output_callback_seconds'] = queue.first_output[fresh]['callback_monotonic'] - next_requested
        time.sleep(float(stream.latency) + 256 / rate + 0.05)
        report['old_generation_frames_after_cancel'] = queue.rendered_frames.get(old, 0) - old_rendered
        report['peak_application_queued_seconds'] = report['peak_application_queued_frames'] / rate
        report['underflow_callbacks'] = queue.underflows
        report['application_silence_frames_while_generating'] = queue.application_silence_frames
        report['application_silence_note'] = 'Frames after first output while worker still producing; includes IPC completion timing and partial final callback, not an acoustic measurement.'
        report['rendered_frames'] = queue.rendered_frames
        report['generations'] = queue.first_output
        if not report['playback_began_before_old_generation_finished']:
            raise AssertionError('Audio was not observed before generation completion.')
        if report['old_generation_frames_after_cancel'] != 0:
            raise AssertionError('Old generation rendered frames after cancellation.')
        if report['cancel_to_driver_abort_ack_seconds'] >= 0.3:
            raise AssertionError('Driver abort acknowledgement exceeded 300ms prototype target.')
        report['result'] = 'streaming output, driver interruption and next generation checks passed; quality/acoustic latency unverified'
        if any(value > 256 for value in queue.application_silence_frames.values()):
            report['continuous_playback'] = 'application silence observed; gapless playback not passed'
        else:
            report['continuous_playback'] = 'no substantial application silence in this short probe; long-session stability unverified'
    except Exception as error:
        report['result'] = 'failed'
        report['error_type'] = type(error).__name__
        report['error'] = str(error)
        raise
    finally:
        if stream is not None:
            try:
                stream.abort()
            finally:
                stream.close()
        if process.pid is not None:
            if process.is_alive():
                try:
                    parent.send({'kind': 'exit'})
                except (BrokenPipeError, EOFError):
                    pass
                process.join(3)
            if process.is_alive():
                process.terminate()
                process.join(3)
                report['worker_forced_shutdown'] = True
            report['worker_exit_code'] = process.exitcode
        parent.close()
        report['finished_at'] = datetime.now(timezone.utc).isoformat()
        save()
        print(json.dumps({key: value for key, value in report.items() if key != 'events'}, ensure_ascii=False, indent=2))


if __name__ == '__main__':
    main()
