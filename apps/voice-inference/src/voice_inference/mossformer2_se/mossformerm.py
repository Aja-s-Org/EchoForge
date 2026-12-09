#!/usr/bin/env python -u
# -*- coding: utf-8 -*-
# Vendored/minimized from ClearerVoice-Studio clearvoice/utils/decode.py
# (commit 6b3774dc79c46ae8bed2a4fa5f706f0ac8c75c61), Apache-2.0.
# Only the MossFormer2_SE_48K decode path is kept.

from __future__ import absolute_import, division, print_function

import numpy as np
import torch
import torchaudio

from .misc import MAX_WAV_VALUE, compute_fbank, istft, stft


def decode_one_audio_mossformer2_se_48k(model, device, inputs, args):
    """Decode one recording with MossFormer2_SE_48K.

    This mirrors ClearerVoice-Studio's decode_one_audio_mossformer2_se_48k.
    Inputs are (1, T) float32 in [-1, 1]. Returns mono float32 in [-1, 1].
    """
    inputs = inputs[0, :]
    input_len = inputs.shape[0]
    inputs = inputs * MAX_WAV_VALUE

    if input_len > args.sampling_rate * args.one_time_decode_length:  # 20 seconds
        window = int(args.sampling_rate * args.decode_window)  # 4s for 48kHz
        stride = int(window * 0.75)  # 3s
        t = inputs.shape[0]
        if t < window:
            inputs = np.concatenate([inputs, np.zeros(window - t)], 0)
        elif t < window + stride:
            padding = window + stride - t
            inputs = np.concatenate([inputs, np.zeros(padding)], 0)
        else:
            if (t - window) % stride != 0:
                padding = t - (t - window) // stride * stride
                inputs = np.concatenate([inputs, np.zeros(padding)], 0)

        audio = torch.from_numpy(inputs).type(torch.FloatTensor)
        t = audio.shape[0]
        outputs = torch.from_numpy(np.zeros(t))
        give_up_length = (window - stride) // 2
        dfsmn_memory_length = 0
        current_idx = 0

        while current_idx + window <= t:
            if current_idx < dfsmn_memory_length:
                audio_segment = audio[0:current_idx + window]
            else:
                audio_segment = audio[current_idx - dfsmn_memory_length:current_idx + window]

            fbanks = compute_fbank(audio_segment.unsqueeze(0), args)
            fbank_tr = torch.transpose(fbanks, 0, 1)
            fbank_delta = torchaudio.functional.compute_deltas(fbank_tr)
            fbank_delta_delta = torchaudio.functional.compute_deltas(fbank_delta)
            fbank_delta = torch.transpose(fbank_delta, 0, 1)
            fbank_delta_delta = torch.transpose(fbank_delta_delta, 0, 1)

            fbanks = torch.cat([fbanks, fbank_delta, fbank_delta_delta], dim=1)
            fbanks = fbanks.unsqueeze(0).to(device)

            Out_List = model(fbanks)
            pred_mask = Out_List[-1]

            spectrum = stft(audio_segment, args)
            pred_mask = pred_mask.permute(2, 1, 0)
            masked_spec = spectrum.cpu() * pred_mask.detach().cpu()
            masked_spec_complex = masked_spec[:, :, 0] + 1j * masked_spec[:, :, 1]

            output_segment = istft(masked_spec_complex, args, len(audio_segment))

            if current_idx == 0:
                outputs[current_idx:current_idx + window - give_up_length] = output_segment[:-give_up_length]
            else:
                output_segment = output_segment[-window:]
                outputs[current_idx + give_up_length:current_idx + window - give_up_length] = output_segment[give_up_length:-give_up_length]

            current_idx += stride
        # handle tail (upstream logic returns without explicit tail write; mimic by
        # processing remaining if any, same as upstream behavior)
        if current_idx < t:
            last_start = current_idx - give_up_length
            audio_segment = audio[last_start:]
            fbanks = compute_fbank(audio_segment.unsqueeze(0), args)
            fbank_tr = torch.transpose(fbanks, 0, 1)
            fbank_delta = torchaudio.functional.compute_deltas(fbank_tr)
            fbank_delta_delta = torchaudio.functional.compute_deltas(fbank_delta)
            fbank_delta = torch.transpose(fbank_delta, 0, 1)
            fbank_delta_delta = torch.transpose(fbank_delta_delta, 0, 1)
            fbanks = torch.cat([fbanks, fbank_delta, fbank_delta_delta], dim=1)
            fbanks = fbanks.unsqueeze(0).to(device)
            Out_List = model(fbanks)
            pred_mask = Out_List[-1]
            spectrum = stft(audio_segment, args)
            pred_mask = pred_mask.permute(2, 1, 0)
            masked_spec = spectrum.cpu() * pred_mask.detach().cpu()
            masked_spec_complex = masked_spec[:, :, 0] + 1j * masked_spec[:, :, 1]
            output_segment = istft(masked_spec_complex, args, len(audio_segment))
            valid_len = min(len(output_segment) - give_up_length, t - current_idx)
            if valid_len > 0:
                outputs[current_idx:current_idx + valid_len] = output_segment[give_up_length:give_up_length + valid_len]
    else:
        audio = torch.from_numpy(inputs).type(torch.FloatTensor)
        fbanks = compute_fbank(audio.unsqueeze(0), args)
        fbank_tr = torch.transpose(fbanks, 0, 1)
        fbank_delta = torchaudio.functional.compute_deltas(fbank_tr)
        fbank_delta_delta = torchaudio.functional.compute_deltas(fbank_delta)
        fbank_delta = torch.transpose(fbank_delta, 0, 1)
        fbank_delta_delta = torch.transpose(fbank_delta_delta, 0, 1)
        fbanks = torch.cat([fbanks, fbank_delta, fbank_delta_delta], dim=1)
        fbanks = fbanks.unsqueeze(0).to(device)

        Out_List = model(fbanks)
        pred_mask = Out_List[-1]
        spectrum = stft(audio, args)
        pred_mask = pred_mask.permute(2, 1, 0)
        masked_spec = spectrum * pred_mask.detach().cpu()
        masked_spec_complex = masked_spec[:, :, 0] + 1j * masked_spec[:, :, 1]
        outputs = istft(masked_spec_complex, args, len(audio))

    return outputs.numpy() / MAX_WAV_VALUE
