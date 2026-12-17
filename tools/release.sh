#!/usr/bin/env bash
# Cut a release: bump the package version, commit it as "Release <version>" and tag it v<version>.
# Pushing the tag deploys it, so the push is opt-in.
#
#   tools/release.sh <patch|minor|major|x.y.z> [--push]
set -euo pipefail

usage() {
    echo "usage: tools/release.sh <patch|minor|major|x.y.z> [--push]" >&2
    exit 2
}

bump=''
push=false
for arg in "$@"; do
    case "$arg" in
        --push) push=true ;;
        patch | minor | major) bump=$arg ;;
        [0-9]*.[0-9]*.[0-9]*) bump=$arg ;;
        *) usage ;;
    esac
done
[ -n "$bump" ] || usage

cd "$(git rev-parse --show-toplevel)"

branch=$(git symbolic-ref --short HEAD 2>/dev/null || true)
[ "$branch" = master ] || { echo "release from master, not ${branch:-a detached HEAD}" >&2; exit 1; }
[ -z "$(git status --porcelain)" ] || { echo "the working tree has changes; commit or stash them first" >&2; exit 1; }

git fetch --quiet --tags origin master
if ! git merge-base --is-ancestor origin/master HEAD; then
    echo "master is behind origin/master; pull first" >&2
    exit 1
fi

# Put the version files back if anything fails before the commit.
committed=false
restore() { $committed || git checkout --quiet -- package.json package-lock.json; }
trap restore EXIT

npm version "$bump" --no-git-tag-version >/dev/null
version=$(node -p "require('./package.json').version")
tag="v$version"

if git rev-parse --quiet --verify "refs/tags/$tag" >/dev/null || git ls-remote --exit-code --tags origin "$tag" >/dev/null; then
    echo "tag $tag already exists" >&2
    exit 1
fi

git add package.json package-lock.json
git commit --quiet -m "Release $version"
committed=true
git tag -a "$tag" -m "Release $version"
echo "committed and tagged $tag"

if $push; then
    # Branch and tag together: the deploy only takes commits that are on origin/master.
    git push --atomic origin master "$tag"
else
    echo "to deploy it: git push --atomic origin master $tag"
fi
