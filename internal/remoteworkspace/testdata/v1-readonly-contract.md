# DataLens 远程只读协议 v1（隔离合成合同）

**状态：**Go 合成处理器与共享向量已实现。默认禁用，不启动服务，不使用 DataLens 实际数据。不是已发布、联网或供正式客户端登录的产品接口；原远程方案后续部分仍是草案。

## 已有接口

| 方法 | 路径 | 响应 |
|---|---|---|
| GET | /v1/catalog | catalog，含 protocolVersion=1、hostId、displayName、workspaces。workspace/ref 和 session/ref 是符合 `[A-Za-z0-9_-]` 的不透明引用，不是本机路径。合成会话能力仅 `session.read`。 |
| GET | /v1/sessions/{ref} | snapshot：ref、epoch、revision、seq、messages（id、role、text）、activeTurn（id、messageId、state）或 null。初期只用 user/assistant 与 running，null 不区分已完成和原本空闲。 |
| GET | /v1/sessions/{ref}/events?epoch={epoch}&after={seq} | NDJSON，每条以 LF 收尾。先发无 seq/revision 的 heartbeat，再发 after 之后的已知增量并跟进实时事件。heartbeat 不移动游标。 |

请求只接受 `GET`、合成临时 bearer 位于 `Authorization`，不支持通过 URL、Cookie 或凭证库传递授权。仅在明确启用合成处理器后可取得这一进程临时生成的 token，没有登录/配对、真实用户或持久化。只允许精确的回环 HTTPS Host（显式端口），不接受转发头，Origin 须省略或与绑定的 HTTPS origin 完全一致。处理器本身没有 Listen，回环监听只在测试代码创建。响应均 `Cache-Control: no-store`。

## 保序与终态

- snapshot 的 seq 作为首个 after。epoch 是会话当前投影代次，只接受同代连续事件；seq 使用 JS 安全整数范围，重复丢弃，缺号或换代取最新 snapshot。revision 表示状态版本，正常增量不必增长。
- `answer.delta` 包含 epoch / seq / revision / type / turnId / messageId / text。使用稳定 messageId 与 current activeTurn 合并。
- `turn.finished` 包含 epoch / seq / revision / type / turnId / result。当前只模拟 completed。终态包要求重取权威 snapshot；EOF 或断线本身不是完成。取消旧流再切换或重连，迟到旧流不影响当前视图。
- 合成流至多两条连接、状态事件仅两条，心跳 15 秒、流最长 30 秒写入限时 2 秒；这些是夹具参数，不是页面性能、正式服务上限、隐私/安全上线验收或即时撤权承诺。

## 错误

错误体仅含 `{code}`。401 `authentication_required` 无该合成实例的 bearer；403 `origin_rejected` Host、来源、回环或 TLS 不符合；404 `not_found` 默认关闭/不存在路由；405 `read_only`；400 `invalid_cursor` 游标语法或 `invalid_request` 查询/请求体；410 `snapshot_required` 跨代、过旧或超前；429 `busy` 合成流已满。客户端不得把错误响应当数据。

共享可执行向量见同目录 `v1_readonly_vectors.json`。发送/停轮/审批、上传/搜索/全局设置、设备登记、真实 App 接线、非回环与远程被授权访问均未实现或未验收。Android 消费向量只证明协议契合，不等于能连真实 DataLens。仍需用户明确可用的受控内网可信 HTTPS 合成页，在 Windows 及真实 Android 目标网上验证，之后才进入产品阶段。