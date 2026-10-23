"""Development-only local BF16 JSONL worker. No network, recording or playback.

stdout is protocol-only. Kill the process to cancel an in-flight generation.
The Tauri bridge verifies paths and owns process lifetime; this script has no
download or cloud fallback.
"""
import argparse
import base64
import json
import os
import sys
import traceback
from pathlib import Path

os.environ['HF_HUB_OFFLINE'] = '1'
os.environ['TRANSFORMERS_OFFLINE'] = '1'
# MLX/transformers may print during loading or inference. Keep stdout reserved
# for one JSON event per line, including native code that writes directly to fd 1.
PROTOCOL_OUTPUT = os.fdopen(os.dup(sys.stdout.fileno()), 'w', buffering=1)
os.dup2(sys.stderr.fileno(), sys.stdout.fileno())


def emit(value):
    print(json.dumps(value, ensure_ascii=False, separators=(',', ':')), file=PROTOCOL_OUTPUT, flush=True)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--model-dir', type=Path, required=True)
    parser.add_argument('--reference-dir', type=Path, required=True)
    args = parser.parse_args()

    import mlx.core as mx
    import numpy as np
    from mlx_audio.tts.utils import load_model
    from mac_qwen_session import PreparedQwenVoice

    mx.set_cache_limit(256 * 1024 * 1024)
    profile = json.loads((args.reference_dir / 'reference.json').read_text())
    model = load_model(str(args.model_dir))
    session = PreparedQwenVoice(model, args.reference_dir / 'zh.wav', profile['chinese_text'])
    emit({'kind': 'ready', 'sampleRate': int(model.sample_rate)})
    try:
        for raw in sys.stdin:
            try:
                command = json.loads(raw)
                if command.get('kind') == 'exit':
                    break
                if command.get('kind') != 'generate':
                    raise ValueError('Unsupported voice command')
                text = command.get('text')
                language = command.get('language')
                if not isinstance(text, str) or not text.strip() or len(text) > 600 or language not in ('zh', 'en'):
                    raise ValueError('Invalid voice request')
                envelope = {key: command[key] for key in ('sessionId', 'utteranceId', 'generation')}
                sequence = 0
                for chunk in session.generate(text, 'Chinese' if language == 'zh' else 'English', max_tokens=768):
                    mx.eval(chunk.audio)
                    samples = np.asarray(chunk.audio, dtype=np.float32).reshape(-1)
                    if not len(samples):
                        continue
                    if not np.isfinite(samples).all():
                        raise ValueError('Non-finite TTS audio')
                    # Keep IPC events bounded even when non-streaming inference returns one long block.
                    for offset in range(0, len(samples), 32768):
                        pcm = (np.clip(samples[offset:offset + 32768], -1, 1) * 32767).astype('<i2').tobytes()
                        emit({**envelope, 'kind': 'audio', 'sequence': sequence,
                              'encoding': 'pcm-s16le', 'channels': 1,
                              'sampleRate': int(chunk.sample_rate),
                              'pcmBase64': base64.b64encode(pcm).decode('ascii')})
                        sequence += 1
                emit({**envelope, 'kind': 'completed'})
            except Exception as exc:
                emit({'kind': 'error', 'message': str(exc)})
                traceback.print_exc(file=sys.stderr)
    finally:
        session.close()


if __name__ == '__main__':
    try:
        main()
    except Exception as exc:
        emit({'kind': 'error', 'message': str(exc)})
        traceback.print_exc(file=sys.stderr)
        sys.exit(1)
