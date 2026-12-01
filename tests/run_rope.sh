#!/bin/sh
# стенды каната: «полуканат» (17 проверок) и правка каната (18 проверок)
set -e
cd "$(dirname "$0")/.."
sh tests/mkharness.sh
node tests/rope_half.mjs
node tests/rope_edit.mjs
