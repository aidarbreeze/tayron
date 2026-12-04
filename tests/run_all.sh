#!/bin/sh
# всё сразу: 20 сквозных тестов приложения, 13 проверок куба-рамки,
# 16 проверок удобства, 17 проверок полуканата, 18 проверок правки каната,
# 23 проверки встраивания каната
# («прожечь») и студия (8 + 30 + 19 проверок файлового инструмента).
# Обход кузова по 7 следам — отдельно: sh tests/run_walk.sh (~100 с)
set -e
cd "$(dirname "$0")/.."
sh tests/mkharness.sh
node tests/app20.mjs
node tests/frame_box.mjs
node tests/ux_tools.mjs
node tests/rope_half.mjs
node tests/rope_edit.mjs
node tests/burn_cut.mjs
sh tests/run_studio.sh
