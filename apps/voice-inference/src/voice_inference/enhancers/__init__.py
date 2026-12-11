"""The enhancement model wrappers, one module per model (#198).

Each module holds one model's constants, private helpers and its ``Denoiser``
class. ``voice_inference.enhance`` re-exports them all and picks one in
``create_denoiser``; import from there. Nothing is imported here, so the heavy
model packages stay lazy.
"""
