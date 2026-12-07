#!/usr/bin/env python3
"""Delete old `sha-*` tags from a Docker Hub repository, keeping the newest N.

Replaces lostlink/docker-cleanup@v1.0.1, which deleted nothing: its action.yml never passed the
`custom-patterns` input to its script, and the script only recognised `master-<sha>` tags, so the
`sha-<short sha>` tags that docker/metadata-action publishes were never candidates.

Only tags matching ^sha- are ever considered. Release tags (1, 1.12, 1.12.1), latest, master,
main and dev are never touched. Deleting a tag on Docker Hub removes the tag, not an image that
another tag still points to, so a sha tag that shares a digest with a release is safe to drop.

Stdlib only, so the workflow needs no pip install.

Environment:
  DOCKERHUB_NAMESPACE   e.g. purevert
  DOCKERHUB_REPOSITORY  e.g. yt-diff
  DOCKERHUB_USERNAME    login (needed only when deleting)
  DOCKERHUB_TOKEN       personal access token with Delete scope (needed only when deleting)
  KEEP_SHA              how many of the newest sha-* tags to keep (default 7)
  DRY_RUN               "true" to only print the plan (default true)
"""

import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

HUB = "https://hub.docker.com/v2"
PRUNE_RE = re.compile(r"^sha-[0-9a-f]+$")


def request(method, url, token=None, body=None, attempts=4):
    headers = {"Accept": "application/json"}
    data = None
    if body is not None:
        data = json.dumps(body).encode()
        headers["Content-Type"] = "application/json"
    if token:
        headers["Authorization"] = f"Bearer {token}"
    for attempt in range(attempts):
        req = urllib.request.Request(url, data=data, headers=headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                raw = resp.read()
                return resp.status, (json.loads(raw) if raw else None)
        except urllib.error.HTTPError as err:
            # Retry rate limits and server errors; anything else is final.
            if err.code == 429 or err.code >= 500:
                if attempt < attempts - 1:
                    time.sleep(2 ** (attempt + 1))
                    continue
            raw = err.read().decode(errors="replace")
            return err.code, raw
        except urllib.error.URLError:
            if attempt < attempts - 1:
                time.sleep(2 ** (attempt + 1))
                continue
            raise
    raise RuntimeError("unreachable")


def login(username, token):
    status, body = request("POST", f"{HUB}/auth/token", body={"identifier": username, "secret": token})
    if status == 200 and isinstance(body, dict) and body.get("access_token"):
        return body["access_token"]
    # Older endpoint, still accepted for personal access tokens.
    status, body = request("POST", f"{HUB}/users/login", body={"username": username, "password": token})
    if status == 200 and isinstance(body, dict) and body.get("token"):
        return body["token"]
    sys.exit(f"Docker Hub login failed for {username}: HTTP {status}")


def list_tags(namespace, repository, token=None):
    url = f"{HUB}/namespaces/{namespace}/repositories/{repository}/tags?page_size=100"
    tags = []
    while url:
        status, body = request("GET", url, token=token)
        if status != 200:
            sys.exit(f"Listing tags failed: HTTP {status}: {body}")
        tags.extend(body.get("results", []))
        url = body.get("next")
    return tags


def pushed_at(tag):
    # ISO-8601 UTC strings sort chronologically as text.
    return tag.get("tag_last_pushed") or tag.get("last_updated") or ""


def main():
    namespace = os.environ.get("DOCKERHUB_NAMESPACE", "purevert")
    repository = os.environ.get("DOCKERHUB_REPOSITORY", "yt-diff")
    keep = int(os.environ.get("KEEP_SHA", "7"))
    dry_run = os.environ.get("DRY_RUN", "true").strip().lower() != "false"
    username = os.environ.get("DOCKERHUB_USERNAME", "")
    secret = os.environ.get("DOCKERHUB_TOKEN", "")

    token = None
    if secret and username:
        token = login(username, secret)
    elif not dry_run:
        sys.exit("DOCKERHUB_USERNAME and DOCKERHUB_TOKEN are required when DRY_RUN is false")

    tags = list_tags(namespace, repository, token)
    candidates = sorted((t for t in tags if PRUNE_RE.match(t["name"])), key=pushed_at, reverse=True)
    kept, doomed = candidates[:keep], candidates[keep:]
    others = sorted(t["name"] for t in tags if not PRUNE_RE.match(t["name"]))

    mode = "DRY RUN" if dry_run else "DELETING"
    print(f"{namespace}/{repository}: {len(tags)} tags. {mode}.")
    print(f"Untouched (not sha-*): {len(others)}: {', '.join(others)}")
    print(f"Keeping newest {len(kept)} sha-* tags:")
    for t in kept:
        print(f"  keep   {t['name']}  {pushed_at(t)}")
    print(f"{'Would delete' if dry_run else 'Deleting'} {len(doomed)} sha-* tags:")

    failures = 0
    for t in doomed:
        name = t["name"]
        if dry_run:
            print(f"  delete {name}  {pushed_at(t)}")
            continue
        quoted = urllib.parse.quote(name, safe="")
        status, body = request("DELETE", f"{HUB}/repositories/{namespace}/{repository}/tags/{quoted}/", token=token)
        if status in (200, 202, 204, 404):
            print(f"  deleted {name}  {pushed_at(t)}" + ("  (already gone)" if status == 404 else ""))
        else:
            failures += 1
            print(f"  FAILED {name}: HTTP {status}: {body}", file=sys.stderr)

    summary = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary:
        with open(summary, "a") as fh:
            verb = "Would delete" if dry_run else "Deleted"
            fh.write(f"### Docker Hub `{namespace}/{repository}`\n\n")
            fh.write(f"{verb} {len(doomed) - failures} of {len(tags)} tags; kept the newest {len(kept)} sha-* tags.\n\n")
            for t in doomed:
                fh.write(f"- `{t['name']}` ({pushed_at(t)[:10]})\n")

    if failures:
        sys.exit(f"{failures} tag deletions failed")


if __name__ == "__main__":
    main()
