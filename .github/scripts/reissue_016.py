"""One authorized reissue. Keep both sets of signed assets intact."""
import hashlib
import json
import os
from pathlib import Path
import sys

import publish as p
from publish import api, git, master, parent, refs, require, tag, tag_ref

original = "a02edbdfdf72284c8c543990c5636e15fa43ef1f"
record = "releases/488148699"
archive = "original-016-" + original
initial = {master: parent, tag_ref: original}


def check_original():
    old = api(record)
    assets = sorted((a["name"], a["digest"]) for a in old["assets"])
    require(old["target_commitish"] == original and old["author"]["login"] == p.bot
            and old["name"] == "Weft v0.1.16" and not old["immutable"] and not old["prerelease"]
            and (old["tag_name"], old["draft"]) in [(tag, False), (archive, True)]
            and all(a["uploader"]["login"] == p.bot and a["state"] == "uploaded" for a in old["assets"])
            and hashlib.sha256(json.dumps(assets).encode()).hexdigest()
            == "b9a8f8ad316a09240255be56a357d0ed964ca4f838da7e184b60bc7dce9c8056",
            "The original v0.1.16 release changed")
    return old["draft"]


def restore_original():
    # A lost push response is not evidence that the refs stayed put.
    if refs().get(tag_ref) == original and check_original() and p.find_release() is None:
        require(refs().get(tag_ref) == original, "Original tag changed")
        api(record, "PATCH", draft=False, tag_name=tag, target_commitish=original, make_latest="true")
        require(not check_original(), "Could not restore original release")


def reissue():
    root = Path(os.environ["RUNNER_TEMP"])
    source, assets = root / "version", root / "assets"
    hashes, date = p.packages(assets)
    commit = p.release_commit(source, hashes, date)
    body = (source / "NOTES.md").read_text().strip() + "\n\n" + p.release_stamp(commit, hashes["SHA256SUMS.txt"])
    final = dict(tag_name=tag, target_commitish=commit, name=f"Weft {tag}", prerelease=False, body=body)
    staging = dict(final, tag_name="staged-016-" + os.environ["GITHUB_RUN_ID"], target_commitish=parent)

    def staged():
        return p.find_release(staging["tag_name"])

    current = refs()
    if current.get(tag_ref) == original:
        try:
            require(current == initial, "Master moved before publication")
            # Fully upload and authenticate the replacement before unlisting
            # the original. Its release ID and all of its assets are preserved.
            draft = p.upload(staged(), staging, hashes, assets, staged)
            if not check_original():
                require(refs() == initial and p.find_release(archive) is None, "Unexpected release state")
                api(record, "PATCH", draft=True, tag_name=archive, target_commitish=original)
            require(check_original() and p.find_release() is None and refs() == initial, "Cannot switch safely")
            git("push", "--atomic", f"--force-with-lease={master}:{parent}",
                f"--force-with-lease={tag_ref}:{original}", "origin", f"{commit}:{master}", f"{commit}:{tag_ref}")
        except (Exception, SystemExit):
            restore_original()
            raise
    else:
        # Only the original signed run can reconstruct the exact same commit.
        p.verify_refs(commit)
        require(check_original(), "Missing original draft")
        published = p.find_release()
        if published:
            require(not published["draft"] and not p.missing(published, final, hashes)
                    and api("releases/latest")["id"] == published["id"], "Unexpected release")
            return
        draft = staged()

    p.verify_refs(commit)
    require(draft and draft["draft"] and not p.missing(draft, staging, hashes), "Missing staged build")
    result = api(f"releases/{draft['id']}", "PATCH", **final, draft=False, make_latest="true")
    require(not result["draft"] and not p.missing(result, final, hashes)
            and result["id"] == draft["id"] == api("releases/latest")["id"], "Release verification failed")
    p.verify_refs(commit)
    require(check_original(), "Original release was not retained")


if __name__ == "__main__":
    require(sys.argv[1:] in (["--check"], ["--publish"]) and os.environ["REISSUE_016"] == "true"
            and os.environ["TRIAL"] == "false" and p.repo == "GentleCold/weft" and tag == "v0.1.16"
            and os.environ["GITHUB_REF"] == master and git("rev-parse", "HEAD") == parent and parent != original,
            "Expected an authorized v0.1.16 reissue on master")
    git("merge-base", "--is-ancestor", original, parent)
    p.check_build()
    if sys.argv[1] == "--check":
        require(refs() == initial and not check_original(), "Original release no longer current")
    else:
        reissue()
