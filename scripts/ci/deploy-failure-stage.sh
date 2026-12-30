#!/usr/bin/env bash
# Says in ONE FIXED SENTENCE at which stage `flyctl deploy` broke.
#
# Usage: deploy-failure-stage.sh [--word|--why] <file with the output of flyctl deploy>
#
# --word is for the workflow, not for people. It prints "image" when flyctl ended
# with its own error about the image and no sign of a release came before or after
# it: then nothing was released, no database change ran, and the image may be built
# once more. In every other case, a file that was cut off included, it prints "other".
#
# --why prints a fixed sentence on the KIND of reason, taken from the last "Error:"
# line of flyctl itself. The line is only compared with known words, never printed.
#
# This repository is public, so its run logs are public, and flyctl's output can
# hold production logs. The file therefore stays on the runner. This script reads
# it and prints one of the sentences at the end, never a piece of the file. The
# one exception is the number of the image step, `[build 12/16]` or
# `[runtime  8/10]`, and only when it has exactly that shape.
#
# It always exits 0: a file that is missing, empty or not understood is "not
# known". The caller keeps flyctl's own exit code.
#
# What it looks for is the public wording of BuildKit's plain progress
# (`#23 [build 12/16] RUN ...`, `#23 ERROR: ...`) and of flyctl (`Running <app>
# release_command: ...`, `Updating existing machines in ...`, `Error: ...`).
# flyctl is not pinned, so a change of its words can turn an answer into "not
# known"; docs/deploy-runbook.md 11.3 says where to read on.

set -u
export LC_ALL=C

mode="stage"
case "${1:-}" in
  --word | --why)
    mode="${1#--}"
    shift
    ;;
esac
log="${1:-}"
found=""
if [ -f "$log" ] && [ -r "$log" ]; then
  # Prints the word for the workflow, then on a line of its own the stage: build,
  # push, release, machines or a step number, then on a third line the kind of
  # reason. Nothing else.
  found=$(awk '
    { gsub(/\033\[[0-9;]*[A-Za-z]/, ""); sub(/\r$/, "") }

    /^Error: / { last = tolower($0) }

    # Once the image is in the store, nothing that looks like a build line counts
    # any more, and neither does a build that failed at its first try.
    /^Watch your deployment at / { deploying = 1; stage = ""; next }
    /^Running [^ ]+ release_command: / { deploying = 1; stage = "release"; next }
    deploying && /(^| )release_command [^ ]+ completed successfully$/ { stage = "machines"; next }
    deploying && /^Updating existing machines in / { stage = "machines"; next }
    deploying { next }

    # Image build. "#23 [build 12/16]" names the step, "#23 ERROR:" says that it failed.
    /^#[0-9]+ (exporting|pushing) / { step[$1] = "push"; sending = 1; next }
    /^#[0-9]+ \[/ {
      step[$1] = "build"
      if (match($0, /\[(build|runtime) +[0-9][0-9]?[0-9]?\/[0-9][0-9]?[0-9]?\] /) == length($1) + 2)
        step[$1] = substr($0, RSTART, RLENGTH - 1)
      next
    }
    /^#[0-9]+ ERROR: / { stage = ($1 in step) ? step[$1] : "build"; next }
    /^==> Pushing image to fly/ { stage = "push"; next }
    /^Error: / { ended = "" }
    /^Error: failed to fetch an image or build from source: / {
      ended = "image"
      if (stage == "") stage = sending ? "push" : "build"
    }

    # The first kind that fits. The text of a build step can hold any word, so an
    # error that quotes one is no reason.
    function kind(e, image) {
      image = (e ~ /^error: failed to fetch an image or build from source: /)
      if (e == "" || e ~ /did not complete successfully: exit code/) return "none"
      if (e ~ /^error: unknown (shorthand )?flag/) return "argument"
      if (e ~ /^error: release command failed.*exited with non-zero status/) return "ended"
      if (e ~ /billing|overdue|past due|unpaid|payment|suspended|trial (has )?ended|reached (its|your|the) .*limit|higher limit/) return "blocked"
      if (e ~ /unauthori[sz]ed|unauthenticated|not authorized|forbidden|access (is )?denied|authentication required|session has expired|token (is |has )?(invalid|expired)|invalid token/) return "login"
      if (image && e ~ /docker is unavailable|no docker daemon|error connecting to docker|could not find app|builder app unavailable|(provisioning|launching|waiting for|restart) .*builder/) return "builder"
      if (e ~ /timeout|timed out|deadline exceeded/) return "time"
      if (image && e !~ /push|registry/ && e ~ /eof$|eof[^a-z]|connection (reset|closed|refused|lost)|broken pipe|unavailable: |failed to list workers|transport is closing/) return "lost"
      if (e ~ /error creating a .*machine|failed to (update|launch|start|create) .*machine|failed to launch vm|appears to be crashing/) return "machine"
      return "none"
    }

    END {
      print ((ended == "image" && !deploying) ? "image" : "other")
      print stage
      print kind(last)
    }
  ' "$log" 2>/dev/null) || found=""
fi

word="${found%%$'\n'*}"
found="${found#*$'\n'}"
why="${found#*$'\n'}"
found="${found%%$'\n'*}"

if [ "$mode" = "word" ]; then
  [ "$word" = "image" ] && echo "image" || echo "other"
  exit 0
fi
if [ "$mode" = "why" ]; then
  case "$why" in
    argument) echo "What flyctl said: it does not know one of its arguments." ;;
    ended) echo "What flyctl said: the release command ended with an error." ;;
    blocked) echo "What flyctl said: Fly has blocked the app or the organization (billing or a limit)." ;;
    login) echo "What flyctl said: the login or the token was refused." ;;
    builder) echo "What flyctl said: no build machine was to be had." ;;
    time) echo "What flyctl said: time ran out." ;;
    lost) echo "What flyctl said: the connection to the build machine was lost." ;;
    machine) echo "What flyctl said: a machine could not be made or started." ;;
    *) echo "What flyctl said: none of the known reasons." ;;
  esac
  exit 0
fi

step='^\[(build|runtime) +[0-9]+/[0-9]+\]$'
if [[ "$found" =~ $step ]]; then
  echo "Where it broke: while building the image, in step ${found}."
  exit 0
fi
case "$found" in
  build) echo "Where it broke: while building the image, step not known." ;;
  push) echo "Where it broke: after the build steps, while sending the image to Fly's store." ;;
  release) echo "Where it broke: in the release command (database changes)." ;;
  machines) echo "Where it broke: while starting the machines or in the health check." ;;
  *) echo "Where it broke: not known." ;;
esac
exit 0
