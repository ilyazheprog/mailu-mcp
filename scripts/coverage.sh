#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p coverage
npm run build
node --test --experimental-test-isolation=none --test-reporter=tap \
  --experimental-test-coverage --test-coverage-include='dist/src/*.js' \
  --test-coverage-lines=90 dist/test/*.test.js | tee coverage/node.tap
if grep -Eq '(^# skipped [1-9]|# SKIP)' coverage/node.tap; then exit 1; fi
export COVERAGE_FILE="$PWD/coverage/.coverage"
python3 -m coverage run --source=python -m unittest discover -s test -p '*_test.py'
python3 -m coverage report -m --precision=2 --fail-under=90 | tee coverage/python.txt
if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then
  {
    echo '### Coverage'
    echo '~~~'
    sed -n '/^# start of coverage report/,$p' coverage/node.tap | cut -c1-62
    cat coverage/python.txt
    echo '~~~'
  } >> "$GITHUB_STEP_SUMMARY"
fi
