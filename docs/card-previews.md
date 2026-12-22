# agent_hitl_v1 Card 2.0 Previews

Generated from the shared renderer `src/hitl-card.mjs` (v1.0.0 defaults: `config: { width_mode: "fill", update_multi: true }`). Live controls follow the three-tier adaptive layout: `horizontal` (`<= 2` short labels ≤ 20u) → `vertical` (`width: "fill"` rows for 3–4 options or 21–28u labels) → A1 `row_split` (left multiline markdown + right short button for any `description` or labels > 28u) → `select_static` (`> 4` options).
Every block below is regenerated from the v1.0.0 renderers and is the exact JSON object sent to `im.message.create` (`msg_type: "interactive"`).
All identifiers are synthetic examples (`req_example_*`, `oc_example_chat_001`, `om_example_msg_001`).
Standalone table cards (§9–§11) are rendered by `src/table-card.mjs` with the three-tier adaptive layout (`native_table` / `kv_cards` / `wide_fallback`).

## 1. approval（默认双按钮 + 折叠详情；`allow_input: true` 时附备注输入）

Rendered from `examples/approval-request.json` via `renderDecisionCard()`. `allow_input` defaults to `false` in v1.0.0, so the default approval card renders the two buttons without the remark input; pass `allow_input: true` to add the optional remark `form`.

```json
{
  "schema": "2.0",
  "config": {
    "width_mode": "fill",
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
                "behaviors": [
                  {
                    "type": "callback",
                    "value": {
                      "protocol": "agent_hitl_v1",
                      "request_id": "req_example_approval_001",
                      "choice_id": "approve",
                      "source_bot": "assistant",
                      "item_id": 1,
                      "goal_id": "goal_example_release"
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
                "behaviors": [
                  {
                    "type": "callback",
                    "value": {
                      "protocol": "agent_hitl_v1",
                      "request_id": "req_example_approval_001",
                      "choice_id": "reject",
                      "source_bot": "assistant",
                      "item_id": 1,
                      "goal_id": "goal_example_release"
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

## 2. single_choice（3 选 1 → 垂直堆叠全宽按钮）

Rendered from `examples/single-choice-request.json`. With 3 options (or any label wider than 20 visual units) buttons stack as direct `width: "fill"` Card 2.0 `button` elements with no `column_set`, so Feishu Desktop and Mobile both show full, untruncated labels.

```json
{
  "schema": "2.0",
  "config": {
    "width_mode": "fill",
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
    "width_mode": "fill",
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
    "width_mode": "fill",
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
              "select_field": "selected_choice",
              "item_id": 3,
              "goal_id": "goal_example_env"
            },
            "behaviors": [
              {
                "type": "callback",
                "value": {
                  "protocol": "agent_hitl_v1",
                  "request_id": "req_example_dropdown_001",
                  "source_bot": "assistant",
                  "kind": "single_choice",
                  "select_field": "selected_choice",
                  "item_id": 3,
                  "goal_id": "goal_example_env"
                }
              }
            ]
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
    "width_mode": "fill",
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
        "content": "**⏳ 已提交：方案 B**\n\n14:32 UTC · 正在通知 Agent…"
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
    "width_mode": "fill",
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
        "content": "**✅ 已选择：B**\n\n14:32 UTC · 由你确认\n\n💬 备注：按方案 B 全量发布，注意观察错误率。"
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
    "width_mode": "fill",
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
    "width_mode": "fill",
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

## 9. Card 2.0 原生表格（native_table）

由 `examples/table-native-metrics.json` 经 `renderTableCard()` 渲染（解析模式：`native_table`）。4 列短文本 + 彩色 `options` 状态胶囊，直接使用飞书 Card 2.0 `table` 组件。

Rendered from `examples/table-native-metrics.json` via `renderTableCard()` (resolved mode: `native_table`).

```json
{
  "schema": "2.0",
  "config": {
    "width_mode": "fill",
    "update_multi": true
  },
  "header": {
    "title": {
      "tag": "plain_text",
      "content": "本周发布指标"
    },
    "template": "blue"
  },
  "body": {
    "elements": [
      {
        "tag": "markdown",
        "content": "**本周发布指标**"
      },
      {
        "tag": "table",
        "page_size": 5,
        "row_height": "low",
        "freeze_first_column": true,
        "header_style": {
          "text_align": "left",
          "text_size": "normal",
          "background_style": "grey",
          "bold": true,
          "lines": 2
        },
        "columns": [
          {
            "name": "service",
            "display_name": "服务",
            "data_type": "lark_md",
            "width": "120px"
          },
          {
            "name": "p95_ms",
            "display_name": "P95 延迟",
            "data_type": "number",
            "width": "127px",
            "horizontal_align": "right"
          },
          {
            "name": "error_rate",
            "display_name": "错误率",
            "data_type": "lark_md",
            "width": "120px",
            "horizontal_align": "right"
          },
          {
            "name": "status",
            "display_name": "状态",
            "data_type": "options",
            "width": "143px"
          }
        ],
        "rows": [
          {
            "service": "api-gateway",
            "p95_ms": 128,
            "error_rate": "0.02%",
            "status": [
              {
                "text": "正常",
                "color": "green"
              }
            ]
          },
          {
            "service": "billing-sync",
            "p95_ms": 340,
            "error_rate": "1.20%",
            "status": [
              {
                "text": "需关注",
                "color": "orange"
              }
            ]
          },
          {
            "service": "checkout",
            "p95_ms": 210,
            "error_rate": "0.15%",
            "status": [
              {
                "text": "灰度中",
                "color": "blue"
              },
              {
                "text": "监控",
                "color": "turquoise"
              }
            ]
          },
          {
            "service": "search-index",
            "p95_ms": 95,
            "error_rate": "0.00%",
            "status": [
              {
                "text": "正常",
                "color": "green"
              }
            ]
          },
          {
            "service": "notify-worker",
            "p95_ms": 460,
            "error_rate": "2.80%",
            "status": [
              {
                "text": "告警",
                "color": "red"
              }
            ]
          }
        ]
      }
    ]
  }
}
```

## 10. 长说明对比表（kv_cards，零横向滚动）

由 `examples/table-long-comparison.json` 经 `renderTableCard()` 渲染（示例显式指定 `mode: "kv_cards"` → 解析模式：`kv_cards`）。`kv_cards` 将长说明转为分条 Markdown 卡片，以 `hr` 分隔，100% 保留内容且移动端无需横向滚动。

Rendered from `examples/table-long-comparison.json` via `renderTableCard()` (resolved mode: `kv_cards`).

```json
{
  "schema": "2.0",
  "config": {
    "width_mode": "fill",
    "update_multi": true
  },
  "header": {
    "title": {
      "tag": "plain_text",
      "content": "发布方案对比"
    },
    "template": "blue"
  },
  "body": {
    "elements": [
      {
        "tag": "markdown",
        "content": "**发布方案对比**"
      },
      {
        "tag": "markdown",
        "content": "**1. 方案 A**\n- **优点**：先灰度 10% 流量观察核心指标，确认稳定后再逐步放量到全部线上实例，并在每个阶段保留人工确认窗口与完整监控告警阈值，确保任何异常都能第一时间暂停发布并回退到上一个稳定版本。\n- **风险**：整体发布周期变长，需要额外安排一次值班观察窗口，但可以显著降低回滚成本。"
      },
      {
        "tag": "hr"
      },
      {
        "tag": "markdown",
        "content": "**2. 方案 B**\n- **优点**：一次性完成全部实例升级，最快恢复新功能上线节奏并减少沟通协调次数。\n- **风险**：若核心接口出现异常将影响全部用户，需要提前准备完整的一键回滚脚本与演练。"
      },
      {
        "tag": "hr"
      },
      {
        "tag": "markdown",
        "content": "**3. 方案 C**\n- **优点**：仅合入代码并在预发环境验证，不影响线上流量，适合需要等待窗口期的变更。\n- **风险**：代码长期滞留分支会积累合并冲突，需要定期 rebase 并补充回归测试。"
      }
    ]
  }
}
```

## 11. 宽表降级（wide_fallback）

由 `examples/table-wide-matrix.json` 经 `renderTableCard()` 渲染（示例显式指定 `mode: "wide_fallback"` → 解析模式：`wide_fallback`）。未提供 `wide_image` 时输出明确提示 + 完整分条摘要（若提供 `wide_image` 或 `--image`，则渲染可全屏缩放的 `img` 与 `共 N 列 × M 行，点击图片可全屏缩放查看` 说明）。

Rendered from `examples/table-wide-matrix.json` via `renderTableCard()` (resolved mode: `wide_fallback`).

```json
{
  "schema": "2.0",
  "config": {
    "width_mode": "fill",
    "update_multi": true
  },
  "header": {
    "title": {
      "tag": "plain_text",
      "content": "多区域容量矩阵"
    },
    "template": "blue"
  },
  "body": {
    "elements": [
      {
        "tag": "markdown",
        "content": "**多区域容量矩阵**"
      },
      {
        "tag": "markdown",
        "content": "⚠️ 表格共 7 列，已按显式 `wide_fallback` 模式转为摘要视图"
      },
      {
        "tag": "markdown",
        "content": "**1. cn-east**\n- **CPU 核数**：256\n- **内存 GB**：1024\n- **Pod 数**：48\n- **P95 延迟**：128\n- **峰值 QPS**：12000\n- **状态**：正常"
      },
      {
        "tag": "hr"
      },
      {
        "tag": "markdown",
        "content": "**2. cn-north**\n- **CPU 核数**：192\n- **内存 GB**：768\n- **Pod 数**：36\n- **P95 延迟**：156\n- **峰值 QPS**：9500\n- **状态**：正常"
      },
      {
        "tag": "hr"
      },
      {
        "tag": "markdown",
        "content": "**3. ap-south**\n- **CPU 核数**：128\n- **内存 GB**：512\n- **Pod 数**：24\n- **P95 延迟**：210\n- **峰值 QPS**：7200\n- **状态**：扩容中"
      }
    ]
  }
}
```



## 12. Card 2.0 回复自动解析管道表格（agent-lark-reply）

由 `examples/reply-card2-markdown.md` 经 `buildCardContent(md, { title: "发布周报", headerTemplate: "blue" })` 渲染。`--format card` 始终输出 Card 2.0（无 Card 1.0 回退）：代码块中的 `---` 与管道表格保持字面量；独立 `---` 转为 `hr`；管道表格自动走 `native_table`（`tag: "table"`，含左/右/居中列对齐与自适应列宽）。

Rendered from `examples/reply-card2-markdown.md` via `buildCardContent(md, { title: "发布周报", headerTemplate: "blue" })` (`schema: "2.0"`; pipe tables become Card 2.0 `table` elements with adaptive column widths, standalone `---` becomes `hr`, and fenced code blocks stay literal).

```json
{
  "schema": "2.0",
  "config": {
    "width_mode": "fill",
    "update_multi": true
  },
  "header": {
    "template": "blue",
    "title": {
      "tag": "plain_text",
      "content": "发布周报"
    }
  },
  "body": {
    "elements": [
      {
        "tag": "markdown",
        "content": "# 发布周报\n\n本周发布 **3** 个服务，整体状态如下："
      },
      {
        "tag": "table",
        "page_size": 10,
        "row_height": "auto",
        "freeze_first_column": true,
        "header_style": {
          "text_align": "left",
          "text_size": "normal",
          "background_style": "grey",
          "bold": true,
          "lines": 2
        },
        "columns": [
          {
            "name": "col_0",
            "display_name": "服务",
            "data_type": "lark_md",
            "width": "147px",
            "horizontal_align": "left"
          },
          {
            "name": "col_1",
            "display_name": "实例数",
            "data_type": "lark_md",
            "width": "120px",
            "horizontal_align": "right"
          },
          {
            "name": "col_2",
            "display_name": "状态",
            "data_type": "lark_md",
            "width": "120px",
            "horizontal_align": "center"
          }
        ],
        "rows": [
          {
            "col_0": "api-gateway",
            "col_1": "12",
            "col_2": "正常"
          },
          {
            "col_0": "billing-worker",
            "col_1": "6",
            "col_2": "灰度中"
          }
        ]
      },
      {
        "tag": "hr"
      },
      {
        "tag": "markdown",
        "content": "下方长说明表格渲染为 Card 2.0 原生表格："
      },
      {
        "tag": "table",
        "page_size": 10,
        "row_height": "auto",
        "freeze_first_column": false,
        "header_style": {
          "text_align": "left",
          "text_size": "normal",
          "background_style": "grey",
          "bold": true,
          "lines": 2
        },
        "columns": [
          {
            "name": "col_0",
            "display_name": "方案",
            "data_type": "lark_md",
            "width": "120px",
            "horizontal_align": "left"
          },
          {
            "name": "col_1",
            "display_name": "说明",
            "data_type": "lark_md",
            "width": "260px",
            "horizontal_align": "left"
          }
        ],
        "rows": [
          {
            "col_0": "方案 A",
            "col_1": "先灰度 10% 流量观察核心指标，确认稳定后再逐步放量到全部线上实例。"
          },
          {
            "col_0": "方案 B",
            "col_1": "一次性完成全部实例升级，最快恢复新功能上线节奏并减少沟通协调次数。"
          }
        ]
      },
      {
        "tag": "markdown",
        "content": "```sh\n# 代码块内的分隔线与管道表格不会被解析\n---\n| a | b |\n| --- | --- |\n```"
      }
    ]
  }
}
```
