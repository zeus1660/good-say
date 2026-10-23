"""Local Mac P0 benchmark. Does not upload recordings or play audio automatically."""
import argparse
import hashlib
import importlib.metadata
import json
import platform
import resource
import shutil
import subprocess
import time
from datetime import datetime, timezone
from pathlib import Path

CASES = [
    ('zh-short', 'Chinese', '你好，我们现在开始会议。'),
    ('en-short', 'English', "Hello, let's start the meeting now."),
    ('zh-negation', 'Chinese', '我不是要求今天发布，而是要求今天完成检查。'),
    ('en-negation', 'English', 'I am not asking for a release today. I am asking for the checks to be completed today.'),
]


def digest(path):
    h = hashlib.sha256()
    with path.open('rb') as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b''):
            h.update(chunk)
    return h.hexdigest()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--engine', choices=['say', 'mlx'], required=True)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--model-dir', type=Path)
    parser.add_argument('--reference-audio', type=Path)
    parser.add_argument('--reference-text-file', type=Path)
    parser.add_argument('--allow-unconditioned', action='store_true', help='Base model with no reference; NOT a clone or preset-voice benchmark.')
    parser.add_argument('--stream', action='store_true')
    parser.add_argument('--repeats', type=int, default=2)
    parser.add_argument('--seed', type=int, default=0)
    parser.add_argument('--limit', type=int, default=4)
    parser.add_argument('--language', choices=['all', 'Chinese', 'English'], default='all')
    args = parser.parse_args()
    if platform.system() != 'Darwin':
        parser.error('This benchmark requires macOS; Windows remains a separate adapter.')
    if not 1 <= args.repeats <= 10 or not 1 <= args.limit <= len(CASES):
        parser.error('Invalid repeats or limit.')
    selected_cases = [case for case in CASES if args.language == 'all' or case[1] == args.language][:args.limit]
    clone = args.reference_audio is not None
    if clone != (args.reference_text_file is not None):
        parser.error('Provide both reference audio and its transcript file.')
    if clone and args.engine != 'mlx':
        parser.error('The system say engine does not clone voices.')
    if args.engine == 'mlx' and not clone and not args.allow_unconditioned:
        parser.error('A Base model requires a reference for cloning; use --allow-unconditioned only for a clearly labelled technical probe.')
    args.output.mkdir(parents=True, exist_ok=False)
    if shutil.disk_usage(args.output).free < 512 * 1024**2:
        parser.error('Less than 512 MiB free; no synthesis started.')
    report = {
        'started_at': datetime.now(timezone.utc).isoformat(), 'engine': args.engine,
        'mode': 'reference-clone' if clone else ('system-preset' if args.engine == 'say' else 'unconditioned-technical-probe'),
        'system': platform.platform(), 'python': platform.python_version(),
        'audio_played': False, 'reference_uploaded': False,
        'random_seed': args.seed if args.engine == 'mlx' else None,
        'quality_review': 'not_reviewed', 'cases': [], 'result': 'running',
        'rss_scope': 'Python driver only; excludes say subprocess memory' if args.engine == 'say' else 'Python model process; excludes other applications',
        'timing_scope': 'File synthesis only; excludes real device playback and ASR/translation concurrency. First generation is not a fresh OS cold start.',
    }
    report_file = args.output / 'report.json'
    def save():
        report['peak_process_rss_bytes'] = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
        report_file.write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n')
    save()
    try:
        import soundfile as sf
        if args.engine == 'mlx':
            if args.model_dir is None or not args.model_dir.is_dir():
                raise ValueError('Provide the downloaded pinned local model directory.')
            import mlx.core as mx
            import numpy as np
            from mlx_audio.tts.utils import load_model
            report['packages'] = {name: importlib.metadata.version(name) for name in ['mlx', 'mlx-audio', 'numpy', 'transformers']}
            report['model_dir'] = str(args.model_dir.resolve())
            report['model_config_sha256'] = digest(args.model_dir / 'config.json')
            report['generation_options'] = {'max_tokens': 512, 'stream': args.stream, 'streaming_interval': 0.5}
            if (args.model_dir / 'generation_config.json').is_file():
                report['generation_config_sha256'] = digest(args.model_dir / 'generation_config.json')
            source_file = args.model_dir / 'goodsay-model-source.json'
            if not source_file.is_file():
                source_file = args.model_dir.parent.parent / 'model-source.json'
            if source_file.is_file():
                report['model_source'] = json.loads(source_file.read_text())
            if clone:
                report['reference_audio_sha256'] = digest(args.reference_audio)
                reference_text = args.reference_text_file.read_text().strip()
                if not reference_text:
                    raise ValueError('Reference transcript is empty.')
            start = time.perf_counter()
            model = load_model(str(args.model_dir.resolve()))
            mx.synchronize()
            report['model_load_seconds'] = time.perf_counter() - start
            mx.random.seed(args.seed)
            save()
        for repeat in range(args.repeats):
            for case_id, language, text in selected_cases:
                entry = {'id': case_id, 'language': language, 'repeat': repeat,
                         'first_generation_after_load': repeat == 0 and case_id == selected_cases[0][0],
                         'text': text}
                report['cases'].append(entry)
                file = args.output / f'{repeat}-{case_id}.wav'
                start = time.perf_counter()
                if args.engine == 'say':
                    voice = 'Tingting (中文（中国大陆）)' if language == 'Chinese' else 'Samantha'
                    subprocess.run(['/usr/bin/say', '-v', voice, '-o', str(file),
                                    '--file-format=WAVE', '--data-format=LEI16@24000', text],
                                   check=True, timeout=90, capture_output=True)
                    entry['voice'] = voice
                    entry['first_audio_seconds'] = None
                    entry['output_mode'] = 'complete-file; first-playable-chunk not measured'
                else:
                    kwargs = dict(text=text, lang_code=language, max_tokens=512, verbose=False,
                                  stream=args.stream, streaming_interval=0.5)
                    if clone:
                        kwargs.update(ref_audio=str(args.reference_audio.resolve()), ref_text=reference_text)
                    arrays = []
                    first = None
                    sample_rate = None
                    for chunk in model.generate(**kwargs):
                        mx.eval(chunk.audio)
                        audio = np.asarray(chunk.audio, dtype=np.float32).reshape(-1)
                        if not len(audio):
                            continue
                        if not np.isfinite(audio).all():
                            raise ValueError('Non-finite audio samples.')
                        rate = int(chunk.sample_rate)
                        if sample_rate is not None and rate != sample_rate:
                            raise ValueError('Sample rate changed within one utterance.')
                        sample_rate = rate
                        if first is None:
                            first = time.perf_counter() - start
                        arrays.append(audio)
                    compute_seconds = time.perf_counter() - start
                    if not arrays:
                        raise ValueError('No audio generated.')
                    sf.write(file, np.concatenate(arrays), sample_rate, subtype='PCM_16')
                    entry['synthesis_seconds'] = compute_seconds
                    entry['first_audio_seconds'] = first
                    entry['output_mode'] = 'streaming-chunks' if args.stream else 'complete-utterance'
                    entry['peak_mlx_memory_bytes'] = mx.get_peak_memory()
                entry.setdefault('synthesis_seconds', time.perf_counter() - start)
                info = sf.info(file)
                if info.duration <= 0:
                    raise ValueError('Empty output audio.')
                entry.update(audio_file=file.name, duration_seconds=info.duration, sample_rate=info.samplerate,
                             channels=info.channels, rtf=entry['synthesis_seconds'] / info.duration,
                             audio_sha256=digest(file), result='generated')
                save()
                print(json.dumps({key: entry[key] for key in ['id', 'repeat', 'synthesis_seconds', 'duration_seconds', 'rtf']}, ensure_ascii=False), flush=True)
        report['result'] = 'generated; quality and playback not yet validated'
    except Exception as error:
        report['result'] = 'failed'
        report['error_type'] = type(error).__name__
        report['error'] = str(error)
        save()
        raise
    finally:
        report['finished_at'] = datetime.now(timezone.utc).isoformat()
        save()


if __name__ == '__main__':
    main()
