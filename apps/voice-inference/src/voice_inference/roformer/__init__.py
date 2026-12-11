"""Mel-Band RoFormer for the remove_music enhancement mode (#169).

``mel_band_roformer.py`` and ``attend.py`` are ZFTurbo's MIT-licensed code at
a pinned commit (LICENSE here); ``enhancers/melband_roformer.py`` builds the model from them with
the settings of Kimberley Jensen's vocal checkpoint. Importing this package
needs PyTorch, einops, rotary-embedding-torch and beartype, so only the
remove_music processor imports it, when it loads.
"""
