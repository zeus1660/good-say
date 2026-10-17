# -*- coding: utf-8 -*-
"""生产服务器同步脚本：补齐 Whisper base 模型及其量化版本（对应客户端缺的第 8 个模型）

在服务器上执行（goodsay-server 目录）：
    set -a && source .env && set +a
    .venv/bin/python manage.py shell < sync_whisper_base.py
或：
    .venv/bin/python sync_whisper_base.py
执行后确认：
    .venv/bin/python -c "
import os, django
os.environ.setdefault('DJANGO_SETTINGS_MODULE','goodsay_server.settings')
django.setup()
from llm_model.models import ModelItem
it = ModelItem.objects.get(model_id='Whisper base')
print('Whisper base variants:', it.variant_rows.count())
"
然后再 curl https://www.good-say.com/api/models/ 确认返回 8 个。
"""
import os
import django

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "goodsay_server.settings")
django.setup()

from llm_model.models import ModelItem, ModelVariant  # noqa: E402

item, created = ModelItem.objects.update_or_create(
    model_id="Whisper base",
    defaults={
        "name": "Whisper base",
        "description": "OpenAI 多语言 ASR，适合轻量同传",
        "source": "官方仓库直链",
        "download_url": "",
        "file_size": "",
        "quantization": "q8_0",
        "logo": "openai.png",
        "scene_tag": "streaming",
        "is_top": False,
        "is_published": True,
    },
)

variants = [
    (
        "fp16 原始",
        "ggml-base.bin",
        "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.bin",
        155189248,
        False,
        0,
    ),
    (
        "q8_0",
        "ggml-base-q8_0.bin",
        "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base-q8_0.bin",
        85773517,
        True,
        1,
    ),
]
for quant, filename, url, size, rec, order in variants:
    ModelVariant.objects.update_or_create(
        model_item=item,
        filename=filename,
        defaults={
            "quantization": quant,
            "download_url": url,
            "size_bytes": size,
            "is_recommended": rec,
            "sort_order": order,
        },
    )

print(f"Whisper base {'created' if created else 'updated'}, variants: {item.variant_rows.count()}")
