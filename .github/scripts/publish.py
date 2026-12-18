"""Publish one signed build. A failed job can resume only with its original inputs."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys


repo = os.environ["GITHUB_REPOSITORY"]
parent = os.environ["GITHUB_SHA"]
version = os.environ["RELEASE_VERSION"]
tag = f"v{version}"
master = "refs/heads/master"
tag_ref = f"refs/tags/{tag}"
bot = "github-actions[bot]"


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


def find_release(label=tag):
    # A tag lookup alone can miss drafts. Never treat a failed list as absence.
    pages = subprocess.check_output(["gh", "api", "--paginate", "--slurp", f"repos/{repo}/releases?per_page=100"])
    matches = [r for page in json.loads(pages) for r in page if r["tag_name"] == label]
    require(len(matches) <= 1, f"Multiple releases for {tag}")
    return matches[0] if matches else None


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
    return git("-c", f"user.name={bot}", "-c", f"user.email=41898282+{bot}@users.noreply.github.com",
               "commit-tree", tree, "-p", parent, "-m", f"chore(release): {tag}",
               "-m", f"- Set the version to {version}\n- Update CHANGELOG.md",
               "-m", f"Release-Run: {os.environ['GITHUB_RUN_ID']}\nSHA256SUMS: {hashes['SHA256SUMS.txt']}",
               GIT_AUTHOR_DATE=date, GIT_COMMITTER_DATE=date)


def missing(release, identity, hashes, starters=None):
    require(type(release.get("id")) is int and release["id"] > 0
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
    git("push", "--atomic", f"--force-with-lease={master}:{parent}", f"--force-with-lease={tag_ref}:",
        "origin", f"{commit}:{master}", f"{commit}:{tag_ref}")
    verify_refs(commit)


def publish():
    temp = Path(os.environ["RUNNER_TEMP"])
    source, assets = temp / "version", temp / "assets"
    hashes, date = packages(assets)
    commit = release_commit(source, hashes, date)
    identity = dict(tag_name=tag, target_commitish=commit, name=f"Weft {tag}", prerelease=False,
                    body=(source / "NOTES.md").read_text().strip())
    identity["body"] += "\n\n" + release_stamp(commit, hashes["SHA256SUMS.txt"])
    release = find_release()
    if refs() == {master: parent}:
        require(release is None, f"Release already exists for {tag}")
        push(commit)
    else:
        verify_refs(commit)
        if release and not release["draft"]:
            require(not missing(release, identity, hashes), "Incomplete release")
            return

    def checked():
        current = find_release()
        verify_refs(commit)
        return current

    draft = upload(release, identity, hashes, assets, checked)
    result = api(f"releases/{draft['id']}", "PATCH", draft=False)
    require(result["id"] == draft["id"] and not result["draft"]
            and not missing(result, identity, hashes), "Could not verify published release")


def check_build():
    ci = api(f"actions/workflows/ci.yml/runs?event=push&branch=master&head_sha={parent}&per_page=1")["workflow_runs"]
    require(ci and ci[0]["head_sha"] == parent and ci[0]["head_branch"] == "master" and ci[0]["event"] == "push"
            and ci[0]["status"] == "completed" and ci[0]["conclusion"] == "success",
            "The exact master parent must have green CI")


if __name__ == "__main__":
    if sys.argv[1:] == ["--packages"]:
        packages(Path("assets"))
        sys.exit(0)
    require(sys.argv[1:] in (["--check"], ["--publish"]), "Expected --check or --publish")
    require(os.environ["GITHUB_REF"] == master and git("rev-parse", "HEAD") == parent,
            "Expected the dispatched master commit")
    require(os.environ["TRIAL"] == "false", "Cannot publish a trial")
    check_build()
    if sys.argv[1] == "--check":
        require(refs() == {master: parent}, "Master moved or tag already exists")
        require(find_release() is None, f"Release already exists for {tag}")
    else:
        publish()
