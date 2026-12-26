# 轮次压缩

设置页持有未保存草稿，通过 ISettingService 读写用户级 CLI 配置的 roundCompactor 字段。共享 schema 校验策略和各条路由，默认值仅用于新草稿。CLI 每步独立解析一次，未启用、无效或未匹配时不干预原生策略。

运行时按模型投影的 assistant 数选段；只有原生 compact 事务可以更新历史。配置不持有会话和模型凭据。请求前检查同一快照的硬限制。详见 apps/zcode-cli/docs/design/v2/compact/README.md。
