# 回执丢失的局部更新

在 review-17 上给 verify 的 regression 后加解释。新版本要重新取证，锁定 verify 时仅提建议，证据不足时保留原文。接受后 regression、标题和人工批注仍在原位。

```json
{
  "format": "dlmap-change",
  "version": 1,
  "mapId": "compact-archive",
  "baseVersion": "review-17",
  "groups": [
    {
      "id": "explain-retry",
      "reason": "补充回执和回读同时失败时的行为，保留现有步骤。",
      "evidence": ["disk", "test"],
      "ops": [
        {
          "op": "addBlock",
          "owner": "verify",
          "after": "regression",
          "block": {
            "id": "retry-detail",
            "type": "markdown",
            "text": "回读仍失败时先不发布裁剪。下一次保存先对账。测试恢复读回后，只发布了一次，日志里也只有一个归档事件。"
          }
        }
      ]
    }
  ]
}
```
