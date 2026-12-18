#!/usr/bin/env bash
# 生成一个“部署检查分享”（0.01 秒静音 + 一行歌词），把分享 ID 打印到标准输出。
# 用法：deploy/create-test-share.sh <服务地址> [标记]
# 部署流水线用它证明：旧版本写下的分享，在重新部署、停机唤醒之后仍能打开（Volume 数据没丢）。
set -euo pipefail

BASE_URL="${1:?用法: create-test-share.sh <url> [label]}"
BASE_URL="${BASE_URL%/}"
LABEL="${2:-check}"
WAV_B64='UklGRsQAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YaAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'

body=$(jq -nc --arg audio "$WAV_B64" --arg label "$LABEL" '{
  title: "部署检查（自动生成，可忽略）",
  artist: ("deploy " + $label[0:12]),
  rawLyrics: "deploy check",
  lyricsSource: "user",
  duration: 1,
  lines: [{
    lineIndex: 0, rawText: "deploy check", originalText: "deploy check", lineBreak: "\n",
    isBlank: false, isDirective: false, start: 0, end: 1, energyLevel: 0.5,
    tokens: [
      {tokenIndex: 0, raw: "deploy ", leadingText: "", sungText: "deploy", trailingText: " ", isSpeakable: true, start: 0, end: 0.5},
      {tokenIndex: 1, raw: "check", leadingText: "", sungText: "check", trailingText: "", isSpeakable: true, start: 0.5, end: 1}
    ]
  }],
  analysis: {directionId: "nocturne_editorial", moodLabelZh: "部署检查", visualRationaleZh: "自动生成", bpmEstimate: 90, genreFeelZh: "检查", songTitleGuess: "deploy check"},
  audioBase64: $audio,
  mimeType: "audio/wav"
}')
out=$(curl -fsS --max-time 30 -X POST -H 'Content-Type: application/json' --data "$body" "$BASE_URL/api/shares")
id=$(jq -r '.id // empty' <<< "$out")
[ -n "$id" ] || { echo "生成分享失败：$out" >&2; exit 1; }
echo "$id"
