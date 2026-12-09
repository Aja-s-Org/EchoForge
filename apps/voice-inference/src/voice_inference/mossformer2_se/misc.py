#!/usr/bin/env python -u
# -*- coding: utf-8 -*-
# Vendored/minimized from ClearerVoice-Studio clearvoice/utils/misc.py (commit 6b3774dc79c46ae8bed2a4fa5f706f0ac8c75c61).
# Apache-2.0. Only the STFT/filterbank helpers required by MossFormer2_SE_48K are kept.

from __future__ import absolute_import, division, print_function

import torch
import torchaudio

MAX_WAV_VALUE = 32768.0


def stft(x, args, center=False, periodic=False, onesided=None):
    win_type = args.win_type
    win_len = args.win_len
    win_inc = args.win_inc
    fft_len = args.fft_len
    if win_type == "hamming":
        window = torch.hamming_window(win_len, periodic=periodic).to(x.device)
    elif win_type == "hanning":
        window = torch.hann_window(win_len, periodic=periodic).to(x.device)
    else:
        raise ValueError(f"In STFT, {win_type} is not supported!")
    return torch.stft(
        x,
        fft_len,
        win_inc,
        win_len,
        center=center,
        window=window,
        onesided=onesided,
        return_complex=False,
    )


def istft(x, args, slen=None, center=False, normalized=False, periodic=False, onesided=None, return_complex=False):
    win_type = args.win_type
    win_len = args.win_len
    win_inc = args.win_inc
    fft_len = args.fft_len
    if win_type == "hamming":
        window = torch.hamming_window(win_len, periodic=periodic).to(x.device)
    elif win_type == "hanning":
        window = torch.hann_window(win_len, periodic=periodic).to(x.device)
    else:
        raise ValueError(f"In ISTFT, {win_type} is not supported!")
    try:
        output = torch.istft(
            x,
            n_fft=fft_len,
            hop_length=win_inc,
            win_length=win_len,
            window=window,
            center=center,
            normalized=normalized,
            onesided=onesided,
            length=slen,
            return_complex=False,
        )
    except Exception:
        x_complex = torch.view_as_complex(x)
        output = torch.istft(
            x_complex,
            n_fft=fft_len,
            hop_length=win_inc,
            win_length=win_len,
            window=window,
            center=center,
            normalized=normalized,
            onesided=onesided,
            length=slen,
            return_complex=False,
        )
    return output


def compute_fbank(audio_in, args):
    frame_length = args.win_len / args.sampling_rate * 1000
    frame_shift = args.win_inc / args.sampling_rate * 1000
    return torchaudio.compliance.kaldi.fbank(
        audio_in,
        dither=1.0,
        frame_length=frame_length,
        frame_shift=frame_shift,
        num_mel_bins=args.num_mels,
        sample_frequency=args.sampling_rate,
        window_type=args.win_type,
    )
