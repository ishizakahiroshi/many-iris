#!/bin/sh
set -eu
umask 077
runner_dir="$(dirname "$0")"
state_dir="${IRIS_REVIEW_HOME:-$HOME/.local/state/iris-review}"
mkdir -p "$state_dir"
exec 9>"$state_dir/run.lock"
flock -n 9 || exit 0
if [ -f "$state_dir/settings" ]; then
    set -a
    . "$state_dir/settings"
    set +a
fi
python3 "$runner_dir/review.py" "$@" > "$state_dir/last-run.tmp" 2>&1 && result=0 || result=$?
mv "$state_dir/last-run.tmp" "$state_dir/last-run.log"
exit "$result"
