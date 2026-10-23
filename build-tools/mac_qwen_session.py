"""Pinned MLX Qwen voice session for P0. Local only; one reference/model owner.
Does not modify installed packages or model weights. Not yet a product adapter.
"""
import hashlib
import importlib.metadata
import time
from pathlib import Path


class PreparedQwenVoice:
    def __init__(self, model, reference_audio, reference_text):
        if importlib.metadata.version('mlx-audio') != '0.6.0':
            raise RuntimeError('This private API adapter is pinned to mlx-audio 0.6.0')
        if not reference_text.strip():
            raise ValueError('Reference transcript is required')
        import mlx.core as mx
        from mlx_audio.utils import load_audio
        self.model = model
        self.text = reference_text
        self.reference_sha256 = hashlib.sha256(Path(reference_audio).read_bytes()).hexdigest()
        self.cache_hits = 0
        self.closed = False
        self._original = model.extract_speaker_embedding
        start = time.perf_counter()
        self._reference = load_audio(str(reference_audio), sample_rate=model.sample_rate)
        self._embedding = self._original(self._reference)
        mx.eval(self._reference, self._embedding)
        self._rate = int(model.sample_rate)

        def cached_embedding(audio, sr=24000):
            # Object identity is deliberate: never reuse another speaker's vector
            # based on approximate fingerprints or just a matching file name.
            if audio is self._reference and sr == self._rate:
                self.cache_hits += 1
                return self._embedding
            return self._original(audio, sr)

        model.extract_speaker_embedding = cached_embedding
        try:
            prepared = model._prepare_icl_generation_inputs(
                '准备。', self._reference, self.text, language='Chinese')
            mx.eval(*prepared)
            mx.synchronize()
            self.prepare_seconds = time.perf_counter() - start
        except BaseException:
            self.close()
            raise

    def generate(self, text, language, *, stream=True, interval=0.5, seed=0,
                 max_tokens=512, cancelled=lambda: False):
        if self.closed:
            raise RuntimeError('Voice session is closed')
        import mlx.core as mx
        mx.random.seed(seed)
        iterator = self.model.generate(
            text=text, lang_code=language, ref_audio=self._reference,
            ref_text=self.text, stream=stream, streaming_interval=interval,
            verbose=False, max_tokens=max_tokens)
        try:
            if cancelled():
                return
            for chunk in iterator:
                # Generation may complete a GPU operation after cancellation.
                # The parent/player must also reject chunks of old generations.
                if cancelled():
                    return
                yield chunk
        finally:
            iterator.close()
            self.model.speech_tokenizer.decoder.reset_streaming_state()

    def close(self):
        if not self.closed:
            self.model.extract_speaker_embedding = self._original
            self.model.speech_tokenizer.decoder.reset_streaming_state()
            self.model._icl_cache.clear()
            self._embedding = None
            self._reference = None
            self.closed = True
