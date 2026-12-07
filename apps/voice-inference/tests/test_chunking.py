"""Splitting clone text into pieces for Chatterbox (#121)."""

from __future__ import annotations

import pytest

from voice_inference.chunking import (
    DEFAULT_MAX_CHARS,
    mark_continuations,
    split_for_generation,
    text_weight,
)


def test_short_text_is_one_piece_with_whitespace_normalised():
    assert split_for_generation("  Hello   there.\n\nHow are you?  ") == [
        "Hello there. How are you?"
    ]


def test_empty_text_has_no_pieces():
    assert split_for_generation(" \n ") == []


def test_sentences_are_packed_up_to_the_limit():
    text = "One two. Three four. Five six. Seven."
    assert split_for_generation(text, max_chars=20) == [
        "One two. Three four.",
        "Five six. Seven.",
    ]


@pytest.mark.parametrize("end", [".", "!", "?", ";", ":"])
def test_latin_sentence_ends_split_before_whitespace(end):
    assert split_for_generation(f"First part{end} Second part.", max_chars=12) == [
        f"First part{end}",
        "Second part.",
    ]


def test_a_full_stop_inside_a_number_is_not_a_sentence_end():
    assert split_for_generation("It costs 3.50 today.", max_chars=12) == ["It costs", "3.50 today."]


def test_a_long_sentence_splits_at_commas_then_words():
    sentence = "alpha beta gamma, delta epsilon zeta eta theta iota kappa."
    assert split_for_generation(sentence, max_chars=20) == [
        "alpha beta gamma,",
        "delta epsilon zeta",
        "eta theta iota",
        "kappa.",
    ]


def test_a_word_longer_than_the_limit_is_cut_by_length():
    assert split_for_generation("abcdefghij", max_chars=4) == ["abcd", "efgh", "ij"]


def test_cjk_text_splits_at_cjk_sentence_ends_and_joins_without_spaces():
    text = "你好。今天天气很好！我们走吧？"
    # Each ideograph and CJK punctuation mark counts three: 9 + 21 + 15.
    assert split_for_generation(text, max_chars=30) == ["你好。今天天气很好！", "我们走吧？"]
    assert split_for_generation(text, max_chars=1000) == [text]


def test_cjk_run_without_punctuation_is_cut_by_weight():
    assert split_for_generation("一二三四五", max_chars=6) == ["一二", "三四", "五"]


def test_cjk_clauses_split_at_cjk_commas():
    assert split_for_generation("一二三，四五六，七八。", max_chars=12) == ["一二三，", "四五六，", "七八。"]


def test_every_piece_fits_and_no_text_is_lost():
    text = " ".join(f"Sentence number {index} has a few words in it." for index in range(200))
    pieces = split_for_generation(text)
    assert all(text_weight(piece) <= DEFAULT_MAX_CHARS for piece in pieces)
    assert " ".join(pieces) == text


def test_weight_counts_syllabic_characters_three_times():
    assert text_weight("ab") == 2
    assert text_weight("中文") == 6
    assert text_weight("한국") == 6


def test_pieces_cut_mid_sentence_end_with_a_comma():
    pieces = split_for_generation("one two three four five six seven.", max_chars=12)
    assert pieces == ["one two", "three four", "five six", "seven."]
    assert mark_continuations(pieces) == ["one two,", "three four,", "five six,", "seven."]


def test_cjk_pieces_cut_mid_run_end_with_a_fullwidth_comma():
    assert mark_continuations(split_for_generation("一二三四五。", max_chars=6)) == [
        "一二，",
        "三四，",
        "五。",
    ]


@pytest.mark.parametrize(
    "pieces",
    [
        ["First.", "Second!", "Third?"],
        ["A clause,", "another clause,", "the end."],
        ["一二三，", "四五六、", "七八。"],
        ["Note:", "a list;", "done"],
        ["well -", "then"],
    ],
)
def test_pieces_ending_in_punctuation_and_the_last_piece_are_left_alone(pieces):
    assert mark_continuations(pieces) == pieces


def test_marking_is_empty_for_no_pieces():
    assert mark_continuations([]) == []


def test_limit_must_be_positive():
    with pytest.raises(ValueError):
        split_for_generation("Hello.", max_chars=0)
