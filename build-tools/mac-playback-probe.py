"""Mac P0 output-only probe. No microphone capture or network access."""
import argparse
from collections import deque
from datetime import datetime, timezone
import json
import math
from pathlib import Path
import platform
import threading
import time


class GenerationQueue:
    def __init__(self):
        self.lock = threading.Lock()
        self.generation = 0
        self.queue = deque()
        self.offset = 0
        self.first_output = {}
        self.rendered_frames = {}
        self.cancel_at = None
        self.silence_after_cancel_at = None
        self.underflows = 0
        self.rejected = 0
        self.producing = set()
        self.application_silence_frames = {}

    def expect(self, generation):
        with self.lock:
            self.producing.add(generation)

    def finish(self, generation):
        with self.lock:
            self.producing.discard(generation)

    def submit(self, generation, audio):
        with self.lock:
            if generation != self.generation:
                self.rejected += 1
                return False
            self.queue.append(audio)
            return True

    def cancel(self):
        with self.lock:
            removed_frames = sum(len(x) for x in self.queue) - (self.offset if self.queue else 0)
            self.producing.discard(self.generation)
            self.generation += 1
            self.queue.clear()
            self.offset = 0
            self.cancel_at = time.perf_counter()
            self.silence_after_cancel_at = None
            return self.generation, max(0, removed_frames)

    def callback(self, outdata, frames, time_info, status):
        outdata.fill(0)
        with self.lock:
            if status.output_underflow:
                self.underflows += 1
            written = 0
            generation = self.generation
            while self.queue and written < frames:
                audio = self.queue[0]
                count = min(frames - written, len(audio) - self.offset)
                outdata[written:written + count, 0] = audio[self.offset:self.offset + count]
                self.offset += count
                written += count
                if self.offset == len(audio):
                    self.queue.popleft()
                    self.offset = 0
            if generation in self.producing and generation in self.first_output and written < frames:
                self.application_silence_frames[generation] = self.application_silence_frames.get(generation, 0) + frames - written
            if written:
                self.first_output.setdefault(generation, {
                    'callback_monotonic': time.perf_counter(),
                    'driver_current_time': time_info.currentTime,
                    'driver_dac_time': time_info.outputBufferDacTime,
                })
                self.rendered_frames[generation] = self.rendered_frames.get(generation, 0) + written
            elif self.cancel_at is not None and self.silence_after_cancel_at is None:
                self.silence_after_cancel_at = time.perf_counter()


def wait_for(predicate, timeout):
    deadline = time.perf_counter() + timeout
    while time.perf_counter() < deadline:
        if predicate():
            return
        time.sleep(0.005)
    raise TimeoutError('Output callback did not reach the expected state.')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--first', type=Path)
    parser.add_argument('--next', type=Path)
    parser.add_argument('--output', type=Path)
    parser.add_argument('--play', action='store_true', help='Explicitly enable a low-volume output probe.')
    parser.add_argument('--gain', type=float, default=0.08)
    parser.add_argument('--device', type=int, help='Explicit output device index; does not change system default.')
    parser.add_argument('--stop-strategy', choices=['queue-only', 'abort'], default='abort')
    parser.add_argument('--stop-after', type=float, default=0.35)
    args = parser.parse_args()
    if platform.system() != 'Darwin':
        parser.error('This probe currently targets Mac; the queue protocol is platform independent.')
    import sounddevice as sd
    device = sd.query_devices(device=args.device, kind='output')
    if not args.play:
        print(json.dumps({'output_device': device['name'], 'default_samplerate': device['default_samplerate'], 'audio_played': False}, ensure_ascii=False))
        return
    if not 0 < args.gain <= 0.2 or not 0.1 <= args.stop_after <= 2:
        parser.error('Use gain (0, 0.2] and stop-after [0.1, 2] seconds.')
    if not args.first or not args.next or not args.output:
        parser.error('--play requires --first, --next and --output.')
    args.output.mkdir(parents=True, exist_ok=False)
    import numpy as np
    import soundfile as sf
    from scipy.signal import resample_poly
    rate = int(device['default_samplerate'])
    def load(path):
        audio, source_rate = sf.read(path, dtype='float32', always_2d=True)
        audio = audio.mean(axis=1)
        if source_rate != rate:
            divisor = math.gcd(source_rate, rate)
            audio = resample_poly(audio, rate // divisor, source_rate // divisor).astype('float32')
        if not len(audio) or not np.isfinite(audio).all() or np.max(np.abs(audio)) == 0:
            raise ValueError('Input file has no usable signal.')
        return audio * args.gain
    first = load(args.first)
    following = load(args.next)
    first = np.tile(first, max(1, math.ceil((args.stop_after + 1) * rate / len(first))))
    queue = GenerationQueue()
    report = {
        'started_at': datetime.now(timezone.utc).isoformat(), 'output_device': device['name'],
        'sample_rate': rate, 'gain': args.gain, 'microphone_opened': False,
        'stop_strategy': args.stop_strategy,
        'audio_played': True, 'result': 'running',
        'scope': 'Driver output/callback timing only. No acoustic measurement, no AEC, no ASR/TTS integration.',
    }
    stream = None
    try:
        stream = sd.OutputStream(device=args.device, samplerate=rate, channels=1, dtype='float32', blocksize=256,
                                 latency='low', callback=queue.callback)
        stream.start()
        report['reported_output_latency_seconds'] = stream.latency
        initial_generation = queue.generation
        submit_time = time.perf_counter()
        assert queue.submit(initial_generation, first)
        wait_for(lambda: initial_generation in queue.first_output, 5)
        report['submit_to_first_callback_seconds'] = queue.first_output[initial_generation]['callback_monotonic'] - submit_time
        time.sleep(args.stop_after)
        fresh_generation, removed = queue.cancel()
        report['cancelled_queued_frames'] = removed
        if args.stop_strategy == 'abort':
            # Clear driver buffers as well as the application queue. This acknowledges
            # a driver operation, not the time a remote/physical speaker falls silent.
            stream.abort()
            report['cancel_to_driver_abort_ack_seconds'] = time.perf_counter() - queue.cancel_at
            report['driver_inactive_after_abort'] = not stream.active
            assert report['driver_inactive_after_abort'], 'Output driver remained active after abort'
        else:
            wait_for(lambda: queue.silence_after_cancel_at is not None, 5)
            report['cancel_to_silent_callback_seconds'] = queue.silence_after_cancel_at - queue.cancel_at
        # Simulate an old model result arriving after cancellation. It must never enqueue.
        time.sleep(0.1)
        report['late_old_audio_rejected'] = not queue.submit(initial_generation, first)
        old_frames = queue.rendered_frames.get(initial_generation, 0)
        if args.stop_strategy == 'abort':
            stream.start()
        new_submit = time.perf_counter()
        assert queue.submit(fresh_generation, following)
        wait_for(lambda: fresh_generation in queue.first_output, 5)
        report['next_submit_to_first_callback_seconds'] = queue.first_output[fresh_generation]['callback_monotonic'] - new_submit
        wait_for(lambda: not queue.queue, min(30, len(following) / rate + 5))
        time.sleep(float(stream.latency) + 256 / rate + 0.05)
        report['old_generation_frames_after_restart'] = queue.rendered_frames.get(initial_generation, 0) - old_frames
        report['underflow_callbacks'] = queue.underflows
        report['generations'] = queue.first_output
        assert report['late_old_audio_rejected']
        assert report['old_generation_frames_after_restart'] == 0
        assert report['cancelled_queued_frames'] > 0
        stop_metric = report.get('cancel_to_driver_abort_ack_seconds', report.get('cancel_to_silent_callback_seconds'))
        assert stop_metric < 0.3, f'Stop acknowledgement {stop_metric:.3f}s exceeds 300ms prototype target'
        report['result'] = 'callback and generation checks passed; acoustic stop latency not measured'
    except Exception as error:
        report['result'] = 'failed'
        report['error_type'] = type(error).__name__
        report['error'] = str(error)
        raise
    finally:
        if stream is not None:
            stream.stop()
            stream.close()
        report['finished_at'] = datetime.now(timezone.utc).isoformat()
        (args.output / 'report.json').write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n')
        print(json.dumps(report, ensure_ascii=False, indent=2))


if __name__ == '__main__':
    main()
