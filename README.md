# 原生媒体引用 · Native media mentions

在 DeepSeek Harness 桌面端用 `@` 选中录音或图片，**同时保留文件引用并准备原生附件**。不改 DSH 源码，不接管模型请求，不需要 FFmpeg、API Key 或第二个模型。

## 使用

1. 在普通会话中选择 **Codex 订阅 → GPT-6.3 Astra**。先确认当前账号和供应商支持音频；本插件不会给纯文本模型增加听觉。
2. 在输入框输入 `@` 并从候选项选取工作区文件。桌面端拖入、选择或粘贴文件生成的结构化文件引用同样适用。直接上传的图片不需要转换。
3. 输入框上方显示文件名和处理状态。看到「将随消息发送」后正常发送即可。点「仅路径」或移除附件可取消，原来的引用仍可用；移除最后一个对应引用也会撤下自动添加的附件。
4. 工作区外的本地文件、隐藏目录和已有草稿需要先点「附带」。切换工作区后请重新确认。WebM 请只选纯音频，并点「确认纯音频并附带」。改用不支持的模型时，自动附件会撤下，保留路径。

**示例**：输入「这段录音有几声提示音？」，再用 `@` 选中一段 WAV。不要把一段文字或代码中的路径当成文件选择。插件从不扫描聊天正文来授权读取。

## 支持范围

| 类型 | 后缀 | 当前启用范围 |
| --- | --- | --- |
| 音频 | WAV、MP3、M4A、Ogg、Opus、WebM（手动确认） | `openai-codex / gpt-6.3-astra`，需支持原生音频的 Codex 订阅插件 |
| 图片 | PNG、JPEG、JPG、GIF、WebP | 上述模型及 `openai-codex / gpt-6.2-sol` |

- 目标环境：DSH `0.3.0-rc.5`，`dsh-codex-subscription` `3.6.4`。只使用上述明确匹配的路由。实际输入能力以订阅和模型目录为准。其他模型、子代理、命令、目录、未选中的纯文本路径不转换。
- 每条草稿最多 8 个音频、20 张图片，每类最多合计 50 MiB。DSH 或服务商可能有更严格的限制。同一路径只附一次；重名附件会提示冲突。读取期间修改文件、文件头不匹配、读取超时等会显示提示并保留路径。仅检查文件签名，不做完整编解码校验或转码。FLAC 和裸 AAC 请先转成 WAV 或 MP3。
- 只在有权上传的会话中请求 DSH 的 `workspaceFiles` 接口，按当前会话的目录解析相对路径。拒绝网络共享路径、设备路径、上级目录跳转和不一致的文件身份。工作区外的引用需逐项明确选择。请只在可信的工作区使用。
- 选中后会读取媒体并由 DSH **暂存副本**。准备期间可取消；已暂存的数据仍受 DSH 附件存储策略管理。发送后文件内容会随会话交给模型服务商，可能增加上下文和用量。`仅路径` 只撤回本插件加的附件，不会撤销已发送的内容，也不阻止模型按普通路径使用文件工具。
- 无自建网络接口、遥测、凭据读取、后台索引或自动发送。只在普通输入框运行，使用原生队列和回执。依赖此版本的 `conversation.createDrafts` 等接口，升级后请检查兼容性。禁用插件即可停止自动添加，不改变已发消息。

## 安装与开发

在 **插件 → 添加插件** 里选择包含 `package.json` 的插件目录，按界面提示启用。链接安装后不要移动或删除该目录。Git 中包含可直接安装的客户端，无需安装依赖或运行构建脚本。

开发使用 Node.js 22.19+：`npm run build` 从 `src/` 生成 `client.js`，`npm test` 校验一致性与行为。提交前用 `npm pack --dry-run` 查看打包清单。

## English

Select a workspace recording or image from the **@** menu in a regular Codex GPT-6.3 Astra conversation. This client plugin stages an ordinary DSH attachment alongside the original reference. Check the row above the composer and select **Path only** to opt out before sending. Files outside the workspace, hidden directories, restored drafts and WebM require **Attach**. Only structured file picks are eligible, never paths found in plain text. Sending shares the media with the selected provider and may consume extra context. Cancelling stops future attachment but does not purge DSH's local storage or a previously sent message.

Install the repository directory through **Plugins → Add plugin**. No lifecycle scripts or dependencies. Designed for DSH `0.3.0-rc.5` and Codex Subscription `3.6.4`. The plugin does not provide its own provider or transcription service. Disable it to stop automatic staging.

MIT · Independent community project, not affiliated with DeepSeek or OpenAI.
