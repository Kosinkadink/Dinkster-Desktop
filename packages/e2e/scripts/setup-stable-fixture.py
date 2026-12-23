"""Install the approved full-pack Stable fixture through normal source admission."""

import hashlib
import json
import os
import socket
import subprocess
import sys
import tempfile
from pathlib import Path


def run(command, output, timeout=1800):
    with output.open("w", encoding="utf-8") as stdout, output.with_suffix(".log").open(
        "w", encoding="utf-8"
    ) as stderr:
        completed = subprocess.run(command, stdout=stdout, stderr=stderr, timeout=timeout)
    completed.check_returncode()
    return json.loads(output.read_text(encoding="utf-8"))


def prepare(directory, variant, pin, catalog):
    from dinkster.registries import (
        NamedRegistry,
        RegistryConfig,
        StaticPackIndex,
        http_registry_fetcher,
        read_registry_pack_locks,
        registry_source_lock,
        resolve_release,
    )
    from dinkster_registry import Lockfile
    from dinkster_store import pack_archive_path
    from dinkster_supervisor.environment_artifacts import engine_package_versions
    from dinkster_supervisor.environment_pack_metadata import target_markers

    inputs = json.loads((directory / "release.json").read_text())
    packages = engine_package_versions(inputs["engine"], variant)
    markers = target_markers(inputs["base"])
    sources = Lockfile.from_record_json(catalog.read_text())
    assert {entry.pack for entry in sources.packs} == set(inputs["engine"]["defaultPacks"])
    registry = NamedRegistry("", "https://registry.dinkster.org")
    index = StaticPackIndex(directory / "index")
    fetch = http_registry_fetcher(registry.endpoint, index=index)
    artifacts = directory / "artifacts"
    artifacts.mkdir()
    for entry in sources.packs:
        selected = resolve_release(
            registry, entry.pack, entry.version,
            engine_version=inputs["engine"]["version"],
            engine_packages=packages, markers=markers, index=index,
        )
        assert selected.artifact_digest == entry.artifact_digest
        archive = pack_archive_path(artifacts, entry.artifact_digest)
        archive.parent.mkdir(parents=True, exist_ok=True)
        archive.write_bytes(fetch(selected))
        admitted = registry_source_lock(
            selected, archive, engine_version=inputs["engine"]["version"],
        )
        assert admitted == entry
    locks = read_registry_pack_locks(
        RegistryConfig(), sources, variant=variant, base_id=pin["variants"][variant]["base"],
        selected=registry, index=index, engine_packages=packages, markers=markers,
    )
    expected = pin["variants"][variant]["locks"]
    assert {f"{lock.execution_id}.json" for lock in locks} == set(expected)
    output = directory / "locks"
    output.mkdir()
    for lock in locks:
        path = output / f"{lock.execution_id}.json"
        # The approved digest covers canonical LF bytes on every hosted OS.
        path.write_bytes(lock.to_json().encode("ascii"))
        assert hashlib.sha256(path.read_bytes()).hexdigest() == expected[path.name]
    return {"packs": len(sources.packs), "locks": len(locks)}


def main():
    project, directory = (Path(value).resolve() for value in sys.argv[1:3])
    variant = sys.argv[3]
    fixtures = Path(__file__).resolve().parent.parent / "fixtures"
    pin = json.loads((fixtures / "stable-switch.json").read_text())
    catalog = fixtures / "stable-switch.lock"
    assert pin["catalogSha256"] == "bf04f8b7bc12db47f2bda16cfdf63049589fcda586b2d6f89482ef02a5ec87ef"
    assert hashlib.sha256(catalog.read_bytes()).hexdigest() == pin["catalogSha256"]
    if len(sys.argv) == 5 and sys.argv[4] == "--prepare":
        print(json.dumps(prepare(directory, variant, pin, catalog)))
        return

    # Match HomeProcess: resolve uv and CLI children from the selected tools.
    tools = [str(Path(sys.executable).parent)]
    if sys.platform == "win32":
        tools.append(str(Path(sys.executable).parent / "Scripts"))
    os.environ["PATH"] = os.pathsep.join([*tools, os.environ.get("PATH", "")])

    from dinkster_supervisor.environment_artifacts import acquire, discover
    from dinkster_supervisor.environment_generations import prepare_engine_interpreter
    from dinkster_supervisor.environment_state import writer_lock
    from dinkster_supervisor.environment_stores import select_store

    directory.mkdir()
    store = select_store(project, None)
    store.mkdir(parents=True, exist_ok=True)
    with writer_lock(store):
        release = discover(("https://releases.dinkster.org",), "stable", store=store)
        assert release.channel.engine_release == pin["engineRelease"]
        assert release.bases[variant]["id"] == pin["variants"][variant]["base"]
        (directory / "release.json").write_text(json.dumps({
            "engine": release.engine, "base": release.bases[variant],
        }))
        constraints = acquire(release, variant, store)
        with tempfile.TemporaryDirectory(dir=store, prefix="fixture-") as temporary:
            python = prepare_engine_interpreter(
                Path(temporary) / "engine", store=store,
                base=pin["variants"][variant]["base"], constraints=constraints,
            )
            prepared = run([
                str(python), "-I", "-B", str(Path(__file__).resolve()),
                str(project), str(directory), variant, "--prepare",
            ], directory / "preparation.json")
    command = [sys.executable, "-I", "-m", "dinkster_supervisor.environment", "--root", str(project)]
    locks = [argument for path in sorted((directory / "locks").glob("*.json"))
             for argument in ("--pack-lock", str(path))]
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
    failure = None
    try:
        setup = run([
            *command, "setup", "--channel", "stable", "--variant", variant,
            "--port", str(port), "--engine-release", pin["engineRelease"],
            "--base-id", pin["variants"][variant]["base"],
            "--mirror", "https://releases.dinkster.org",
            "--catalog-lock", str(catalog), "--artifacts", str(directory / "artifacts"),
            *locks, "--yes", "--json",
        ], directory / "setup.json")
        assert setup["status"] == "applied"
        generation = project / "builds" / (project / "current").read_text().strip()
        # The installed writer may use native line endings; source fields cannot change.
        assert (generation / "dinkster.lock").read_text().encode("utf-8") == catalog.read_bytes()
        record = json.loads((generation / "build.json").read_text())
        assert record["engine"]["release"] == pin["engineRelease"]
    except BaseException as error:
        failure = error
        raise
    finally:
        try:
            stopped = run(
                [*command, "stop", "--yes", "--json"], directory / "stop.json", timeout=120,
            )
            assert all(engine["state"] == "stopped" for engine in stopped["engines"])
        except BaseException:
            if failure is None:
                raise
            import traceback
            traceback.print_exc()
    # Keep the full file inventory in evidence, not the bounded CLI response.
    (directory / "generation.json").write_text(json.dumps(record), encoding="utf-8")
    summary = {key: record[key] for key in ("generation", "engine", "base", "variant")}
    print(json.dumps({**prepared, "catalogSha256": pin["catalogSha256"], "generation": summary}))


if __name__ == "__main__":
    main()
