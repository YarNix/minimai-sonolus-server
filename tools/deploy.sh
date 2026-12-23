#!/usr/bin/env bash
# Deploys a commit of master to this checkout and restarts the server, or only restarts it. Run by the deploy key's
# forced command (the words in $SSH_ORIGINAL_COMMAND), or by hand as the server's user with the same words:
#
#   deploy <tag, sha or master> [--force] [--by <name>]
#   restart [--force] [--by <name>]
#
# The server drains first: it starts no new job, and the deploy waits for the one running (DEPLOY_WAIT seconds,
# default 1800), or stops. --force goes on without a drain or past the wait. A new version that doesn't answer
# /healthz with its commit within DEPLOY_HEALTH_WAIT seconds (default 90) is rolled back. Once it's up, the web UI is
# rebuilt if its source changed (build_web). DEPLOY_TRY_ROLLBACK=1
# fails the new version's health check at once, to try the rollback by hand.
#
# The checkout and `npm ci` happen while the old server still answers requests (a drain stops jobs, not requests). That
# is safe while every module a request needs is loaded at startup: a lazy import() on a request path could load a file
# of the new version, or fail, in that window. A drain drops jobs waiting in the queue, and undrain doesn't queue them
# again: maintenance catches up through its missed-run check, cleanup at its next schedule. A rollback runs the old code
# on the schema the new version migrated, which is why migrations are additive only.
#
# A deploy runs the target commit's deploy.sh: when it differs from this one, this one hands over to it (as
# data/deploy.next.sh) before doing anything, with the same words, so every deploy.sh must keep taking them.
#
# Everything is in main(), read whole before it runs: a checkout may replace this file while it runs. A dropped SSH
# connection doesn't stop it (hangups and broken pipes are ignored); every line also goes to data/deploy.log.
set -euo pipefail

main() {
    local dir=${DEPLOY_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}
    local self
    self=$(realpath "${BASH_SOURCE[0]}")
    local wait=${DEPLOY_WAIT:-1800} poll=${DEPLOY_POLL:-30} health_wait=${DEPLOY_HEALTH_WAIT:-90}
    cd "$dir"
    trap '' HUP PIPE

    local -a words
    if [[ -n ${SSH_ORIGINAL_COMMAND+set} ]]; then read -r -a words <<<"$SSH_ORIGINAL_COMMAND"; else words=("$@"); fi
    local action=${words[0]:-} ref='' force=0 by=''
    local -i i=1
    case $action in
        deploy)
            ref=${words[1]:-}
            [[ $ref =~ ^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$ ]] || die "deploy needs a tag, a commit or master"
            i=2
            ;;
        restart) ;;
        *) die "usage: deploy <tag, sha or master> [--force] [--by <name>] | restart [--force] [--by <name>]" ;;
    esac
    while ((i < ${#words[@]})); do
        case ${words[i]} in
            --force) force=1 ;;
            --by)
                by=${words[i + 1]:-}
                [[ $by =~ ^[A-Za-z0-9_.-]{1,39}$ ]] || die "--by needs a name"
                i+=1
                ;;
            *) die "unknown option: ${words[i]}" ;;
        esac
        i+=1
    done

    mkdir -p data
    LOG=$dir/data/deploy.log
    say "${words[*]}"
    # A hand-over keeps the lock: fd 9 stays open across exec.
    if [[ -z ${DEPLOY_REEXEC:-} || ! -e /proc/self/fd/9 ]]; then
        exec 9>data/deploy.lock
        flock -n 9 || die "another deploy is running"
    fi

    # The server's own settings (CONFIG, as the server reads it), and its address: loopback unless it listens on one
    # address only.
    local config=${CONFIG:-config.json} port host token
    port=$(jq -r '.port // 3000' "$config")
    host=$(jq -r '.host // ""' "$config")
    token=$(jq -r '.admin.token // ""' "$config")
    case $host in "" | 0.0.0.0 | :: | localhost) host=127.0.0.1 ;; *:*) host="[$host]" ;; esac
    BASE="http://$host:$port"
    TOKEN=$token

    local previous sha
    previous=$(git rev-parse HEAD)
    if [[ $action == deploy ]]; then
        [[ -z $(git status --porcelain --untracked-files=no) ]] || die "the checkout has local changes"
        if [[ -n ${DEPLOY_REEXEC:-} ]]; then
            # Handed over: the commit the deploy before resolved, so a branch that moved since isn't resolved again.
            [[ $DEPLOY_REEXEC =~ ^[0-9a-f]{40}$ ]] || die "DEPLOY_REEXEC isn't a commit"
            sha=$DEPLOY_REEXEC
        else
            say "fetching"
            git fetch --quiet --tags --force origin
            sha=$(resolve "$ref") || die "no such tag, commit or branch: $ref"
        fi
        git merge-base --is-ancestor "$sha" origin/master || die "$ref is not on master"
        git cat-file -e "$sha:tools/deploy.sh" 2>/dev/null || die "$ref has no tools/deploy.sh: the deploy after it couldn't run"
        # Hand over to the target's deploy.sh when it differs, before the drain: nothing has changed yet, so a broken one
        # stops here with the old version still running.
        if [[ -z ${DEPLOY_REEXEC:-} ]] && ! git show "$sha:tools/deploy.sh" | cmp -s - "$self"; then
            git show "$sha:tools/deploy.sh" >data/deploy.next.sh || die "couldn't write ${sha:0:7}'s deploy.sh"
            say "running ${sha:0:7}'s deploy.sh"
            DEPLOY_REEXEC=$sha DEPLOY_DIR=$dir exec bash data/deploy.next.sh "${words[@]}"
        fi
    else
        sha=$previous
    fi

    # Drain: no new job, and wait for the one running.
    local drained=0 started=$SECONDS running
    if [[ -z $TOKEN ]]; then
        ((force)) || die "$config has no admin.token, so the server can't drain (--force goes on without)"
        say "no admin.token: not draining (--force)"
    elif ! running=$(api POST /admin/drain | jq -er '.running // ""'); then
        ((force)) || die "the server didn't drain (--force goes on without)"
        say "the server didn't drain: going on (--force)"
    else
        drained=1
        trap 'undrain' EXIT
        while [[ -n $running ]]; do
            if ((SECONDS - started >= wait)); then
                ((force)) || die "$running still running after ${wait}s"
                say "$running still running after ${wait}s: going on (--force), it is cut off"
                break
            fi
            say "waiting for $running"
            sleep "$poll"
            local next
            if next=$(api GET /admin/status | jq -er '.jobs.running // ""'); then running=$next; fi
        done
    fi
    local drain_s=$((SECONDS - started))

    if [[ $action == deploy ]]; then
        if ! switch_to "$previous" "$sha"; then
            switch_to "$sha" "$previous" || say "going back to ${previous:0:7} failed too: check the checkout"
            die "the checkout or install of ${sha:0:7} failed; still running ${previous:0:7}"
        fi
        record "$sha" "$ref" "$previous" "$by" ''
    fi
    say "restarting"
    started=$SECONDS
    sudo -n systemctl restart minimai.service
    trap - EXIT

    if [[ ${DEPLOY_TRY_ROLLBACK:-} != 1 ]] && healthy "$sha" "$health_wait"; then
        say "done: ${previous:0:7} -> ${sha:0:7}, drained in ${drain_s}s, healthy in $((SECONDS - started))s"
        if [[ $action == deploy ]]; then build_web; fi
        return 0
    fi
    say "the server didn't answer /healthz with ${sha:0:7} within ${health_wait}s"
    if [[ $action == deploy && $sha != "$previous" ]]; then
        say "rolling back to ${previous:0:7}"
        switch_to "$sha" "$previous"
        record "$previous" "$previous" "$sha" "$by" "$sha"
        started=$SECONDS
        sudo -n systemctl restart minimai.service
        if healthy "$previous" 90; then
            say "rolled back to ${previous:0:7}, healthy in $((SECONDS - started))s"
        else
            say "the rollback didn't come up either: see journalctl -u minimai"
        fi
    fi
    return 1
}

LOG=/dev/null
# Lines to the caller while it listens (a write to a dropped connection fails quietly) and to the log.
say() {
    printf '%s deploy: %s\n' "$(date -u +%H:%M:%S)" "$*" 2>/dev/null || true
    printf '%s deploy: %s\n' "$(date -u +%FT%TZ)" "$*" >>"$LOG" 2>/dev/null || true
}
die() {
    say "$*" >&2
    exit 1
}

# The token goes to curl on its standard input (a header file, curl 7.55+), not as an argument other users could read
# in `ps`. No call here sends a body.
api() { printf 'authorization: Bearer %s\n' "$TOKEN" | curl -fsS --max-time 10 -H @- -X "$1" "$BASE$2"; }
undrain() { api POST /admin/undrain >/dev/null && say "undrained" || say "undrain failed: restart the server to clear it"; }

# A tag, master, or a commit (any form git takes), as a commit.
resolve() {
    git rev-parse --verify --quiet "refs/tags/$1^{commit}" ||
        git rev-parse --verify --quiet "refs/remotes/origin/$1^{commit}" ||
        git rev-parse --verify --quiet "$1^{commit}"
}

# Checks out `to`; installs only when the dependencies changed. Returns non-zero on a failure (it runs inside `if`,
# where set -e doesn't stop it).
switch_to() {
    local from=$1 to=$2
    say "checking out ${to:0:7}"
    git checkout --quiet --detach "$to" || return 1
    # The web UI's source (vendor/sonolus-server-web): only the web UI needs it, so a failure doesn't stop the deploy.
    # An existing clone keeps the submodule's old URL in .git/config; sync copies the one in .gitmodules.
    git submodule sync --quiet >>"$LOG" 2>&1 || say "the web UI's submodule URL didn't sync"
    git submodule update --init --quiet >>"$LOG" 2>&1 || say "the web UI's submodule didn't update: its build waits"
    if ! git diff --quiet "$from" "$to" -- package.json package-lock.json; then
        say "installing"
        npm ci --omit=dev --no-audit --no-fund --loglevel=error >>"$LOG" 2>&1 || return 1
    fi
}

# Rebuilds the web UI (npm run web:build) when what it's built from changed since the last build: the submodule, the
# build tools, the dependencies (the engine's thumbnail among them). data/web-build holds what the last one was built
# from. Run after the new version is up, while it serves the old web UI; a failed build keeps that one.
build_web() {
    local source marker=data/web-build
    if ! source=$(git rev-parse HEAD:vendor/sonolus-server-web HEAD:tools/build-web.ts HEAD:package-lock.json 2>/dev/null | tr '\n' ' '); then
        say "this commit has no web UI submodule: not building the web UI"
        return 0
    fi
    if [[ -f $marker && $(<"$marker") == "$source" ]]; then return 0; fi
    if [[ ! -f vendor/sonolus-server-web/package.json ]]; then
        say "the web UI's submodule isn't checked out: not building the web UI"
        return 0
    fi
    say "building the web UI"
    local started=$SECONDS
    if npm run -s web:build >>"$LOG" 2>&1; then
        printf '%s' "$source" >"$marker"
        say "web UI built in $((SECONDS - started))s"
    else
        say "the web UI build failed (data/deploy.log): keeping the one built before"
    fi
}

# data/deploy.json: what runs, from which ref, what ran before, who deployed it, and when.
record() {
    jq -n --arg commit "$1" --arg ref "$2" --arg previous "$3" --arg by "$4" --arg rolledBackFrom "$5" \
        --arg at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
        '{commit: $commit, ref: $ref, previous: $previous, by: $by, at: $at} + (if $rolledBackFrom == "" then {} else {rolledBackFrom: $rolledBackFrom} end)' \
        >data/deploy.json
}

healthy() {
    local want=$1 deadline=$((SECONDS + $2)) body
    while ((SECONDS < deadline)); do
        if body=$(curl -fsS --max-time 5 "$BASE/healthz" 2>/dev/null) && [[ $(jq -r '.commit // ""' <<<"$body") == "$want" ]]; then
            return 0
        fi
        sleep 2
    done
    return 1
}

main "$@"; exit $?
