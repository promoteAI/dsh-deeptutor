{
  "ok": true,
  "date": "2026-12-03",
  "generatedAt": "2026-12-03T11:01:28.654Z",
  "note": "今日计划按掌握度升序排列（最弱优先），覆盖 2 个有错题记录的主题。",
  "steps": [
    {
      "step": "teach",
      "topic": "傅里叶变换",
      "priority": "medium",
      "reason": "掌握度 40/100，1 道错题 (acc-q3)；讲解引用来自 signal-kb（关键词命中（signal-kb 得分 1，含 1 篇文档标题命中））",
      "detail": "先讲解「傅里叶变换」，引用 signal-kb/傅里叶变换.md",
      "basis": {
        "mastery": 40,
        "wrongCount": 1,
        "dueCount": 0,
        "wrongItemIds": [
          "acc-q3"
        ],
        "sources": [
          {
            "kb": "signal-kb",
            "file": "傅里叶变换.md",
            "score": 2.712431,
            "snippet": "傅里叶变换把信号在时域与频域之间转换，周期信号可分解为正弦分量。"
          }
        ],
        "kb": "signal-kb",
        "routedBy": "keyword"
      }
    },
    {
      "step": "teach",
      "topic": "勾股定理",
      "priority": "medium",
      "reason": "掌握度 48/100，1 道错题 (acc-q2)，1 道今日到期；讲解引用来自 math-kb（关键词命中（math-kb 得分 1，含 1 篇文档标题命中））",
      "detail": "先讲解「勾股定理」，引用 math-kb/勾股定理.md",
      "basis": {
        "mastery": 48,
        "wrongCount": 1,
        "dueCount": 1,
        "wrongItemIds": [
          "acc-q2"
        ],
        "sources": [
          {
            "kb": "math-kb",
            "file": "勾股定理.md",
            "score": 2.383651,
            "snippet": "勾股定理：直角三角形两直角边 a、b 与斜边 c 满足 a^2+b^2=c^2。常用勾股数 3-4-5、5-12-13。"
          }
        ],
        "kb": "math-kb",
        "routedBy": "keyword"
      }
    },
    {
      "step": "quiz",
      "topic": "傅里叶变换",
      "priority": "medium",
      "reason": "围绕「傅里叶变换」出题：掌握度 40/100，1 道历史错题 (acc-q3)",
      "detail": "针对「傅里叶变换」出一组新题（出题仍由模型按 deeptutor-quiz 围栏生成）",
      "basis": {
        "mastery": 40,
        "wrongCount": 1,
        "dueCount": 0,
        "wrongItemIds": [
          "acc-q3"
        ]
      }
    },
    {
      "step": "quiz",
      "topic": "勾股定理",
      "priority": "medium",
      "reason": "围绕「勾股定理」出题：掌握度 48/100，1 道历史错题 (acc-q2)",
      "detail": "针对「勾股定理」出一组新题（出题仍由模型按 deeptutor-quiz 围栏生成）",
      "basis": {
        "mastery": 48,
        "wrongCount": 1,
        "dueCount": 1,
        "wrongItemIds": [
          "acc-q2"
        ]
      }
    },
    {
      "step": "review",
      "topic": "勾股定理",
      "priority": "high",
      "reason": "间隔复习到期：1 道题今日到期 (acc-q2)，答错重置 1 天间隔，答对进阶",
      "detail": "完成「勾股定理」的到期错题（可在错题本页面重做）",
      "basis": {
        "mastery": 48,
        "wrongCount": 1,
        "dueCount": 1,
        "wrongItemIds": [
          "acc-q2"
        ]
      }
    }
  ]
}