#!/usr/bin/env bash
# Says in ONE FIXED SENTENCE at which stage `flyctl deploy` broke.
#
# Usage: deploy-failure-stage.sh [--word] <file with the output of flyctl deploy>
#
# --word is for the workflow, not for people. It prints "image" when flyctl ended
# with its own error about the image and no sign of a release came before or after
# it: then nothing was released, no database change ran, and the image may be built
# once more. In every other case, a file that was cut off included, it prints "other".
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

word=""
if [ "${1:-}" = "--word" ]; then
  word=1
  shift
fi
log="${1:-}"
found=""
if [ -f "$log" ] && [ -r "$log" ]; then
  # Prints the word for the workflow, then on a line of its own the stage: build,
  # push, release, machines or a step number. Nothing else.
  found=$(awk '
    { gsub(/\033\[[0-9;]*[A-Za-z]/, ""); sub(/\r$/, "") }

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

    END {
      print ((ended == "image" && !deploying) ? "image" : "other")
      print stage
    }
  ' "$log" 2>/dev/null) || found=""
fi

if [ -n "$word" ]; then
  [ "${found%%$'\n'*}" = "image" ] && echo "image" || echo "other"
  exit 0
fi
found="${found#*$'\n'}"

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
