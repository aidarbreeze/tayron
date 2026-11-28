#!/bin/sh
# обход кузова по 7 следам (~100 с): каждый прожиг — на чистом кузове
set -e
cd "$(dirname "$0")/.."
sh tests/mkharness.sh
node tests/burn_walk.mjs
