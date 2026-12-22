#!/bin/bash
set -euo pipefail
mkdir -p /logs/verifier
node /tests/score.ts /answer/answer.json /tests/gold.json /logs/verifier/reward.json
