#!/usr/bin/env bash
# Optional Ubuntu x64 validation. Keeps model and runtime outside the repository.
set -euo pipefail
umask 077
work="${CREWBOT_LLM_CACHE:-${XDG_CACHE_HOME:-$HOME/.cache}/crewbot/local-llm}"
mkdir -p "$work"
cd "$work"
runtime=llama-b13801-bin-ubuntu-x64.tar.gz
model=Qwen3-0.6B-Q4_K_M.gguf
if [[ ! -f "$runtime" ]]; then
  curl -fsSL --proto '=https' --proto-redir '=https' -o "$runtime.part" "https://github.com/ggml-org/llama.cpp/releases/download/b13801/$runtime"
  mv "$runtime.part" "$runtime"
fi
echo "55a4deab44cd11f9543c1f081e48155137dcc11d4a887116a86aa85b0e85b48f  $runtime" | sha256sum -c -
tar -xzf "$runtime"
if [[ ! -f "$model" ]]; then
  npm pack --silent --ignore-scripts tripilot-model-qwen@0.1.0-alpha.1 tripilot-model-qwen-part-{1..5}@0.1.0-alpha.1
  for name in LICENSE NOTICE provenance.json; do
    tar -xzOf tripilot-model-qwen-0.1.0-alpha.1.tgz "package/$name" > "Qwen3-$name"
  done
  for file in tripilot-model-qwen-part-{1..5}-0.1.0-alpha.1.tgz; do
    tar -xzOf "$file" package/artifacts/weights.part
  done > "$model.part"
  mv "$model.part" "$model"
fi
echo "ac2d97712095a558e31573f62f466a3f9d93990898b0ec79d7c974c1780d524a  $model" | sha256sum -c -
port=19891
context=4096
if [[ ${1:-} == --dsh ]]; then
  port=19892
  context=16384
fi
exec ./llama-b13801/llama-server -m "$model" -a Qwen3-0.6B --host 127.0.0.1 --port "$port" --no-webui -c "$context" -t 3 -np 1 --temp 0 --seed 42 --reasoning off --metrics --jinja
