#!/bin/sh
# Writes the settings that keep a throwaway Dive off this machine's real model
# servers: every backend address is set to BACKEND, which is the recorder's
# stand-in or a port nothing listens on. The defaults would otherwise reach
# whatever Ollama, LM Studio or llama.cpp server happens to be running here.
# The cloud key is the placeholder the repository's own tests use.
#
#   seed-data.sh <data folder> [backend address]
set -eu
DATA=$1
BACKEND=${2:-http://127.0.0.1:9}
BACKEND=${BACKEND%/}
mkdir -p "$DATA"

cat > "$DATA/ollama-settings.json" <<JSON
{
  "baseUrl": "$BACKEND"
}
JSON

local_mode() {
  cat <<JSON
  "$1": {
    "baseUrl": "$BACKEND/v1",
    "model": "fake-model",
    "params": {
      "temperature": $2,
      "top_p": $3,
      "top_k": $4,
      "min_p": 0.05,
      "repeat_penalty": 1.1,
      "presence_penalty": 0,
      "frequency_penalty": 0,
      "max_tokens": -1,
      "seed": -1
    },
    "nativeTools": true,
    "agentMode": false,
    "agentMaxRounds": 25,
    "singleSystemMessage": {}
  }
JSON
}
{
  echo "{"
  local_mode lmstudio 0.3 0.95 40
  echo ","
  local_mode llamacpp 0.2 0.5 30
  echo "}"
} > "$DATA/local-model-settings.json"

cat > "$DATA/cloud-settings.json" <<JSON
{
  "provider": "openai",
  "models": {
    "openai": "fake-model",
    "anthropic": "claude-opus-4-8",
    "mistral": "mistral-large-latest",
    "google": "gemini-2.5-pro"
  },
  "baseUrls": {
    "openai": "$BACKEND",
    "anthropic": "$BACKEND",
    "mistral": "$BACKEND",
    "google": "$BACKEND"
  },
  "apiKeys": {
    "openai": "test-key-not-a-real-secret"
  },
  "maxTokens": 2048,
  "agentMode": false,
  "agentMaxRounds": 25
}
JSON
