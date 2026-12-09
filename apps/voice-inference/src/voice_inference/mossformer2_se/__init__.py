"""Minimal vendored MossFormer2_SE_48K model code for EchoForge (#168).

Vendored from ClearerVoice-Studio (modelscope/ClearerVoice-Studio), commit
6b3774dc79c46ae8bed2a4fa5f706f0ac8c75c61. Only the model and STFT/fbank helpers
needed for 48kHz speech enhancement are included (no full clearvoice package,
video deps, OpenCV, or ffmpeg shelling).

Licensing: see LICENSE (Apache-2.0, ClearerVoice-Studio) and NOTICE.txt.
Per-file headers in mossformer2.py / mossformer2_block.py retain SpeechBrain
(Apache-2.0) and FLASH-pytorch (MIT) attribution.
"""
