"""Cloud Run job worker tests with fake F5-TTS, store, publisher and storage."""

from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest

from voice_inference import worker
from voice_inference.config import Settings
from voice_inference.engine import F5Engine
from voice_inference.job_schema import validate_event, validate_job
from voice_inference.worker import run_job

from .conftest import FakeEngine, FakePublisher, FakeSampleStorage, FakeStore, FakeF5TTS, wav_bytes


@pytest.fixture
def worker_settings(tmp_path: Path) -> Settings:
    settings = Settings.from_env(
        {"MODEL_DIR": str(tmp_path / "models"), "VOICE_SAMPLE_MAX_BYTES": "2000000"}
    )
    settings.ckpt_file.parent.mkdir(parents=True)
    settings.ckpt_file.write_bytes(b"weights")
    settings.vocab_file.write_text("a\nb\n")
    settings.vocoder_dir.mkdir(parents=True)
    return settings


def engine_factory(settings: Settings):
    def create() -> F5Engine:
        engine = F5Engine(settings)
        engine.load()
        return engine

    return create


def run(
    store: FakeStore,
    publisher: FakePublisher,
    samples: FakeSampleStorage,
    settings: Settings,
    factory,
    **options: Any,
) -> int:
    defaults: dict[str, Any] = {
        "heartbeat_interval_seconds": 30.0,
        "progress_interval_seconds": 0.0,
        "publish_attempts": 1,
        "retry_delay_seconds": 0.0,
    }
    defaults.update(options)
    return run_job(
        "a" * 32,
        "exec-1",
        store,
        publisher,
        samples,
        factory,
        settings,
        **defaults,
    )


def test_lost_claim_publishes_nothing_and_exits_zero(
    fake_store: FakeStore,
    fake_publisher: FakePublisher,
    fake_samples: FakeSampleStorage,
    worker_settings: Settings,
    worker_job: dict[str, Any],
) -> None:
    assert fake_store.claim(worker_job["id"], "other-execution") is True
    calls: list[bool] = []

    def must_not_load() -> Any:
        calls.append(True)
        raise AssertionError("models must not load after a lost claim")

    assert run(fake_store, fake_publisher, fake_samples, worker_settings, must_not_load) == 0
    assert fake_publisher.events == []
    assert fake_store.updates == []
    assert calls == []


def test_part_index_prefers_ecs_override_and_falls_back_to_cloud_run() -> None:
    assert worker._task_index({"PART_INDEX": "2", "CLOUD_RUN_TASK_INDEX": "1"}) == 2
    assert worker._task_index({"CLOUD_RUN_TASK_INDEX": "1"}) == 1
    assert worker._task_index({"PART_INDEX": "invalid"}) == 0


def test_ecs_launch_gate_waits_for_ready_and_aborts_before_claim(
    worker_job: dict[str, Any],
    fake_store: FakeStore,
) -> None:
    launch_id = "ecs-launch-1"
    fake_store.update(
        worker_job["id"],
        {
            "status": "dispatched",
            "metadata": {"ecsLaunch": {"launchId": launch_id, "state": "ready"}},
        },
    )
    assert worker._wait_for_ecs_launch(
        worker_job["id"], fake_store, launch_id, timeout_seconds=0.1
    )

    fake_store.update(
        worker_job["id"],
        {
            "metadata": {"ecsLaunch": {"launchId": launch_id, "state": "aborted"}},
        },
    )
    assert not worker._wait_for_ecs_launch(
        worker_job["id"], fake_store, launch_id, timeout_seconds=0.1
    )


def test_ecs_launch_gate_lets_later_parts_in_after_the_first_claim(
    worker_job: dict[str, Any],
    fake_store: FakeStore,
) -> None:
    launch_id = "ecs-launch-1"
    ready = {"ecsLaunch": {"launchId": launch_id, "state": "ready"}}
    # The first part claimed: the job is running and owned by this launch.
    fake_store.update(
        worker_job["id"],
        {"status": "generating", "executionName": launch_id, "metadata": ready},
    )
    assert worker._wait_for_ecs_launch(
        worker_job["id"], fake_store, launch_id, timeout_seconds=0.1
    )

    # Another launch owns the job, or the job already ended: stay out.
    fake_store.update(worker_job["id"], {"executionName": "ecs-launch-0"})
    assert not worker._wait_for_ecs_launch(
        worker_job["id"], fake_store, launch_id, timeout_seconds=0.1
    )
    fake_store.update(
        worker_job["id"], {"status": "failed", "executionName": launch_id}
    )
    assert not worker._wait_for_ecs_launch(
        worker_job["id"], fake_store, launch_id, timeout_seconds=0.1
    )


def test_success_emits_ordered_events_without_writing_stages_to_firestore(
    fake_store: FakeStore,
    fake_publisher: FakePublisher,
    fake_samples: FakeSampleStorage,
    worker_settings: Settings,
    worker_job: dict[str, Any],
    fake_f5_tts: Any,
    capsys: pytest.CaptureFixture[str],
) -> None:
    assert run(
        fake_store,
        fake_publisher,
        fake_samples,
        worker_settings,
        engine_factory(worker_settings),
    ) == 0

    # The fake F5-TTS prints gen_text like the real one; the engine must keep it
    # off stdout so request text never reaches Cloud Logging.
    assert "secret request words" not in capsys.readouterr().out

    events = fake_publisher.events
    assert [event["seq"] for event in events] == list(range(1, len(events) + 1))
    types = [event["type"] for event in events]
    assert types == [
        "running",
        "transcribing",
        "generating",
        "generating",
        "generating",
        "generating",
        "uploading",
        "completed",
    ]
    # Finished chunks only (#132): 0 before the first chunk is done.
    progress = [event for event in events if event["type"] == "generating"]
    assert [(event["current"], event["total"]) for event in progress] == [
        (0, 3),
        (1, 3),
        (2, 3),
        (3, 3),
    ]
    assert events[-1]["outputFile"].startswith("voice_results/" + "a" * 32 + "-")
    # The API settles the clone's credits to the real duration (#115).
    assert isinstance(events[-1]["durationMs"], int)
    assert events[-1]["durationMs"] > 0
    for event in events:
        validate_event(event)

    # Events are the source of truth: the worker only claims, heartbeats and
    # falls back to Firestore when a terminal event cannot be published.
    document = fake_store.get(worker_job["id"])
    assert document is not None
    validate_job(document)
    assert document["status"] == "running"
    assert document["executionName"] == "exec-1"
    assert "outputFile" not in document
    assert "lastEventSeq" not in document
    assert fake_store.updates == []
    assert len(fake_samples.uploads) == 1
    assert fake_publisher.closed is True


def test_reference_is_clipped_before_whisper_transcribes_it(
    fake_store: FakeStore,
    fake_publisher: FakePublisher,
    fake_samples: FakeSampleStorage,
    worker_settings: Settings,
    worker_job: dict[str, Any],
    fake_f5_tts: Any,
) -> None:
    assert run(
        fake_store,
        fake_publisher,
        fake_samples,
        worker_settings,
        engine_factory(worker_settings),
    ) == 0

    f5 = FakeF5TTS.instances[0]
    assert len(f5.transcriptions) == 1
    assert f5.transcriptions[0][0].endswith("sample.clipped.wav")
    assert f5.calls[0]["ref_file"].endswith("sample.clipped.wav")
    assert f5.calls[0]["ref_text"] == "sample words."


def test_supplied_reference_text_is_kept_on_the_clipped_audio(
    fake_store: FakeStore,
    fake_publisher: FakePublisher,
    fake_samples: FakeSampleStorage,
    worker_settings: Settings,
    worker_job: dict[str, Any],
    fake_f5_tts: Any,
) -> None:
    fake_store.update(worker_job["id"], {"sampleTranscript": "User supplied"})

    assert run(
        fake_store,
        fake_publisher,
        fake_samples,
        worker_settings,
        engine_factory(worker_settings),
    ) == 0

    f5 = FakeF5TTS.instances[0]
    assert f5.transcriptions == []
    assert f5.calls[0]["ref_file"].endswith("sample.clipped.wav")
    assert f5.calls[0]["ref_text"] == "User supplied."
    # No Whisper runs, so there is no transcribing stage to report.
    assert "transcribing" not in [event["type"] for event in fake_publisher.events]


def test_long_sample_drops_the_supplied_transcript(
    fake_store: FakeStore,
    fake_publisher: FakePublisher,
    fake_samples: FakeSampleStorage,
    worker_settings: Settings,
    worker_job: dict[str, Any],
    fake_f5_tts: Any,
) -> None:
    fake_samples.sample = wav_bytes(seconds=15, sample_rate=8000)
    fake_store.update(worker_job["id"], {"sampleTranscript": "A much longer transcript"})

    assert run(
        fake_store,
        fake_publisher,
        fake_samples,
        worker_settings,
        engine_factory(worker_settings),
    ) == 0

    f5 = FakeF5TTS.instances[0]
    assert len(f5.transcriptions) == 1
    assert f5.calls[0]["ref_text"] == "sample words."
    assert "transcribing" in [event["type"] for event in fake_publisher.events]


def test_long_sample_without_a_transcript_still_transcribes_once(
    fake_store: FakeStore,
    fake_publisher: FakePublisher,
    fake_samples: FakeSampleStorage,
    worker_settings: Settings,
    worker_job: dict[str, Any],
    fake_f5_tts: Any,
) -> None:
    fake_samples.sample = wav_bytes(seconds=15, sample_rate=8000)

    assert run(
        fake_store,
        fake_publisher,
        fake_samples,
        worker_settings,
        engine_factory(worker_settings),
    ) == 0

    f5 = FakeF5TTS.instances[0]
    assert len(f5.transcriptions) == 1
    assert f5.calls[0]["ref_text"] == "sample words."


def test_oversized_sample_fails_before_inference(
    fake_store: FakeStore,
    fake_publisher: FakePublisher,
    fake_samples: FakeSampleStorage,
    worker_settings: Settings,
    worker_job: dict[str, Any],
    fake_f5_tts: Any,
) -> None:
    fake_samples.sample = b"x" * (worker_settings.max_sample_bytes + 1)

    assert run(
        fake_store,
        fake_publisher,
        fake_samples,
        worker_settings,
        engine_factory(worker_settings),
    ) == 1

    assert FakeF5TTS.instances[0].calls == []
    assert FakeF5TTS.instances[0].transcriptions == []
    assert fake_samples.uploads == []
    assert [event["type"] for event in fake_publisher.events][-1] == "failed"


def test_language_transcribes_the_clip_once_in_the_worker(
    fake_store: FakeStore,
    fake_publisher: FakePublisher,
    fake_samples: FakeSampleStorage,
    worker_settings: Settings,
    worker_job: dict[str, Any],
    fake_f5_tts: Any,
) -> None:
    fake_store.update(worker_job["id"], {"language": "en"})

    assert run(
        fake_store,
        fake_publisher,
        fake_samples,
        worker_settings,
        engine_factory(worker_settings),
    ) == 0

    f5 = FakeF5TTS.instances[0]
    assert len(f5.transcriptions) == 1
    assert f5.transcriptions[0][0].endswith("sample.clipped.wav")
    assert f5.transcriptions[0][1] == "en"
    # The API always sets a language, so Whisper still runs for the event.
    assert "transcribing" in [event["type"] for event in fake_publisher.events]


def test_inference_failure_redacts_request_text_and_publishes_failed(
    fake_store: FakeStore,
    fake_publisher: FakePublisher,
    fake_samples: FakeSampleStorage,
    worker_settings: Settings,
    worker_job: dict[str, Any],
    fake_f5_tts: Any,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    def fail(self: FakeF5TTS, **kwargs: Any) -> None:
        raise RuntimeError(f"inference failed for {kwargs['gen_text']}")

    monkeypatch.setattr(FakeF5TTS, "infer", fail)

    assert run(
        fake_store,
        fake_publisher,
        fake_samples,
        worker_settings,
        engine_factory(worker_settings),
    ) == 1

    failed = [event for event in fake_publisher.events if event["type"] == "failed"]
    assert len(failed) == 1
    assert failed[0]["error"]
    assert "secret request words" not in failed[0]["error"]
    validate_event(failed[0])
    assert fake_store.updates == []  # the failed event owns the final status
    assert "secret request words" not in caplog.text
    assert fake_samples.uploads == []


def test_failed_terminal_publish_falls_back_to_firestore(
    fake_store: FakeStore,
    fake_samples: FakeSampleStorage,
    worker_settings: Settings,
    worker_job: dict[str, Any],
    fake_f5_tts: Any,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def fail(self: FakeF5TTS, **kwargs: Any) -> None:
        raise RuntimeError("inference failed")

    monkeypatch.setattr(FakeF5TTS, "infer", fail)

    assert run(
        fake_store,
        FakePublisher({"failed"}),
        fake_samples,
        worker_settings,
        engine_factory(worker_settings),
    ) == 1

    document = fake_store.get(worker_job["id"])
    assert document is not None
    validate_job(document)
    assert document["status"] == "failed"
    assert document["error"].startswith("RuntimeError")
    assert fake_store.updates[-1]["status"] == "failed"


def test_document_read_failure_is_generic_and_does_not_echo_request_text(
    fake_store: FakeStore,
    fake_publisher: FakePublisher,
    fake_samples: FakeSampleStorage,
    worker_settings: Settings,
    worker_job: dict[str, Any],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def raise_with_request_text(job_id: str) -> Any:
        raise ValueError("bad document contains secret request words")

    monkeypatch.setattr(fake_store, "get", raise_with_request_text)

    assert run(
        fake_store,
        fake_publisher,
        fake_samples,
        worker_settings,
        engine_factory(worker_settings),
    ) == 1

    failed = [event for event in fake_publisher.events if event["type"] == "failed"]
    assert len(failed) == 1
    assert failed[0]["error"] == "RuntimeError: Voice job document could not be read"
    assert fake_store.updates == []


def test_terminal_publish_failure_still_writes_completed_status(
    fake_store: FakeStore,
    fake_samples: FakeSampleStorage,
    worker_settings: Settings,
    worker_job: dict[str, Any],
    fake_f5_tts: Any,
) -> None:
    publisher = FakePublisher({"completed"})

    assert run(
        fake_store,
        publisher,
        fake_samples,
        worker_settings,
        engine_factory(worker_settings),
    ) == 0

    assert not any(event["type"] == "completed" for event in publisher.events)
    document = fake_store.get(worker_job["id"])
    assert document is not None
    assert document["status"] == "completed"
    assert document["outputFile"].startswith("voice_results/")
    # The sweep settles credits from this when the event never arrives (#115).
    assert document["audioDurationMs"] > 0
    validate_job(document)
    assert fake_store.updates[-1]["status"] == "completed"


def test_heartbeat_runs_while_generation_is_blocked(
    fake_store: FakeStore,
    fake_publisher: FakePublisher,
    fake_samples: FakeSampleStorage,
    worker_settings: Settings,
    worker_job: dict[str, Any],
    fake_f5_tts: Any,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    original_infer = FakeF5TTS.infer

    def wait_for_heartbeat(self: FakeF5TTS, **kwargs: Any):
        assert fake_store.heartbeat_event.wait(timeout=5), "heartbeat never ran"
        return original_infer(self, **kwargs)

    monkeypatch.setattr(FakeF5TTS, "infer", wait_for_heartbeat)

    assert run(
        fake_store,
        fake_publisher,
        fake_samples,
        worker_settings,
        engine_factory(worker_settings),
        heartbeat_interval_seconds=0.01,
    ) == 0

    assert fake_store.heartbeats
    assert fake_store.updates == []


def test_progress_events_are_throttled_but_always_end_at_n_over_n(
    fake_store: FakeStore,
    fake_publisher: FakePublisher,
    fake_samples: FakeSampleStorage,
    worker_settings: Settings,
    worker_job: dict[str, Any],
    fake_f5_tts: Any,
) -> None:
    assert run(
        fake_store,
        fake_publisher,
        fake_samples,
        worker_settings,
        engine_factory(worker_settings),
        progress_interval_seconds=60.0,
    ) == 0

    progress = [
        (event["current"], event["total"])
        for event in fake_publisher.events
        if event["type"] == "generating"
    ]
    assert progress == [(0, 3), (3, 3)]


def test_main_uses_the_same_claim_and_execution_path(
    fake_store: FakeStore,
    fake_publisher: FakePublisher,
    fake_samples: FakeSampleStorage,
    worker_job: dict[str, Any],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("JOB_ID", "a" * 32)
    monkeypatch.setenv("CLOUD_RUN_EXECUTION", "exec-main")
    monkeypatch.setattr(worker, "create_job_store", lambda env: fake_store)
    monkeypatch.setattr(worker, "create_event_publisher", lambda env: fake_publisher)
    monkeypatch.setattr(worker, "sample_storage_from_env", lambda env: fake_samples)
    engine = FakeEngine()
    monkeypatch.setattr(worker, "prepare_engine", lambda settings: engine)

    assert worker.main([]) == 0

    assert fake_store.claims == [("a" * 32, "exec-main", True)]
    assert fake_publisher.events[0]["executionName"] == "exec-main"
    assert [event["type"] for event in fake_publisher.events] == [
        "running",
        "transcribing",
        "generating",
        "uploading",
        "completed",
    ]
    assert engine.references
    assert engine.requests
    assert fake_store.updates == []


def test_deadline_reports_a_timeout_failure_instead_of_being_killed(
    fake_store: FakeStore,
    fake_publisher: FakePublisher,
    fake_samples: FakeSampleStorage,
    worker_settings: Settings,
    worker_job: dict[str, Any],
    fake_f5_tts: Any,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import threading

    exited: list[int] = []
    exit_called = threading.Event()
    original_infer = FakeF5TTS.infer

    def slow_infer(self: FakeF5TTS, **kwargs: Any):
        # Generation outlives the deadline, as a long text does on CPU.
        assert exit_called.wait(timeout=5), "deadline never fired"
        return original_infer(self, **kwargs)

    def fake_exit(code: int) -> None:
        exited.append(code)
        exit_called.set()

    monkeypatch.setattr(FakeF5TTS, "infer", slow_infer)

    assert run(
        fake_store,
        fake_publisher,
        fake_samples,
        worker_settings,
        engine_factory(worker_settings),
        deadline_seconds=0.05,
        exit_process=fake_exit,
    ) == 1

    assert exited == [1]
    # The fake generation keeps running after the fake exit; the real
    # process is gone by then, so only the terminal events matter here.
    types = [event["type"] for event in fake_publisher.events]
    assert types.count("failed") == 1
    assert "completed" not in types
    assert "uploading" not in types
    error = next(e for e in fake_publisher.events if e["type"] == "failed")["error"]
    assert error.startswith("TimeoutError:")
    assert "time limit" in error
    assert "secret request words" not in error
    for event in fake_publisher.events:
        validate_event(event)
    # Nothing is uploaded once the deadline has reported the failure.
    assert fake_samples.uploads == []


def test_deadline_falls_back_to_firestore_when_publish_fails(
    fake_store: FakeStore,
    fake_publisher: FakePublisher,
    fake_samples: FakeSampleStorage,
    worker_settings: Settings,
    worker_job: dict[str, Any],
    fake_f5_tts: Any,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import threading

    exit_called = threading.Event()
    original_infer = FakeF5TTS.infer

    def slow_infer(self: FakeF5TTS, **kwargs: Any):
        assert exit_called.wait(timeout=5)
        return original_infer(self, **kwargs)

    monkeypatch.setattr(FakeF5TTS, "infer", slow_infer)
    fake_publisher.fail_on = {"failed"}

    assert run(
        fake_store,
        fake_publisher,
        fake_samples,
        worker_settings,
        engine_factory(worker_settings),
        deadline_seconds=0.05,
        exit_process=lambda code: exit_called.set(),
    ) == 1

    document = fake_store.get(worker_job["id"])
    assert document is not None
    assert document["status"] == "failed"
    assert document["error"].startswith("TimeoutError:")
    validate_job(document)


def test_a_job_that_finishes_in_time_cancels_its_deadline(
    fake_store: FakeStore,
    fake_publisher: FakePublisher,
    fake_samples: FakeSampleStorage,
    worker_settings: Settings,
    worker_job: dict[str, Any],
    fake_f5_tts: Any,
) -> None:
    import time

    exited: list[int] = []
    assert run(
        fake_store,
        fake_publisher,
        fake_samples,
        worker_settings,
        engine_factory(worker_settings),
        deadline_seconds=0.3,
        exit_process=exited.append,
    ) == 0
    time.sleep(0.5)
    assert exited == []
    assert [event["type"] for event in fake_publisher.events][-1] == "completed"


def test_main_reads_the_deadline_from_the_environment(
    fake_store: FakeStore,
    fake_publisher: FakePublisher,
    fake_samples: FakeSampleStorage,
    worker_job: dict[str, Any],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("JOB_ID", "a" * 32)
    monkeypatch.setenv("CLOUD_RUN_EXECUTION", "exec-main")
    monkeypatch.setenv("VOICE_JOB_DEADLINE_SECONDS", "10500")
    monkeypatch.setattr(worker, "create_job_store", lambda env: fake_store)
    monkeypatch.setattr(worker, "create_event_publisher", lambda env: fake_publisher)
    monkeypatch.setattr(worker, "sample_storage_from_env", lambda env: fake_samples)
    seen: dict[str, Any] = {}

    def fake_run_job(*args: Any, **kwargs: Any) -> int:
        seen.update(kwargs)
        return 0

    monkeypatch.setattr(worker, "run_job", fake_run_job)
    assert worker.main([]) == 0
    assert 10490 < seen["deadline_seconds"] <= 10500


class FakeGpuClient:
    """Stands in for the Vertex AI endpoint client (#52)."""

    def __init__(self, *, scale_up: bool = True, error: Exception | None = None) -> None:
        self.scale_up = scale_up
        self.error = error
        self.instances: list[dict[str, Any]] = []
        self.time_left: list[float] = []

    def wait_until_ready(self, on_waiting, time_left) -> float:
        if self.scale_up:
            on_waiting()
        return 42.0

    def clone(self, instance: dict[str, Any], time_left) -> dict[str, Any]:
        self.instances.append(instance)
        self.time_left.append(time_left())
        if self.error:
            raise self.error
        return {"outputFile": instance["outputObject"], "audioSeconds": 1.0}


def gpu_job(fake_store: FakeStore, worker_job: dict[str, Any]) -> dict[str, Any]:
    fake_store.update(worker_job["id"], {"backend": "gpu", "sampleTranscript": "Hi."})
    return fake_store.get(worker_job["id"])


def must_not_load() -> Any:
    raise AssertionError("a GPU job must not copy or load models")


def test_gpu_job_clones_on_the_endpoint_without_loading_models(
    fake_store: FakeStore,
    fake_publisher: FakePublisher,
    fake_samples: FakeSampleStorage,
    worker_settings: Settings,
    worker_job: dict[str, Any],
) -> None:
    job = gpu_job(fake_store, worker_job)
    gpu = FakeGpuClient()

    code = run(
        fake_store,
        fake_publisher,
        fake_samples,
        worker_settings,
        must_not_load,
        gpu_client=gpu,
        deadline_seconds=600,
    )

    assert code == 0
    types = [event["type"] for event in fake_publisher.events]
    assert types == ["running", "provisioning", "generating", "completed"]
    for event in fake_publisher.events:
        validate_event(event)
    instance = gpu.instances[0]
    assert instance["sampleObject"] == job["voiceSampleFile"]
    assert instance["text"] == "secret request words"
    assert instance["sampleTranscript"] == "Hi."
    assert instance["outputObject"].startswith(f"voice_results/{job['id']}-")
    assert fake_publisher.events[-1]["outputFile"] == instance["outputObject"]
    # The endpoint uploads the result; the job uploads nothing itself.
    assert fake_samples.uploads == []
    # The request timeout is the time left before the job's deadline.
    assert 590 < gpu.time_left[0] <= 600


def test_aws_gpu_job_runs_the_worker_engine_on_its_local_cuda_device(
    fake_store: FakeStore,
    fake_publisher: FakePublisher,
    fake_samples: FakeSampleStorage,
    worker_settings: Settings,
    worker_job: dict[str, Any],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    job = gpu_job(fake_store, worker_job)
    monkeypatch.setenv("CLOUD_PROVIDER", "aws")
    engine = FakeEngine()

    def factory() -> FakeEngine:
        engine.load()
        return engine

    endpoint = FakeGpuClient()
    code = run(
        fake_store,
        fake_publisher,
        fake_samples,
        worker_settings,
        factory,
        gpu_client=endpoint,
    )

    assert code == 0
    assert endpoint.instances == []
    assert engine.requests[0].text == job["transcription"]
    assert fake_samples.uploads[-1][0].startswith(f"voice_results/{job['id']}-")
    assert [event["type"] for event in fake_publisher.events] == [
        "running",
        "generating",
        "uploading",
        "completed",
    ]


def test_gpu_job_without_scale_up_skips_provisioning(
    fake_store: FakeStore,
    fake_publisher: FakePublisher,
    fake_samples: FakeSampleStorage,
    worker_settings: Settings,
    worker_job: dict[str, Any],
) -> None:
    gpu_job(fake_store, worker_job)
    run(
        fake_store,
        fake_publisher,
        fake_samples,
        worker_settings,
        must_not_load,
        gpu_client=FakeGpuClient(scale_up=False),
    )
    types = [event["type"] for event in fake_publisher.events]
    assert types == ["running", "generating", "completed"]


def test_gpu_endpoint_failure_fails_the_job_without_a_cpu_fallback(
    fake_store: FakeStore,
    fake_publisher: FakePublisher,
    fake_samples: FakeSampleStorage,
    worker_settings: Settings,
    worker_job: dict[str, Any],
) -> None:
    from voice_inference.gpu_client import GpuEndpointError

    gpu_job(fake_store, worker_job)
    code = run(
        fake_store,
        fake_publisher,
        fake_samples,
        worker_settings,
        must_not_load,
        gpu_client=FakeGpuClient(error=GpuEndpointError("the GPU endpoint answered 500: boom")),
    )

    assert code == 1
    failed = fake_publisher.events[-1]
    assert failed["type"] == "failed"
    assert failed["error"] == "GpuEndpointError: the GPU endpoint answered 500: boom"


def test_gpu_job_without_an_endpoint_fails_clearly(
    fake_store: FakeStore,
    fake_publisher: FakePublisher,
    fake_samples: FakeSampleStorage,
    worker_settings: Settings,
    worker_job: dict[str, Any],
) -> None:
    gpu_job(fake_store, worker_job)
    code = run(fake_store, fake_publisher, fake_samples, worker_settings, must_not_load)

    assert code == 1
    assert "VOICE_GPU_PREDICT_URL is not set" in fake_publisher.events[-1]["error"]


class PartStorage(FakeSampleStorage):
    """Serves uploaded part files back to the task that joins them."""

    def download(self, key: str) -> bytes:
        for uploaded, data, _ in self.uploads:
            if uploaded == key:
                return data
        return self.sample


def split_job(fake_store: FakeStore, worker_job: dict[str, Any]) -> dict[str, Any]:
    fake_store.update(
        worker_job["id"],
        {"partTexts": ["secret request.", "words follow."], "sampleTranscript": "Hi."},
    )
    return fake_store.get(worker_job["id"])


def test_split_parts_run_per_task_and_the_last_one_joins(
    fake_store: FakeStore,
    worker_settings: Settings,
    worker_job: dict[str, Any],
    fake_f5_tts: Any,
) -> None:
    job = split_job(fake_store, worker_job)
    samples = PartStorage(wav_bytes())
    first, second = FakePublisher(), FakePublisher()
    factory = engine_factory(worker_settings)

    assert run(fake_store, first, samples, worker_settings, factory, task_index=0) == 0
    assert [event["type"] for event in first.events][-1] == "partCompleted"
    assert all(event["part"] == 0 for event in first.events)
    after_first = fake_store.get(job["id"])
    assert after_first["partOutputs"] == {"0": f"voice_results/{job['id']}-part0.wav"}
    assert "assembledBy" not in after_first

    assert run(fake_store, second, samples, worker_settings, factory, task_index=1) == 0
    types = [event["type"] for event in second.events]
    assert types[-3:] == ["partCompleted", "uploading", "completed"]
    assert second.events[-1]["durationMs"] > 0
    assert all(event["part"] == 1 for event in second.events)
    for event in first.events + second.events:
        validate_event(event)

    document = fake_store.get(job["id"])
    validate_job(document)
    assert document["assembledBy"] == 1
    assert set(document["partClaims"]) == {"0", "1"}
    keys = [key for key, _, _ in samples.uploads]
    final = second.events[-1]["outputFile"]
    assert keys == [
        f"voice_results/{job['id']}-part0.wav",
        f"voice_results/{job['id']}-part1.wav",
        final,
    ]
    # The joined file is about both parts long, less one crossfade.
    import soundfile as sf
    import io

    lengths = [sf.info(io.BytesIO(data)).frames for _, data, _ in samples.uploads]
    rate = sf.info(io.BytesIO(samples.uploads[2][1])).samplerate
    assert lengths[2] == lengths[0] + lengths[1] - min(round(rate * 0.15), *lengths[:2])


def test_a_part_claims_once_and_extra_tasks_of_a_single_job_exit(
    fake_store: FakeStore,
    fake_publisher: FakePublisher,
    fake_samples: FakeSampleStorage,
    worker_settings: Settings,
    worker_job: dict[str, Any],
) -> None:
    # Not split: task 1 has nothing to do and must not claim the job.
    assert run(
        fake_store, fake_publisher, fake_samples, worker_settings, must_not_load, task_index=1
    ) == 0
    assert fake_store.get(worker_job["id"])["status"] == "queued"

    split_job(fake_store, worker_job)
    assert fake_store.claim_part(worker_job["id"], "exec-1", 0) is True
    # A retried task finds its part taken and exits without events.
    assert run(
        fake_store, fake_publisher, fake_samples, worker_settings, must_not_load, task_index=0
    ) == 0
    assert fake_publisher.events == []


def test_a_failed_part_fails_the_job_and_names_the_part(
    fake_store: FakeStore,
    fake_publisher: FakePublisher,
    fake_samples: FakeSampleStorage,
    worker_settings: Settings,
    worker_job: dict[str, Any],
) -> None:
    split_job(fake_store, worker_job)

    def broken() -> Any:
        raise RuntimeError("model load failed for words follow.")

    assert run(
        fake_store, fake_publisher, fake_samples, worker_settings, broken, task_index=1
    ) == 1
    failed = fake_publisher.events[-1]
    assert failed["type"] == "failed" and failed["part"] == 1
    assert "words follow." not in failed["error"]


def test_a_part_stops_between_chunks_once_another_part_failed(
    fake_store: FakeStore,
    fake_publisher: FakePublisher,
    worker_settings: Settings,
    worker_job: dict[str, Any],
    fake_f5_tts: Any,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """#132: the API failed the job; this part must not run its other chunks."""
    job = split_job(fake_store, worker_job)
    samples = PartStorage(wav_bytes())
    chunks_run: list[int] = []

    def infer_while_part_1_fails(self: FakeF5TTS, **kwargs: Any):
        for chunk in kwargs["progress"].tqdm(range(3)):
            chunks_run.append(chunk)
            if chunk == 0:
                # Part 1 fails while this part works on its first chunk.
                fake_store.update(job["id"], {"status": "failed", "error": "part 1 failed"})
        raise AssertionError("the part should have stopped between chunks")

    monkeypatch.setattr(FakeF5TTS, "infer", infer_while_part_1_fails)

    assert run(
        fake_store,
        fake_publisher,
        samples,
        worker_settings,
        engine_factory(worker_settings),
        task_index=0,
        status_check_seconds=0.0,
    ) == 0

    assert chunks_run == [0]
    # No failed event of its own, no part file, no partCompleted.
    types = [event["type"] for event in fake_publisher.events]
    assert "failed" not in types and "partCompleted" not in types
    assert samples.uploads == []
    document = fake_store.get(job["id"])
    assert document["error"] == "part 1 failed"
    assert "partOutputs" not in document


def test_a_part_does_not_start_generating_for_a_job_that_failed_while_it_loaded(
    fake_store: FakeStore,
    fake_publisher: FakePublisher,
    fake_samples: FakeSampleStorage,
    worker_settings: Settings,
    worker_job: dict[str, Any],
) -> None:
    job = split_job(fake_store, worker_job)

    def load_while_the_job_fails() -> Any:
        fake_store.update(job["id"], {"status": "failed", "error": "part 0 failed"})
        return FakeEngine()

    assert run(
        fake_store, fake_publisher, fake_samples, worker_settings, load_while_the_job_fails,
        task_index=1,
    ) == 0
    assert [event["type"] for event in fake_publisher.events] == ["running"]
    assert fake_samples.uploads == []


def test_split_parts_write_their_own_heartbeat(
    fake_store: FakeStore,
    worker_settings: Settings,
    worker_job: dict[str, Any],
    fake_f5_tts: Any,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    job = split_job(fake_store, worker_job)
    beats = []
    original = FakeStore.record_part_heartbeat

    def record(self: FakeStore, job_id: str, part: int):
        beats.append(part)
        return original(self, job_id, part)

    monkeypatch.setattr(FakeStore, "record_part_heartbeat", record, raising=False)
    original_infer = FakeF5TTS.infer

    def wait_for_a_beat(self: FakeF5TTS, **kwargs: Any):
        for _ in range(500):
            if beats:
                break
            import time

            time.sleep(0.01)
        return original_infer(self, **kwargs)

    monkeypatch.setattr(FakeF5TTS, "infer", wait_for_a_beat)

    assert run(
        fake_store,
        FakePublisher(),
        PartStorage(wav_bytes()),
        worker_settings,
        engine_factory(worker_settings),
        task_index=1,
        heartbeat_interval_seconds=0.01,
    ) == 0
    assert beats and set(beats) == {1}
    assert set(fake_store.get(job["id"])["partHeartbeats"]) == {"1"}


def _fail_job(store: FakeStore, job_id: str, error: str = "part 1 failed") -> None:
    store.update(job_id, {"status": "failed", "error": error})


def test_a_job_that_fails_during_the_result_upload_deletes_the_result(
    fake_store: FakeStore,
    fake_publisher: FakePublisher,
    fake_samples: FakeSampleStorage,
    worker_settings: Settings,
    worker_job: dict[str, Any],
    fake_f5_tts: Any,
) -> None:
    """#132: the API's cleanup may have listed the files before this upload."""
    fake_samples.on_upload = lambda key: _fail_job(fake_store, worker_job["id"])

    assert run(
        fake_store, fake_publisher, fake_samples, worker_settings, engine_factory(worker_settings)
    ) == 0

    [(key, _, _)] = fake_samples.uploads
    assert fake_samples.deleted == [key]
    assert "completed" not in [event["type"] for event in fake_publisher.events]
    assert fake_store.get(worker_job["id"])["status"] == "failed"


def test_a_part_skips_its_upload_for_a_job_that_failed_after_generation(
    fake_store: FakeStore,
    fake_publisher: FakePublisher,
    worker_settings: Settings,
    worker_job: dict[str, Any],
    fake_f5_tts: Any,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    job = split_job(fake_store, worker_job)
    samples = PartStorage(wav_bytes())
    original_finish = worker._finish_part

    def fail_then_finish(*args: Any, **kwargs: Any):
        # The job fails between the last chunk and the part upload.
        _fail_job(fake_store, job["id"])
        return original_finish(*args, **kwargs)

    monkeypatch.setattr(worker, "_finish_part", fail_then_finish)

    assert run(
        fake_store, fake_publisher, samples, worker_settings, engine_factory(worker_settings),
        task_index=0,
    ) == 0
    assert samples.uploads == []
    assert "partCompleted" not in [event["type"] for event in fake_publisher.events]


def test_a_part_deletes_its_part_file_when_the_job_fails_during_the_upload(
    fake_store: FakeStore,
    fake_publisher: FakePublisher,
    worker_settings: Settings,
    worker_job: dict[str, Any],
    fake_f5_tts: Any,
) -> None:
    job = split_job(fake_store, worker_job)
    samples = PartStorage(wav_bytes())
    samples.on_upload = lambda key: _fail_job(fake_store, job["id"])

    assert run(
        fake_store, fake_publisher, samples, worker_settings, engine_factory(worker_settings),
        task_index=0,
    ) == 0
    part_file = f"voice_results/{job['id']}-part0.wav"
    assert [key for key, _, _ in samples.uploads] == [part_file]
    assert samples.deleted == [part_file]
    assert "partOutputs" not in fake_store.get(job["id"])


def test_the_joining_part_deletes_the_joined_result_of_a_job_that_failed_meanwhile(
    fake_store: FakeStore,
    worker_settings: Settings,
    worker_job: dict[str, Any],
    fake_f5_tts: Any,
) -> None:
    job = split_job(fake_store, worker_job)
    samples = PartStorage(wav_bytes())
    factory = engine_factory(worker_settings)
    assert run(fake_store, FakePublisher(), samples, worker_settings, factory, task_index=0) == 0

    def fail_on_the_joined_upload(key: str) -> None:
        if "-part" not in key:
            _fail_job(fake_store, job["id"])

    samples.on_upload = fail_on_the_joined_upload
    second = FakePublisher()
    assert run(fake_store, second, samples, worker_settings, factory, task_index=1) == 0

    joined = [key for key, _, _ in samples.uploads if "-part" not in key]
    assert len(joined) == 1
    assert samples.deleted == joined
    assert "completed" not in [event["type"] for event in second.events]
    assert fake_store.get(job["id"])["status"] == "failed"


class _FailsWhilePublishing(FakePublisher):
    """The terminal event can't be published, and the job fails meanwhile."""

    def __init__(self, store: FakeStore, job_id: str) -> None:
        super().__init__(fail_on={"completed"})
        self._store = store
        self._job_id = job_id

    def publish(self, event: Any) -> None:
        if event["type"] == "completed":
            _fail_job(self._store, self._job_id, "the sweep failed it")
        super().publish(event)


def test_the_completed_fallback_never_overwrites_a_failed_job(
    fake_store: FakeStore,
    fake_samples: FakeSampleStorage,
    worker_settings: Settings,
    worker_job: dict[str, Any],
    fake_f5_tts: Any,
) -> None:
    publisher = _FailsWhilePublishing(fake_store, worker_job["id"])

    assert run(
        fake_store, publisher, fake_samples, worker_settings, engine_factory(worker_settings)
    ) == 0

    document = fake_store.get(worker_job["id"])
    assert document["status"] == "failed"
    assert document["error"] == "the sweep failed it"
    assert "outputFile" not in document
    [(key, _, _)] = fake_samples.uploads
    assert fake_samples.deleted == [key]


class _NotPublished:
    def emit(self, *_args: Any, **_kwargs: Any) -> bool:
        return False


def test_the_failed_fallback_never_overwrites_a_completed_job(fake_store: FakeStore) -> None:
    job = fake_store.create({"voiceSampleFile": "uploads/a.wav", "transcription": "Hi."})
    fake_store.update(job["id"], {"status": "completed", "outputFile": "voice_results/x.wav"})

    worker._report_failure(_NotPublished(), fake_store, job["id"], "late error")  # type: ignore[arg-type]

    document = fake_store.get(job["id"])
    assert document["status"] == "completed"
    assert "error" not in document


def test_the_completed_fallback_still_completes_a_running_job(
    fake_store: FakeStore, fake_samples: FakeSampleStorage
) -> None:
    job = fake_store.create({"voiceSampleFile": "uploads/a.wav", "transcription": "Hi."})
    fake_store.update(job["id"], {"status": "running"})

    worker._report_completed(
        _NotPublished(), fake_store, job["id"], "voice_results/x.wav", 1200, fake_samples  # type: ignore[arg-type]
    )

    document = fake_store.get(job["id"])
    assert document["status"] == "completed"
    assert document["audioDurationMs"] == 1200
    assert fake_samples.deleted == []
