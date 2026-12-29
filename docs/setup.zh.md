# 部署说明

## 一、没有 Twilio 额度时：先打字聊

只需要一个大模型 key。

1. 安装 Node 22.18 或更高版本，然后运行 `npm install`。
2. 把 `.env.example` 复制为 `.env`，填 `LLM_API_KEY`。
   - 默认用 Anthropic 的 `claude-haiku-5-5`。
   - 用 DeepSeek：取消 `LLM_BASE_URL` 和 `LLM_MODEL=deepseek-flash` 两行的注释，并删掉上面那行 `LLM_MODEL`。
3. 运行 `npm run chat`，直接打字。每句回复前会显示首字延迟。
4. 按 Ctrl+D 挂断（Windows 是 Ctrl+Z 再回车），会打印主持人记下的内容。再运行一次，看它第一句能不能接上。

## 二、额度到账后：接电话

1. **升级账号并买一个美国号码**，要支持语音。
2. **准备公网 https 地址**，必须支持 WebSocket。临时测试可以用 ngrok 指向 3000 端口，正式用要部署到服务器。
3. **填 `.env`**：`PUBLIC_URL`、`TWILIO_ACCOUNT_SID`、`TWILIO_AUTH_TOKEN`、`LLM_API_KEY`、`IDENTITY_SECRET`。最后一项用 `openssl rand -hex 24` 生成，之后不要改，一改主持人就不认识任何人了。
4. **运行 `npm start`**。
5. **配置号码**：
   - A call comes in：Webhook，`PUBLIC_URL/voice`，POST
   - Call status changes：`PUBLIC_URL/voice/status`，POST
6. **开通 ConversationRelay**：控制台 Communications > Voice > Settings > Privacy & Security，同意 AI/ML 功能条款并保存（[官方步骤](https://www.twilio.com/docs/voice/conversationrelay/onboarding)）。

## 三、网页软电话（国内测试用）

1. 在 Twilio 建一个 API Key，填 `TWILIO_API_KEY` 和 `TWILIO_API_SECRET`。
2. 建一个 TwiML App，Voice Request URL 填 `PUBLIC_URL/voice`，状态回调填 `PUBLIC_URL/voice/status`，把它的 SID 填进 `TWILIO_TWIML_APP_SID`。
3. 设一个 `SOFTPHONE_PASSCODE`，重启后打开 `PUBLIC_URL/phone`。

## 四、第一次真机测试看什么

| 要看的 | 出问题时 |
|---|---|
| 5 秒内听到主持人 | 看日志。"bad signature" 说明 `PUBLIC_URL` 和 Twilio 访问的地址不一致 |
| 打断后马上停 | 调 `src/app.ts` 里 ConversationRelay 的参数 |
| 选歌理由说完才放歌，歌放完主持人才说话 | Twilio 文档没有写明放歌和说话的先后，也没有播完通知，现在按歌曲时长计时。对不上就改 `src/session.ts` 的 `play` |
| 第二个电话听到排队提示，前一位挂断后接通 | 检查状态回调是否配好 |
| 挂断后马上再打，第一句能接上 | 看日志里的 `[memory]` |

## 五、想改的内容在哪

- 主持人名字、台名、时区、每通时长：`.env`
- 人格和固定台词，包括开场告知：`src/persona.ts`
- 自伤应对的触发词、求助热线、应对规则：`src/safety.ts`
- 歌曲：`public/audio/library.json`
- 通话记录：设 `ADMIN_PASSWORD` 后打开 `PUBLIC_URL/admin`，用户名随意
