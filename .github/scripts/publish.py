"""Publish one signed build. A failed job can resume only with its original inputs."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tomllib


repo = os.environ["GITHUB_REPOSITORY"]
parent = os.environ["GITHUB_SHA"]
version = os.environ["RELEASE_VERSION"]
tag = f"v{version}"
master = "refs/heads/master"
tag_ref = f"refs/tags/{tag}"
bot = "github-actions[bot]"
reissue = os.environ.get("REPLACE_019") == "true"
# The only tag that may move. Its original release, notes and complete
# set of uploaded names and digests must still match before removal.
original = "852b05b6b77696752bf814694b0436baa062df62"
original_id = 485683251
original_assets = "7ed08c578957eae7f4710d3a2865f249564af776729a61ad266584c76f2e0a20"
staging_prefix = "weft-pending-019-"
stage = staging_prefix + os.environ["GITHUB_RUN_ID"]


def require(ok, message):
    if not ok:
        raise SystemExit(message)


def git(*args, **env):
    return subprocess.check_output(
        ["git", "-c", "credential.helper=!gh auth git-credential", *args],
        env={**os.environ, **env}, text=True,
    ).strip()


def refs():
    lines = git("ls-remote", "--refs", "origin", master, tag_ref).splitlines()
    return {ref: sha for sha, ref in (line.split() for line in lines)}


def api(path, method="GET", **data):
    args = ["gh", "api", f"repos/{repo}/{path}", "--method", method]
    if data:
        args += ["--input", "-"]
    result = subprocess.check_output(args, input=json.dumps(data).encode() if data else None)
    if method != "DELETE":  # Deleting a release asset returns 204 No Content.
        return json.loads(result)


def check_head(current, commit):
    head = current[master]
    if head != commit:
        # A later merge may have landed after our atomic push. Compare immutable
        # SHAs, since the publishing checkout only contains the dispatched parent.
        comparison = api(f"compare/{commit}...{head}?per_page=1")
        require(comparison["status"] == "ahead" and comparison["merge_base_commit"]["sha"] == commit,
                "Master does not descend from this signed run")
        require(refs() == current, "Master or tag moved during ancestry check")


def verify_refs(commit):
    current = refs()
    require(set(current) == {master, tag_ref} and current[tag_ref] == commit, "Missing master or wrong release tag")
    check_head(current, commit)


def release_stamp(commit, digest):
    return f"Build `{commit}` · SHA256SUMS.txt `{digest}`"


def inventory(entries):
    # Include the signed checksum list and its signature as well as
    # everything it authenticates. GitHub reports sha256:<hex> digests.
    lines = sorted(f"{digest}  {name}\n" for name, digest in entries)
    return hashlib.sha256("".join(lines).encode()).hexdigest()


def asset_inventory(release):
    assets = release["assets"]
    expected = package_names("0.1.9")
    require(len(assets) == len(expected) and {a["name"] for a in assets} == expected
            and all(a["state"] == "uploaded" and a["uploader"]["login"] == bot for a in assets),
            "Unexpected 0.1.9 packages")
    return inventory((a["name"], a["digest"]) for a in assets)


def published_019(release):
    # A draft can retain the old target_commitish after publication. Check
    # the actual tag and its commit trailer, independent of editable notes.
    ref = "refs/tags/v0.1.9"
    commit, _, name = git("ls-remote", "--refs", "origin", ref).partition("\t")
    if not release or release["draft"] or release["prerelease"] or name != ref:
        return False
    actual = asset_inventory(release)
    if release["id"] == original_id:
        return commit == original and actual == original_assets
    digest = git("show", "-s", "--format=%(trailers:key=SHA256SUMS,valueonly)", commit)
    expected = git("show", "-s", "--format=%(trailers:key=Assets-SHA256,valueonly)", commit)
    return (commit != original and actual == expected and len(digest) == 64
            and any(a["name"] == "SHA256SUMS.txt" and a["digest"] == "sha256:" + digest
                    for a in release["assets"]))


def releases():
    # The tag lookup alone can miss drafts. Never treat a failed list as absence.
    pages = subprocess.check_output(["gh", "api", "--paginate", "--slurp", f"repos/{repo}/releases?per_page=100"])
    rows = [r for page in json.loads(pages) for r in page]

    def unique(name):
        matches = [r for r in rows if r["tag_name"] == name]
        require(len(matches) <= 1, f"Multiple releases for {name}")
        return matches[0] if matches else None

    if reissue:
        known = {f"v0.1.{patch}" for patch in range(10)} | {stage}
        require(all(r["tag_name"] in known for r in rows), "A later or unexpected release exists")
    else:
        require(not any(r["tag_name"].startswith(staging_prefix) for r in rows),
                "Complete the pending 0.1.9 reissue before another release")
        if repo == "GentleCold/weft" and tag != "v0.1.9":
            previous = tomllib.loads(git("show", f"{parent}:Cargo.toml"))["workspace"]["package"]["version"]
            if previous == "0.1.9":
                require(published_019(unique("v0.1.9")), "The 0.1.9 tag does not match a completed release")
    return unique(tag), unique(stage)


def check_original(release):
    require(reissue and release and release["id"] == original_id
            and release["tag_name"] == tag and release["target_commitish"] == original
            and release["name"] == f"Weft {tag}" and release["author"]["login"] == bot
            and release["draft"] is False and release["prerelease"] is False
            and release["immutable"] is False and release["published_at"], "Unexpected original release")
    require(hashlib.sha256(release["body"].encode()).hexdigest()
            == "1d2428d4ea74a9a64c17cdc29fd5bd82f87cabf13f7ed88126877ef44c2f3abf", "Original notes changed")
    require(asset_inventory(release) == original_assets, "Original digests changed")


def initial_refs():
    return {master: parent, tag_ref: original} if reissue else {master: parent}


def check_previous(release):
    if reissue:
        check_original(release)
    else:
        require(release is None, f"Release already exists for {tag}")


def installers(v):
    return {"windows-x86_64": f"Weft_{v}_x64-setup.exe", "darwin-aarch64": f"Weft_{v}_aarch64.app.tar.gz"}


def package_names(v):
    label = f"v{v}"
    signed = {
        *installers(v).values(), f"weft-server-{label}-aarch64-apple-darwin.tar.gz",
        f"weft-server-{label}-x86_64-unknown-linux-gnu.tar.gz", f"weft-server-{label}-x86_64-pc-windows-msvc.zip",
        "SHA256SUMS.txt",
    }
    return signed | {name + ".sig" for name in signed} | {
        "latest.json", f"Weft_{v}_aarch64.dmg", f"Weft-{label}-ios-arm64-unsigned.ipa",
        f"Weft-{label}-android-arm64.apk",
    }


def packages(assets):
    # The workflow has authenticated SHA256SUMS.txt and its signed version.
    expected = package_names(version)
    require({p.name for p in assets.iterdir()} == expected, "Unexpected release asset set")
    hashes = {}
    for path in assets.iterdir():
        require(path.is_file() and not path.is_symlink() and path.stat().st_size, f"Invalid asset {path.name}")
        with path.open("rb") as stream:
            hashes[path.name] = hashlib.file_digest(stream, "sha256").hexdigest()
    lines = (assets / "SHA256SUMS.txt").read_text().splitlines()
    listed = expected - {"SHA256SUMS.txt", "SHA256SUMS.txt.sig"}
    require(sorted(lines) == sorted(f"{hashes[name]}  {name}" for name in listed), "Checksum mismatch")
    manifest = json.loads((assets / "latest.json").read_text())
    base = f"{os.environ['GITHUB_SERVER_URL']}/{repo}/releases/download/{tag}"
    platforms = {key: {"url": f"{base}/{name}", "signature": (assets / (name + ".sig")).read_text().strip()}
                 for key, name in installers(version).items()}
    require(manifest["version"] == version and manifest["platforms"] == platforms, "Wrong updater manifest")
    return hashes, manifest["pub_date"]


def release_commit(source, hashes, date):
    files = ["Cargo.toml", "Cargo.lock", "CHANGELOG.md"]
    for name in files:
        shutil.copyfile(source / name, name)
    git("add", "--", *files)
    tree = git("write-tree")
    require(tree == os.environ["RELEASE_TREE"], "Prepared source differs from the build")
    # Reconstruct the same object after a lost push response. A fresh run or
    # a different signed package set must never adopt an existing tag.
    replaces = ""
    if reissue:
        digest = inventory((name, "sha256:" + value) for name, value in hashes.items())
        replaces = f"Replaces: {original}\nAssets-SHA256: {digest}\n"
    return git("-c", f"user.name={bot}", "-c", f"user.email=41898282+{bot}@users.noreply.github.com",
               "commit-tree", tree, "-p", parent, "-m", f"chore(release): {tag}",
               "-m", f"- Set the version to {version}\n- Update CHANGELOG.md",
               "-m", f"{replaces}Release-Run: {os.environ['GITHUB_RUN_ID']}\nSHA256SUMS: {hashes['SHA256SUMS.txt']}",
               GIT_AUTHOR_DATE=date, GIT_COMMITTER_DATE=date)


def missing(release, identity, hashes, starters=None):
    if reissue and release["draft"] is False:
        identity = {key: value for key, value in identity.items() if key != "target_commitish"}
    require(type(release.get("id")) is int and release["id"] > 0
            and (not reissue or release["id"] != original_id)
            and type(release["draft"]) is bool and release["author"]["login"] == bot
            and all(release[k] == v for k, v in identity.items()),
            f"Unrelated release for {tag}")
    if release["draft"]:
        require(release.get("published_at") is None and not release.get("immutable"),
                "Expected a mutable, unpublished draft")
    pending = set(hashes)
    for asset in release["assets"]:
        name = asset["name"]
        require(name in pending, f"Unexpected or duplicate release asset: {name}")
        require((asset.get("uploader") or {}).get("login") == bot, f"Unexpected uploader for {name}")
        if starters is not None and asset["state"] == "starter":
            # GitHub may leave an empty placeholder after a failed upload.
            asset_id = asset.get("id")
            require(release["draft"] and asset.get("size") == 0 and asset.get("digest") is None
                    and type(asset_id) is int and asset_id > 0
                    and sum(a["id"] == asset_id for a in release["assets"]) == 1,
                    f"Cannot safely retry upload: {name}")
            starters[name] = asset_id
        else:
            require(asset["state"] == "uploaded" and asset["digest"] == "sha256:" + hashes[name],
                    f"Conflicting release asset: {name}")
        pending.remove(name)
    require(release["draft"] or not pending, "Published release is incomplete")
    return pending


def resume(release, identity, hashes, checked_draft):
    starters = {}
    pending = missing(release, identity, hashes, starters)
    if not starters:
        return pending

    # Recheck the whole draft immediately before each removal and once more
    # before uploading. Never delete a completed asset or overwrite by name.
    while True:
        current = checked_draft()
        require(current and current.get("id") == release["id"] and current["draft"] is True,
                "Draft changed during recovery")
        found = {}
        require(missing(current, identity, hashes, found) == pending and found == starters,
                "Draft assets changed during recovery")
        if not starters:
            return pending
        name, asset_id = starters.popitem()
        api(f"releases/assets/{asset_id}", "DELETE")
        pending.add(name)


def upload(release, identity, hashes, assets, checked_draft):
    if release is None:
        release = api("releases", "POST", draft=True, **identity)
        pending = missing(release, identity, hashes)
    else:
        require(release["draft"] is True, "Expected an unpublished draft")
        pending = resume(release, identity, hashes, checked_draft)
    require(release["draft"], "Expected an unpublished draft")
    path = f"releases/{release['id']}"
    for name in sorted(pending):
        subprocess.run([
            "curl", "--fail", "--silent", "--show-error", "--output", os.devnull,
            "--header", "@-", "--header", "Content-Type: application/octet-stream",
            "--request", "POST", "--upload-file", assets / name,
            f"https://uploads.github.com/repos/{repo}/{path}/assets?name={name}",
        ], input=f"Authorization: Bearer {os.environ['GH_TOKEN']}\n".encode(), check=True)

    current = checked_draft()
    require(current and current["id"] == release["id"] and current["draft"], "Draft changed during upload")
    require(not missing(current, identity, hashes), "Incomplete upload")
    return current


def push(commit):
    lease = original if reissue else ""
    git("push", "--atomic", f"--force-with-lease={master}:{parent}", f"--force-with-lease={tag_ref}:{lease}",
        "origin", f"{commit}:{master}", f"{commit}:{tag_ref}")
    verify_refs(commit)


def stage_reissue(commit, draft, identity, hashes, assets, before):
    # A new tag named in a draft is not created until publication. Upload
    # everything against the dispatched parent while the original is live.
    staged = dict(identity, tag_name=stage, target_commitish=parent)
    if before:
        def checked():
            require(refs() == initial_refs(), "Master or tag moved while staging")
            current, pending = releases()
            check_original(current)
            return pending

        draft = upload(draft, staged, hashes, assets, checked)
        # A rerun can change the result during a long upload.
        check_build()
        push(commit)
    # A retry after the atomic push may only use this run's full draft.
    # Check the original once more immediately before the short cutover.
    current, pending = releases()
    require(draft and pending and draft["id"] == pending["id"] and pending["draft"]
            and not missing(pending, staged, hashes), "Replacement draft changed")
    verify_refs(commit)
    if current:
        check_original(current)
        check_original(api(f"releases/{original_id}"))
        api(f"releases/{original_id}", "DELETE")
    # Deleting the old publication must leave the replacement tag and
    # this run's private draft intact. A failed check is safe to resume.
    ready = api(f"releases/{pending['id']}")
    require(ready["id"] == pending["id"] and ready["draft"] and not missing(ready, staged, hashes),
            "Replacement draft changed during cutover")
    verify_refs(commit)
    return ready


def retire_stale_draft(current, release, draft, identity, hashes):
    # A merge during staging can strand a partial draft before the push.
    # A retry of *that run* alone may retire it. Never do this if the tag
    # moved, even when the push response was lost.
    check_head(current, parent)
    check_original(release)
    staged = dict(identity, tag_name=stage, target_commitish=parent)
    require(draft["draft"] is True, "Expected the interrupted reissue draft")
    starters = {}
    pending = missing(draft, staged, hashes, starters)
    check_original(api(f"releases/{original_id}"))
    saved = api(f"releases/{draft['id']}")
    checked = {}
    require(saved["id"] == draft["id"] and saved["draft"] is True
            and missing(saved, staged, hashes, checked) == pending and checked == starters
            and refs() == current, "Staged draft or refs changed before recovery")
    api(f"releases/{draft['id']}", "DELETE")
    raise SystemExit("Retired this run's unpublished draft. Trial and publish the new master instead.")


def publish():
    temp = Path(os.environ["RUNNER_TEMP"])
    source, assets = temp / "version", temp / "assets"
    hashes, date = packages(assets)
    commit = release_commit(source, hashes, date)
    identity = dict(tag_name=tag, target_commitish=commit, name=f"Weft {tag}", prerelease=False,
                    body=(source / "NOTES.md").read_text().strip())
    if reissue:
        identity["body"] += "\n\n" + release_stamp(commit, hashes["SHA256SUMS.txt"])
    release, draft = releases()
    current = refs()
    before = current == initial_refs()
    if before:
        check_previous(release)
        if reissue:
            # After the leased push this run's reconstructed commit and
            # signed draft are the proof. CI records can expire or change.
            check_build()
    elif reissue and draft and current.get(tag_ref) == original and master in current:
        retire_stale_draft(current, release, draft, identity, hashes)
    else:
        verify_refs(commit)
        if release and not release["draft"] and (not reissue or release["id"] != original_id):
            require(not draft and not missing(release, identity, hashes), "Incomplete release")
            return release["id"], commit

    if reissue:
        draft = stage_reissue(commit, draft, identity, hashes, assets, before)
        changes = dict(tag_name=tag, target_commitish=commit, make_latest="true")
    else:
        if before:
            push(commit)

        def checked():
            current, _ = releases()
            verify_refs(commit)
            return current

        draft = upload(release, identity, hashes, assets, checked)
        changes = {}

    result = api(f"releases/{draft['id']}", "PATCH", draft=False, **changes)
    require(result["id"] == draft["id"] and not result["draft"]
            and not missing(result, identity, hashes), "Could not verify published release")
    return result["id"], commit


def check_build():
    ci = api(f"actions/workflows/ci.yml/runs?event=push&branch=master&head_sha={parent}&per_page=1")["workflow_runs"]
    require(ci and ci[0]["head_sha"] == parent and ci[0]["head_branch"] == "master" and ci[0]["event"] == "push"
            and ci[0]["status"] == "completed" and ci[0]["conclusion"] == "success",
            "The exact master parent must have green CI")
    if reissue and os.environ["TRIAL"] == "false":
        runs = api(f"actions/workflows/release.yml/runs?event=workflow_dispatch&branch=master"
                   f"&head_sha={parent}&status=success&per_page=100")["workflow_runs"]
        require(any(run["head_sha"] == parent and run["display_title"] == "Trial reissue 0.1.9"
                    and run["conclusion"] == "success" for run in runs),
                "Run a successful reissue trial on the same master commit first")


if __name__ == "__main__":
    if sys.argv[1:] == ["--packages"]:
        packages(Path("assets"))
        sys.exit(0)
    require(sys.argv[1:] in (["--check"], ["--publish"]), "Expected --check or --publish")
    require(os.environ["GITHUB_REF"] == master and git("rev-parse", "HEAD") == parent,
            "Expected the dispatched master commit")
    require(os.environ["TRIAL"] == "false" or (reissue and sys.argv[1] == "--check"), "Cannot publish a trial")
    if reissue:
        require(repo == "GentleCold/weft" and version == "0.1.9" and parent != original, "Wrong reissue target")
        require(git("merge-base", original, parent) == original, "Expected a descendant of the original release")
    if not reissue or sys.argv[1] == "--check":
        check_build()
    if sys.argv[1] == "--check":
        require(refs() == initial_refs(), "Master moved or wrong release tag")
        release, draft = releases()
        require(not draft, "Resume the publish job with its original artifacts")
        check_previous(release)
    else:
        release_id, commit = publish()
        if reissue:
            latest = api("releases/latest")
            require(latest["tag_name"] == tag and latest["id"] == release_id != original_id
                    and published_019(latest), "Reissue is not the latest release")
            verify_refs(commit)
