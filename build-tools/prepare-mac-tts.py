"""Prepare one pinned local MLX model. Never downloads reference recordings."""
import argparse
import hashlib
import json
import platform
import shutil
from pathlib import Path


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--model-dir', type=Path, required=True)
    parser.add_argument('--download', action='store_true')
    parser.add_argument('--manifest', type=Path, default=Path(__file__).with_name('mac-tts-model.json'))
    parser.add_argument('--reuse-from', type=Path)
    parser.add_argument('--xet', action='store_true', help='Use the installed Hugging Face Xet downloader.')
    parser.add_argument('--verify-only', action='store_true')
    args = parser.parse_args()
    manifest = json.loads(args.manifest.read_text())
    args.model_dir.mkdir(parents=True, exist_ok=True)
    free = shutil.disk_usage(args.model_dir).free
    print(json.dumps({'platform': platform.platform(), 'free_bytes': free, 'model': manifest}, indent=2))
    if not args.download and not args.verify_only:
        return
    if platform.system() != 'Darwin' or platform.machine() != 'arm64':
        parser.error('This MLX evaluation lane requires Apple Silicon macOS.')
    # Conservatively budget the full download even if partial data already exists.
    if args.download and free < manifest['total_bytes'] + 2 * 1024**3:
        parser.error('Need model bytes plus a 2 GiB reserve; no files removed.')
    import os
    os.environ['HF_HUB_DISABLE_XET'] = '0' if args.xet else '1'
    if args.xet:
        os.environ['HF_XET_HIGH_PERFORMANCE'] = '1'
        os.environ['HF_XET_CHUNK_CACHE_SIZE_BYTES'] = '0'
    import truststore
    truststore.inject_into_ssl()
    from huggingface_hub import snapshot_download
    if args.download:
        reused = []
        if args.reuse_from:
            for item in manifest['weights']:
                source = args.reuse_from / item['path']
                if not source.is_file():
                    continue
                with source.open('rb') as stream:
                    matching = hashlib.file_digest(stream, 'sha256').hexdigest() == item['sha256']
                if matching:
                    target = args.model_dir / item['path']
                    target.parent.mkdir(parents=True, exist_ok=True)
                    if source.resolve() != target.resolve():
                        shutil.copy2(source, target)
                    reused.append(item['path'])
        snapshot_download(manifest['repo_id'], revision=manifest['revision'], local_dir=str(args.model_dir), ignore_patterns=reused or None, max_workers=2)
    for item in manifest['weights']:
        path = args.model_dir / item['path']
        actual = hashlib.sha256()
        with path.open('rb') as source:
            for chunk in iter(lambda: source.read(1024 * 1024), b''):
                actual.update(chunk)
        if actual.hexdigest() != item['sha256']:
            raise RuntimeError(f'Weight integrity check failed: {item["path"]}')
    (args.model_dir / 'goodsay-model-source.json').write_text(json.dumps(manifest, indent=2) + '\n')
    print('Pinned model download and weight hashes verified.')


if __name__ == '__main__':
    main()
