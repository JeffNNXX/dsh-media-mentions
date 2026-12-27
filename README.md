# 原生媒体引用 · Native media mentions

两种方式将音频交给当前模型：在输入框用 `@` 选择，或让 Agent 在工作时用 **`read_audio`** 直接听取工作区里的文件和时间片段。不会另开模型、转成文字或替换 Codex 适配器。不需要额外 API Key。

## 让 Agent 主动听取

选择 **Codex 订阅 → GPT-6.3 Astra**，直接说「听一下项目里录音 60 到 75 秒的部分，判断提示音从哪一秒开始」。无需把文件先放进输入框。工具调用示例：

```js
read_audio({ path: 'audio/录音.wav' })
read_audio({ path: 'audio/录音.wav', start: 60, end: 75 })
read_audio({ path: 'audio/录音.flac', start: 8.25, end: 11.5 })
```

- 时间单位为秒，支持小数，`start` 默认 0，`end` 省略表示到结尾。建议分段听取，每次不超过 20 分钟；超出末尾时以工具报告的实际区间为准。不要把模型的听感判断当作采样点级测量。
- 工具在本地准备附件，把只含附件引用的 `read-audio` 上下文交给同一轮的**下一步**。工具结果中的文件名和时间信息不是听音结论。若未收到声音，应如实告知，而不是根据文件名猜测。标准 Native 和支持延迟上下文的 PTC 工具管线都可以使用；限制可见工具的预设需要允许 `read_audio`。
- **权限**：启用插件后，Agent 可主动读取并发送当前本地工作区内的非隐藏音频，不需要逐项在草稿中确认。只应在信任的工作区启用。拒绝上级跳转、设备路径、UNC、符号链接、远程执行主机和其他模型路由。工作区外的文件请手动选择，再点「附带」。
- **隐私与用量**：使用 DSH 文件服务读取，附件副本保存在 DSH 的内容寻址存储，随请求送到模型服务商；不把音频 Base64 写入工具文本。历史音频可能在后续请求中再次发送。Codex 订阅插件 3.6.4 计入历史，按最近优先最多 8 条、合计 50 MiB。禁用插件可停止后续工具调用和草稿转换，不会清除已保存的附件或会话历史。

### 格式与精度

| 输入 | `read_audio` 处理方式 |
| --- | --- |
| PCM / IEEE float WAV | 原采样率、原声道，按最近采样帧截取 `[start, end)`，只读必要的数据区，不带其他元数据。可直接从大文件切出小片段。 |
| MP3、M4A、Ogg、Opus、FLAC、AAC、AIFF、音频 WebM，或超出 50 MiB 的 WAV 选区 | 有 FFmpeg 时取首条音轨。明确给出 `end` 且区间不超过 120 秒时输出 48 kHz 双声道 PCM16 WAV；长片段或未指定终点时输出 160 kbps 双声道 MP3，时长含编码延迟估计。 |
| 未安装 FFmpeg | WAV 和 MP3 仍能分段；MP3 按帧向外取整，不做编码延迟补偿，开头可能短暂静音，超出源时长会报错。其他容器要求安装 FFmpeg，不会退回到传送原始容器。 |

FFmpeg 可选，单独安装，不随插件分发。Windows 可运行 `winget install --id Gyan.FFmpeg.Essentials -e --scope user`，其他平台安装系统的 FFmpeg 并使其在 DSH 的 PATH 中可见。插件会查找 Windows 用户级 WinGet Essentials 包和 PATH；解码程序不能放在工作区内。通过 DSH 管理的子进程和管道传送字节，不用 shell、不将原文件路径交给 FFmpeg、不开网络协议。M4A 使用 FFmpeg 的临时缓存以支持尾部索引。解码输入上限 512 MiB、时限 24 秒；没有解码器时压缩音频源上限 50 MiB。需要精确对齐时优先用 WAV。

## 输入框里的媒体引用

1. 在普通会话中选择 **Codex 订阅 → GPT-6.3 Astra**。先确认当前账号和供应商支持音频；本插件不会给纯文本模型增加听觉。
2. 在输入框输入 `@` 并从候选项选取工作区文件。桌面端拖入、选择或粘贴文件生成的结构化文件引用同样适用。直接上传的图片不需要转换。
3. 输入框上方显示文件名和处理状态。看到「将随消息发送」后正常发送即可。点「仅路径」或移除附件可取消，原来的引用仍可用；移除最后一个对应引用也会撤下自动添加的附件。
4. 工作区外的本地文件、隐藏目录和已有草稿需要先点「附带」。切换工作区后请重新确认。WebM 请只选纯音频，并点「确认纯音频并附带」。改用不支持的模型时，自动附件会撤下，保留路径。

**示例**：输入「这段录音有几声提示音？」，再用 `@` 选中一段 WAV。不要把一段文字或代码中的路径当成文件选择。插件从不扫描聊天正文来授权读取。

### `@` 自动附带范围（与工具分开）

| 类型 | 后缀 | 当前启用范围 |
| --- | --- | --- |
| 音频 | WAV、MP3、M4A、Ogg、Opus、WebM（手动确认） | `openai-codex / gpt-6.3-astra`，需支持原生音频的 Codex 订阅插件 |
| 图片 | PNG、JPEG、JPG、GIF、WebP | 上述模型及 `openai-codex / gpt-6.2-sol` |

- 兼容性：插件 `0.2.1` 声明支持 DSH `^0.3.0-rc.5 || ^0.4.0-rc.1`，目标订阅插件为 `dsh-codex-subscription` `3.6.4`。只使用上述明确匹配的路由。实际输入能力以订阅和模型目录为准。其他模型、子代理、命令、目录、未选中的纯文本路径不转换。
- DSH 0.4 读取文件时使用绝对路径位置对象，旧版仍使用路径字符串。只对当前本机工作目录内的引用自动附带，其他目录仍需确认。远程执行时仅保留引用，不会误读本机同名文件；切回本机要重新确认。`read_audio` 仍只读取会话当前本机工作目录内的文件。
- 与 DS Bot `0.4.15` 共用 `dsh-codex-subscription` `3.6.4` 时，会话 ID 重写可能导致已暂存的音频只以文件引用送达。本次 DSH 版本适配不改变这两个插件的行为。
- 每条草稿最多 8 个音频、20 张图片，每类最多合计 50 MiB。DSH 或服务商可能有更严格的限制。同一路径只附一次；重名附件会提示冲突。读取期间修改文件、文件头不匹配、读取超时等会显示提示并保留路径。草稿只检查文件签名，不转码。FLAC 和裸 AAC 可让 Agent 用 `read_audio` 听取。
- 只在有权上传的会话中请求 DSH 的 `workspaceFiles` 接口，按当前会话的目录解析相对路径。拒绝网络共享路径、设备路径、上级目录跳转和不一致的文件身份。工作区外的引用需逐项明确选择。请只在可信的工作区使用。
- 选中后会读取媒体并由 DSH **暂存副本**。准备期间可取消；已暂存的数据仍受 DSH 附件存储策略管理。发送后文件内容会随会话交给模型服务商，可能增加上下文和用量。`仅路径` 只撤回本插件加的附件，不会撤销已发送的内容，也不阻止模型按普通路径使用文件工具。
- 插件无自建网络接口、遥测、凭据读取或后台索引。草稿转换只在普通输入框运行，不替你点击发送。依赖此版本的 `conversation.createDrafts` 等接口，升级后请检查兼容性。

## 安装与开发

在 **插件 → 添加插件** 里选择包含 `package.json` 的插件目录，按界面提示启用。链接安装后不要移动或删除该目录。Git 中包含可直接安装的客户端，无需安装依赖或运行构建脚本。

开发使用 Node.js 22.19+：`npm run build` 从 `src/` 生成 `client.js`，`npm test` 校验一致性与行为。提交前用 `npm pack --dry-run` 查看打包清单。

## English

**Agent listening:** On the Codex subscription route for GPT-6.3 Astra, ask the agent to call `read_audio({path: 'audio/take.wav', start: 60, end: 75})`. Both offsets are optional seconds. The tool can read non-hidden audio inside the local workspace without a draft confirmation. It stages a durable copy and sends the selected audio to the provider at the next model step, not a transcript. History can replay earlier clips. Prefer PCM WAV for frame-accurate cuts. MP3 has a frame-based fallback. An optional local FFmpeg supports compressed ranges, FLAC, AAC, AIFF and WebM; short bounded ranges are decoded to WAV, long or open-ended ranges to MP3. The plugin neither installs nor redistributes FFmpeg. Only enable this plugin in trusted workspaces. Path only applies to the draft, not to agent tool access.

Select a workspace recording or image from the **@** menu in a regular Codex GPT-6.3 Astra conversation. This client plugin stages an ordinary DSH attachment alongside the original reference. Check the row above the composer and select **Path only** to opt out before sending. Files outside the workspace, hidden directories, restored drafts and WebM require **Attach**. Only structured file picks are eligible, never paths found in plain text. Sending shares the media with the selected provider and may consume extra context. Cancelling stops future attachment but does not purge DSH's local storage or a previously sent message.

Install the repository directory through **Plugins → Add plugin**. No lifecycle scripts; DSH supplies the host libraries. Version `0.2.1` targets DSH `^0.3.0-rc.5 || ^0.4.0-rc.1` and Codex Subscription `3.6.4`. Only the current local session directory is automatic. Remote sessions keep path references; switching back to local requires confirmation. DS Bot `0.4.15` may rewrite session IDs and prevent Codex Subscription `3.6.4` from finding audio attachments. Disable the plugin to stop both automatic staging and new tool calls; this does not erase existing attachments.

MIT · Independent community project, not affiliated with DeepSeek or OpenAI.
