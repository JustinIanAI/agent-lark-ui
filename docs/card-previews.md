# agent_hitl_v1 Card 2.0 Previews

Generated from the shared renderer `src/hitl-card.mjs`. Live controls follow the three-tier adaptive layout: `horizontal` (`<= 2` short labels ≤ 20u) → `vertical` (`width: "fill"` rows for 3–4 options or 21–28u labels) → A1 `row_split` (left multiline markdown + right short button for any `description` or labels > 28u) → `select_static` (`> 4` options).
Every block below is the exact JSON object sent to `im.message.create` (`msg_type: "interactive"`).
All identifiers are synthetic examples (`req_example_*`, `oc_example_chat_001`, `om_example_msg_001`).

## 1. approval（默认双按钮 + 备注输入 + 折叠详情）

Rendered from `examples/approval-request.json` via `renderDecisionCard()`.

```json
{
  "schema": "2.0",
  "config": {
    "wide_screen_mode": true,
    "update_multi": true
  },
  "header": {
    "title": {
      "tag": "plain_text",
      "content": "[待决策 · assistant] 批准发布 v1.2.0"
    },
    "template": "orange"
  },
  "body": {
    "elements": [
      {
        "tag": "markdown",
        "content": "**Goal** `goal_example_release` · **Item #1** · 🔖 `req_example_approval_001`"
      },
      {
        "tag": "markdown",
        "content": "发布前检查已通过，等待你的批准。"
      },
      {
        "tag": "collapsible_panel",
        "element_id": "detail_panel",
        "expanded": false,
        "header": {
          "title": {
            "tag": "markdown",
            "content": "**查看完整方案 / Diff 详情**"
          },
          "vertical_align": "center",
          "icon": {
            "tag": "standard_icon",
            "token": "down-small-ccm_outlined",
            "size": "16px 16px"
          },
          "icon_position": "right",
          "icon_expanded_angle": -180
        },
        "border": {
          "color": "grey",
          "corner_radius": "5px"
        },
        "elements": [
          {
            "tag": "markdown",
            "content": "### 变更摘要\n\n- 新增决策卡片渲染器\n- 修复移动端按钮挤压\n\n### 测试\n\n- 242 tests passed"
          }
        ]
      },
      {
        "tag": "markdown",
        "content": "> 一键批准/拒绝；也可填写备注后点击按钮提交。"
      },
      {
        "tag": "form",
        "name": "approval_form",
        "elements": [
          {
            "tag": "input",
            "name": "remark",
            "placeholder": {
              "tag": "plain_text",
              "content": "可选：填写修改意见 / 备注"
            },
            "max_length": 500,
            "width": "fill"
          },
          {
            "tag": "column_set",
            "flex_mode": "flow",
            "horizontal_align": "left",
            "horizontal_spacing": "8px",
            "columns": [
              {
                "tag": "column",
                "width": "auto",
                "vertical_align": "center",
                "elements": [
                  {
                    "tag": "button",
                    "text": {
                      "tag": "plain_text",
                      "content": "✅ 批准"
                    },
                    "type": "primary",
                    "width": "default",
                    "value": {
                      "protocol": "agent_hitl_v1",
                      "request_id": "req_example_approval_001",
                      "choice_id": "approve",
                      "source_bot": "assistant",
                      "item_id": 1,
                      "goal_id": "goal_example_release"
                    },
                    "name": "choice_approve",
                    "form_action_type": "submit"
                  }
                ]
              },
              {
                "tag": "column",
                "width": "auto",
                "vertical_align": "center",
                "elements": [
                  {
                    "tag": "button",
                    "text": {
                      "tag": "plain_text",
                      "content": "❌ 拒绝"
                    },
                    "type": "danger",
                    "width": "default",
                    "value": {
                      "protocol": "agent_hitl_v1",
                      "request_id": "req_example_approval_001",
                      "choice_id": "reject",
                      "source_bot": "assistant",
                      "item_id": 1,
                      "goal_id": "goal_example_release"
                    },
                    "name": "choice_reject",
                    "form_action_type": "submit"
                  }
                ]
              }
            ]
          }
        ]
      }
    ]
  }
}
```

## 2. single_choice（3 选 1 → 垂直堆叠全宽按钮）

Rendered from `examples/single-choice-request.json`. With 3 options (or any label wider than 20 visual units) buttons stack as direct `width: "fill"` Card 2.0 `button` elements with no `column_set`, so Feishu Desktop and Mobile both show full, untruncated labels.

```json
{
  "schema": "2.0",
  "config": {
    "wide_screen_mode": true,
    "update_multi": true
  },
  "header": {
    "title": {
      "tag": "plain_text",
      "content": "[待决策 · assistant] 选择本周发布方案"
    },
    "template": "blue"
  },
  "body": {
    "elements": [
      {
        "tag": "markdown",
        "content": "**Goal** `goal_example_rollout` · **Item #2** · 🔖 `req_example_choice_001`"
      },
      {
        "tag": "markdown",
        "content": "请从三个方案中选择一个，卡片会回传结构化选项。"
      },
      {
        "tag": "collapsible_panel",
        "element_id": "detail_panel",
        "expanded": false,
        "header": {
          "title": {
            "tag": "markdown",
            "content": "**查看完整方案 / Diff 详情**"
          },
          "vertical_align": "center",
          "icon": {
            "tag": "standard_icon",
            "token": "down-small-ccm_outlined",
            "size": "16px 16px"
          },
          "icon_position": "right",
          "icon_expanded_angle": -180
        },
        "border": {
          "color": "grey",
          "corner_radius": "5px"
        },
        "elements": [
          {
            "tag": "markdown",
            "content": "- **方案 A**：灰度 10% 流量\n- **方案 B**：全量发布\n- **方案 C**：仅夜间窗口发布"
          }
        ]
      },
      {
        "tag": "button",
        "text": {
          "tag": "plain_text",
          "content": "方案 A"
        },
        "type": "primary",
        "width": "fill",
        "value": {
          "protocol": "agent_hitl_v1",
          "request_id": "req_example_choice_001",
          "choice_id": "plan_a",
          "source_bot": "assistant",
          "item_id": 2,
          "goal_id": "goal_example_rollout"
        },
        "behaviors": [
          {
            "type": "callback",
            "value": {
              "protocol": "agent_hitl_v1",
              "request_id": "req_example_choice_001",
              "choice_id": "plan_a",
              "source_bot": "assistant",
              "item_id": 2,
              "goal_id": "goal_example_rollout"
            }
          }
        ]
      },
      {
        "tag": "button",
        "text": {
          "tag": "plain_text",
          "content": "方案 B"
        },
        "type": "default",
        "width": "fill",
        "value": {
          "protocol": "agent_hitl_v1",
          "request_id": "req_example_choice_001",
          "choice_id": "plan_b",
          "source_bot": "assistant",
          "item_id": 2,
          "goal_id": "goal_example_rollout"
        },
        "behaviors": [
          {
            "type": "callback",
            "value": {
              "protocol": "agent_hitl_v1",
              "request_id": "req_example_choice_001",
              "choice_id": "plan_b",
              "source_bot": "assistant",
              "item_id": 2,
              "goal_id": "goal_example_rollout"
            }
          }
        ]
      },
      {
        "tag": "button",
        "text": {
          "tag": "plain_text",
          "content": "方案 C"
        },
        "type": "default",
        "width": "fill",
        "value": {
          "protocol": "agent_hitl_v1",
          "request_id": "req_example_choice_001",
          "choice_id": "plan_c",
          "source_bot": "assistant",
          "item_id": 2,
          "goal_id": "goal_example_rollout"
        },
        "behaviors": [
          {
            "type": "callback",
            "value": {
              "protocol": "agent_hitl_v1",
              "request_id": "req_example_choice_001",
              "choice_id": "plan_c",
              "source_bot": "assistant",
              "item_id": 2,
              "goal_id": "goal_example_rollout"
            }
          }
        ]
      }
    ]
  }
}
```

## 3. action_trigger（红色告警 + 快捷触发）

Rendered from `examples/action-trigger-request.json`.

```json
{
  "schema": "2.0",
  "config": {
    "wide_screen_mode": true,
    "update_multi": true
  },
  "header": {
    "title": {
      "tag": "plain_text",
      "content": "[待决策 · assistant] 重试失败的发布任务"
    },
    "template": "red"
  },
  "body": {
    "elements": [
      {
        "tag": "markdown",
        "content": "**Goal** `goal_example_recovery` · **Item #4** · 🔖 `req_example_action_001` · 🚨 **紧急**"
      },
      {
        "tag": "markdown",
        "content": "上一次发布任务因网络超时失败，可直接触发重试。"
      },
      {
        "tag": "column_set",
        "flex_mode": "flow",
        "horizontal_align": "left",
        "horizontal_spacing": "8px",
        "columns": [
          {
            "tag": "column",
            "width": "auto",
            "vertical_align": "center",
            "elements": [
              {
                "tag": "button",
                "text": {
                  "tag": "plain_text",
                  "content": "🔁 重试"
                },
                "type": "primary",
                "width": "default",
                "value": {
                  "protocol": "agent_hitl_v1",
                  "request_id": "req_example_action_001",
                  "choice_id": "retry",
                  "source_bot": "assistant",
                  "item_id": 4,
                  "goal_id": "goal_example_recovery"
                },
                "behaviors": [
                  {
                    "type": "callback",
                    "value": {
                      "protocol": "agent_hitl_v1",
                      "request_id": "req_example_action_001",
                      "choice_id": "retry",
                      "source_bot": "assistant",
                      "item_id": 4,
                      "goal_id": "goal_example_recovery"
                    }
                  }
                ]
              }
            ]
          },
          {
            "tag": "column",
            "width": "auto",
            "vertical_align": "center",
            "elements": [
              {
                "tag": "button",
                "text": {
                  "tag": "plain_text",
                  "content": "忽略"
                },
                "type": "danger",
                "width": "default",
                "value": {
                  "protocol": "agent_hitl_v1",
                  "request_id": "req_example_action_001",
                  "choice_id": "dismiss",
                  "source_bot": "assistant",
                  "item_id": 4,
                  "goal_id": "goal_example_recovery"
                },
                "behaviors": [
                  {
                    "type": "callback",
                    "value": {
                      "protocol": "agent_hitl_v1",
                      "request_id": "req_example_action_001",
                      "choice_id": "dismiss",
                      "source_bot": "assistant",
                      "item_id": 4,
                      "goal_id": "goal_example_recovery"
                    }
                  }
                ]
              }
            ]
          }
        ]
      }
    ]
  }
}
```

## 4. single_choice（> 4 选项，select_static 下拉 + 确认）

Rendered from `examples/select-dropdown-request.json`. The sole submit button keeps `width: "fill"`.

```json
{
  "schema": "2.0",
  "config": {
    "wide_screen_mode": true,
    "update_multi": true
  },
  "header": {
    "title": {
      "tag": "plain_text",
      "content": "[待决策 · assistant] 选择发布环境"
    },
    "template": "blue"
  },
  "body": {
    "elements": [
      {
        "tag": "markdown",
        "content": "**Goal** `goal_example_env` · **Item #3** · 🔖 `req_example_dropdown_001`"
      },
      {
        "tag": "markdown",
        "content": "超过 4 个选项时自动切换为 select_static 下拉 + 确认按钮。"
      },
      {
        "tag": "form",
        "name": "choice_form",
        "elements": [
          {
            "tag": "select_static",
            "name": "selected_choice",
            "placeholder": {
              "tag": "plain_text",
              "content": "请选择一个方案"
            },
            "options": [
              {
                "text": {
                  "tag": "plain_text",
                  "content": "环境 dev"
                },
                "value": "env_1"
              },
              {
                "text": {
                  "tag": "plain_text",
                  "content": "环境 staging"
                },
                "value": "env_2"
              },
              {
                "text": {
                  "tag": "plain_text",
                  "content": "环境 canary-1"
                },
                "value": "env_3"
              },
              {
                "text": {
                  "tag": "plain_text",
                  "content": "环境 canary-2"
                },
                "value": "env_4"
              },
              {
                "text": {
                  "tag": "plain_text",
                  "content": "环境 prod-east"
                },
                "value": "env_5"
              },
              {
                "text": {
                  "tag": "plain_text",
                  "content": "环境 prod-west"
                },
                "value": "env_6"
              }
            ],
            "width": "fill"
          },
          {
            "tag": "button",
            "name": "submit_choice",
            "form_action_type": "submit",
            "text": {
              "tag": "plain_text",
              "content": "确认选择"
            },
            "type": "primary",
            "width": "fill",
            "value": {
              "protocol": "agent_hitl_v1",
              "request_id": "req_example_dropdown_001",
              "source_bot": "assistant",
              "kind": "single_choice",
              "select_field": "selected_choice"
            }
          }
        ]
      }
    ]
  }
}
```

## 5. 处理中锁定卡片（fast-ACK，零交互组件）

Rendered by `renderProcessingDecisionCard()` while background delivery is in flight.

```json
{
  "schema": "2.0",
  "config": {
    "wide_screen_mode": true,
    "update_multi": true
  },
  "header": {
    "title": {
      "tag": "plain_text",
      "content": "[处理中 · assistant] 选择本周发布方案"
    },
    "template": "blue"
  },
  "body": {
    "elements": [
      {
        "tag": "markdown",
        "content": "**Goal** `goal_example_rollout` · **Item #2** · 🔖 `req_example_choice_001`"
      },
      {
        "tag": "markdown",
        "content": "请从三个方案中选择一个，卡片会回传结构化选项。"
      },
      {
        "tag": "collapsible_panel",
        "element_id": "detail_panel",
        "expanded": false,
        "header": {
          "title": {
            "tag": "markdown",
            "content": "**查看完整方案 / Diff 详情**"
          },
          "vertical_align": "center",
          "icon": {
            "tag": "standard_icon",
            "token": "down-small-ccm_outlined",
            "size": "16px 16px"
          },
          "icon_position": "right",
          "icon_expanded_angle": -180
        },
        "border": {
          "color": "grey",
          "corner_radius": "5px"
        },
        "elements": [
          {
            "tag": "markdown",
            "content": "- **方案 A**：灰度 10% 流量\n- **方案 B**：全量发布\n- **方案 C**：仅夜间窗口发布"
          }
        ]
      },
      {
        "tag": "markdown",
        "content": "**⏳ 已提交：方案 B**\n\n14:32 · 正在通知 Agent…"
      }
    ]
  }
}
```

## 6. 已决策锁定卡片（零交互组件）

Rendered by `renderResolvedDecisionCard()` after delivery is confirmed.

```json
{
  "schema": "2.0",
  "config": {
    "wide_screen_mode": true,
    "update_multi": true
  },
  "header": {
    "title": {
      "tag": "plain_text",
      "content": "[已决策 · assistant] 选择本周发布方案"
    },
    "template": "green"
  },
  "body": {
    "elements": [
      {
        "tag": "markdown",
        "content": "**Goal** `goal_example_rollout` · **Item #2** · 🔖 `req_example_choice_001`"
      },
      {
        "tag": "markdown",
        "content": "请从三个方案中选择一个，卡片会回传结构化选项。"
      },
      {
        "tag": "collapsible_panel",
        "element_id": "detail_panel",
        "expanded": false,
        "header": {
          "title": {
            "tag": "markdown",
            "content": "**查看完整方案 / Diff 详情**"
          },
          "vertical_align": "center",
          "icon": {
            "tag": "standard_icon",
            "token": "down-small-ccm_outlined",
            "size": "16px 16px"
          },
          "icon_position": "right",
          "icon_expanded_angle": -180
        },
        "border": {
          "color": "grey",
          "corner_radius": "5px"
        },
        "elements": [
          {
            "tag": "markdown",
            "content": "- **方案 A**：灰度 10% 流量\n- **方案 B**：全量发布\n- **方案 C**：仅夜间窗口发布"
          }
        ]
      },
      {
        "tag": "markdown",
        "content": "**✅ 已选择：方案 B**\n\n14:32 · 由你确认\n\n💬 备注：按方案 B 全量发布，注意观察错误率。"
      }
    ]
  }
}
```

## 7. 已失效锁定卡片（零交互组件）

Rendered by `renderExpiredDecisionCard()` for expired or already-invalid decisions.

```json
{
  "schema": "2.0",
  "config": {
    "wide_screen_mode": true,
    "update_multi": true
  },
  "header": {
    "title": {
      "tag": "plain_text",
      "content": "[已失效 · assistant] 批准发布 v1.2.0"
    },
    "template": "grey"
  },
  "body": {
    "elements": [
      {
        "tag": "markdown",
        "content": "**Goal** `goal_example_release` · **Item #1** · 🔖 `req_example_approval_001`"
      },
      {
        "tag": "markdown",
        "content": "发布前检查已通过，等待你的批准。"
      },
      {
        "tag": "collapsible_panel",
        "element_id": "detail_panel",
        "expanded": false,
        "header": {
          "title": {
            "tag": "markdown",
            "content": "**查看完整方案 / Diff 详情**"
          },
          "vertical_align": "center",
          "icon": {
            "tag": "standard_icon",
            "token": "down-small-ccm_outlined",
            "size": "16px 16px"
          },
          "icon_position": "right",
          "icon_expanded_angle": -180
        },
        "border": {
          "color": "grey",
          "corner_radius": "5px"
        },
        "elements": [
          {
            "tag": "markdown",
            "content": "### 变更摘要\n\n- 新增决策卡片渲染器\n- 修复移动端按钮挤压\n\n### 测试\n\n- 242 tests passed"
          }
        ]
      },
      {
        "tag": "markdown",
        "content": "**⚠️ 该决策已处理或已失效**\n\n已超过决策有效期 · 2026-12-16 12:00 UTC"
      }
    ]
  }
}
```

## 8. single_choice（4 个长选项 → A1 行拆分：左说明 + 右短按钮）

Rendered from `examples/long-options-row-split.json`. Because option 1–4 carry multi-line `description` values (and their labels also exceed 28 visual units), `resolveButtonLayoutMode` selects `row_split` (Pattern A1). Each option is preceded by `{ "tag": "hr" }` and rendered as a 2-column `column_set` (`flex_mode: "none"`): left `width: "weighted"`, `weight: 4` markdown with the full multi-line description, right `width: "auto"` short `width: "default"` button (`⭐ 选 ①` / `选 ②..④`), so Feishu Desktop and Mobile never truncate labels. All identifiers and labels are synthetic.

```json
{
  "schema": "2.0",
  "config": {
    "wide_screen_mode": true,
    "update_multi": true
  },
  "header": {
    "title": {
      "tag": "plain_text",
      "content": "[待决策 · assistant] 选择 v1.2.2 发布方案"
    },
    "template": "blue"
  },
  "body": {
    "elements": [
      {
        "tag": "markdown",
        "content": "**Goal** `goal_example_release_122` · **Item #5** · 🔖 `req_example_row_split_001`"
      },
      {
        "tag": "markdown",
        "content": "四个长选项通过 A1 行拆分（左侧多行说明 + 右侧极短按钮）渲染，飞书桌面端与移动端均不会截断。"
      },
      {
        "tag": "collapsible_panel",
        "element_id": "detail_panel",
        "expanded": false,
        "header": {
          "title": {
            "tag": "markdown",
            "content": "**查看完整方案 / Diff 详情**"
          },
          "vertical_align": "center",
          "icon": {
            "tag": "standard_icon",
            "token": "down-small-ccm_outlined",
            "size": "16px 16px"
          },
          "icon_position": "right",
          "icon_expanded_angle": -180
        },
        "border": {
          "color": "grey",
          "corner_radius": "5px"
        },
        "elements": [
          {
            "tag": "markdown",
            "content": "- **方案 1**：合入后停在中期 Gate\n- **方案 2**：合入后完整发布\n- **方案 3**：仅合入代码\n- **方案 4**：暂缓合入"
          }
        ]
      },
      {
        "tag": "hr"
      },
      {
        "tag": "column_set",
        "flex_mode": "none",
        "horizontal_spacing": "8px",
        "horizontal_align": "left",
        "columns": [
          {
            "tag": "column",
            "width": "weighted",
            "weight": 4,
            "vertical_align": "center",
            "elements": [
              {
                "tag": "markdown",
                "content": "**① ⭐ 方案 1：合入 #223 并停在中期 Gate 发 v1.2.2**\n合并 PR #223 后先在中期 Gate 停下来验证，\n确认稳定后再继续发布 v1.2.2。"
              }
            ]
          },
          {
            "tag": "column",
            "width": "auto",
            "vertical_align": "center",
            "elements": [
              {
                "tag": "button",
                "text": {
                  "tag": "plain_text",
                  "content": "⭐ 选 ①"
                },
                "type": "primary",
                "width": "default",
                "value": {
                  "protocol": "agent_hitl_v1",
                  "request_id": "req_example_row_split_001",
                  "choice_id": "opt_stop_at_gate",
                  "source_bot": "assistant",
                  "item_id": 5,
                  "goal_id": "goal_example_release_122"
                },
                "behaviors": [
                  {
                    "type": "callback",
                    "value": {
                      "protocol": "agent_hitl_v1",
                      "request_id": "req_example_row_split_001",
                      "choice_id": "opt_stop_at_gate",
                      "source_bot": "assistant",
                      "item_id": 5,
                      "goal_id": "goal_example_release_122"
                    }
                  }
                ]
              }
            ]
          }
        ]
      },
      {
        "tag": "hr"
      },
      {
        "tag": "column_set",
        "flex_mode": "none",
        "horizontal_spacing": "8px",
        "horizontal_align": "left",
        "columns": [
          {
            "tag": "column",
            "width": "weighted",
            "weight": 4,
            "vertical_align": "center",
            "elements": [
              {
                "tag": "markdown",
                "content": "**② 🚀 方案 2：合入 #223 后继续完整发布 v1.2.2**\n合并 PR #223 后直接完成 v1.2.2 全部发布步骤，\n适合已经完成回归测试的情况。"
              }
            ]
          },
          {
            "tag": "column",
            "width": "auto",
            "vertical_align": "center",
            "elements": [
              {
                "tag": "button",
                "text": {
                  "tag": "plain_text",
                  "content": "选 ②"
                },
                "type": "default",
                "width": "default",
                "value": {
                  "protocol": "agent_hitl_v1",
                  "request_id": "req_example_row_split_001",
                  "choice_id": "opt_full_release",
                  "source_bot": "assistant",
                  "item_id": 5,
                  "goal_id": "goal_example_release_122"
                },
                "behaviors": [
                  {
                    "type": "callback",
                    "value": {
                      "protocol": "agent_hitl_v1",
                      "request_id": "req_example_row_split_001",
                      "choice_id": "opt_full_release",
                      "source_bot": "assistant",
                      "item_id": 5,
                      "goal_id": "goal_example_release_122"
                    }
                  }
                ]
              }
            ]
          }
        ]
      },
      {
        "tag": "hr"
      },
      {
        "tag": "column_set",
        "flex_mode": "none",
        "horizontal_spacing": "8px",
        "horizontal_align": "left",
        "columns": [
          {
            "tag": "column",
            "width": "weighted",
            "weight": 4,
            "vertical_align": "center",
            "elements": [
              {
                "tag": "markdown",
                "content": "**③ 🧪 方案 3：仅合入代码，暂不打包发布 v1.2.2**\n只合并 PR #223 的代码，不触发构建与发布，\n稍后由人工决定发布时间。"
              }
            ]
          },
          {
            "tag": "column",
            "width": "auto",
            "vertical_align": "center",
            "elements": [
              {
                "tag": "button",
                "text": {
                  "tag": "plain_text",
                  "content": "选 ③"
                },
                "type": "default",
                "width": "default",
                "value": {
                  "protocol": "agent_hitl_v1",
                  "request_id": "req_example_row_split_001",
                  "choice_id": "opt_merge_only",
                  "source_bot": "assistant",
                  "item_id": 5,
                  "goal_id": "goal_example_release_122"
                },
                "behaviors": [
                  {
                    "type": "callback",
                    "value": {
                      "protocol": "agent_hitl_v1",
                      "request_id": "req_example_row_split_001",
                      "choice_id": "opt_merge_only",
                      "source_bot": "assistant",
                      "item_id": 5,
                      "goal_id": "goal_example_release_122"
                    }
                  }
                ]
              }
            ]
          }
        ]
      },
      {
        "tag": "hr"
      },
      {
        "tag": "column_set",
        "flex_mode": "none",
        "horizontal_spacing": "8px",
        "horizontal_align": "left",
        "columns": [
          {
            "tag": "column",
            "width": "weighted",
            "weight": 4,
            "vertical_align": "center",
            "elements": [
              {
                "tag": "markdown",
                "content": "**④ ⏸️ 方案 4：暂缓合入，等待补充回归测试**\n暂不合并 PR #223，等待补齐回归测试后再评估，\n避免引入未验证的变更。"
              }
            ]
          },
          {
            "tag": "column",
            "width": "auto",
            "vertical_align": "center",
            "elements": [
              {
                "tag": "button",
                "text": {
                  "tag": "plain_text",
                  "content": "选 ④"
                },
                "type": "danger",
                "width": "default",
                "value": {
                  "protocol": "agent_hitl_v1",
                  "request_id": "req_example_row_split_001",
                  "choice_id": "opt_hold",
                  "source_bot": "assistant",
                  "item_id": 5,
                  "goal_id": "goal_example_release_122"
                },
                "behaviors": [
                  {
                    "type": "callback",
                    "value": {
                      "protocol": "agent_hitl_v1",
                      "request_id": "req_example_row_split_001",
                      "choice_id": "opt_hold",
                      "source_bot": "assistant",
                      "item_id": 5,
                      "goal_id": "goal_example_release_122"
                    }
                  }
                ]
              }
            ]
          }
        ]
      }
    ]
  }
}
```
