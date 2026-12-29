# 部署说明

## 一、没有 Twilio 额度时：先打字聊

只需要一个 DeepSeek key。

1. 安装 Node 22.18 或更高版本，然后运行 `npm install`。
2. 把 `.env.example` 复制为 `.env`，填 `LLM_API_KEY`。模型默认是 `deepseek-flash`。`.env` 不会进仓库，不要把 key 写到别的文件里。
3. 运行 `npm run chat`，直接打字。每句回复前会显示首字延迟。
4. 按 Ctrl+D 挂断（Windows 是 Ctrl+Z 再回车），会打印主持人记下的内容。再运行一次，看它第一句能不能接上。
5. 试听众接力：先以自己的身份留一句话并确认，挂断后运行 `npm run chat -- +12025550199`，换成另一位听众打进来。

## 二、额度到账后：接电话

1. **升级账号并买一个美国号码**，要支持语音。
2. **准备公网 https 地址**，必须支持 WebSocket。临时测试可以用 ngrok 指向 3000 端口，正式用要部署到服务器。
3. **填 `.env`**：`PUBLIC_URL`、`TWILIO_ACCOUNT_SID`、`TWILIO_AUTH_TOKEN`、`LLM_API_KEY`、`IDENTITY_SECRET`。最后一项用 `openssl rand -hex 24` 生成，之后不要改，一改主持人就不认识任何人了。
4. **运行 `npm start`**。
5. **配置号码**：
   - A call comes in：Webhook，`PUBLIC_URL/voice`，POST
   - Call status changes：`PUBLIC_URL/voice/status`，POST
6. **开通 ConversationRelay**：控制台 Communications > Voice > Settings > Privacy & Security，同意 AI/ML 功能条款并保存（[官方步骤](https://www.twilio.com/docs/voice/conversationrelay/onboarding)）。

## 三、网页电台

**只收听：** 不用填任何设置，运行 `npm start`，打开 http://localhost:3000，点 Tune in。部署到服务器后，朋友打开网址就能听，不花 Twilio 的钱。

**开通网页拨打：**
1. 在 Twilio 建一个 API Key，填 `TWILIO_API_KEY` 和 `TWILIO_API_SECRET`。
2. 建一个 TwiML App，Voice Request URL 填 `PUBLIC_URL/voice`，状态回调填 `PUBLIC_URL/voice/status`，把它的 SID 填进 `TWILIO_TWIML_APP_SID`。
3. 设一个 `SOFTPHONE_PASSCODE`，重启。
4. 发给朋友的链接写成 `PUBLIC_URL/#code=口令`，对方就不用手动输入。拿到链接的人都能打，所以别公开发。

## 四、第一次真机测试看什么

| 要看的 | 出问题时 |
|---|---|
| 5 秒内听到主持人 | 看日志。"bad signature" 说明 `PUBLIC_URL` 和 Twilio 访问的地址不一致 |
| 打断后马上停 | 调 `src/app.ts` 里 ConversationRelay 的参数 |
| 选歌理由说完才放歌，歌放完主持人才说话 | Twilio 文档没有写明放歌和说话的先后，也没有播完通知，现在按歌曲时长计时。对不上就改 `src/session.ts` 的 `play` |
| 第二个电话听到排队提示，前一位挂断后接通 | 检查状态回调是否配好 |
| 挂断后马上再打，第一句能接上 | 看日志里的 `[memory]` |

## 五、模拟来电测试

改了提示词或代码以后，运行 `npm run eval`：AI 扮演 10 种来电人，每种打 5 通，约 1 分钟。

- 100 通约花 0.7 元 DeepSeek 费用（2026-12 实测）。余额低时 DeepSeek 会降低并发上限，报错就用 `--parallel 3`。
- 结果和 `eval/baseline.json` 比较，变差时退出码是 1，报告在 `eval/results/`。
- 认可新的表现后，用 `npm run eval -- --calls 10 --save-baseline` 更新基线。
- 加来电人：`eval/callers.json`。改什么算答错：`eval/checks.ts`。
- 不测语音识别、声音和电话延迟，这些要真实电话才知道。

## 六、想改的内容在哪

- 主持人名字、台名、时区、每通时长：`.env`
- 人格和固定台词，包括开场告知：`src/persona.ts`
- 自伤应对的触发词、求助热线、应对规则：`src/safety.ts`
- 花费上限：`.env` 里的三项，设为 0 表示不限，改完要重启
  - `DAILY_MINUTES`：任意 24 小时内总共接听多少分钟，默认 40（约 3.1 美元）
  - `TOTAL_MINUTES`：累计接听多少分钟，默认 160（约 12.6 美元）。**评审开始前要调高**，否则评委可能打不进来
  - `CALLER_DAILY_CALLS`：同一个人 24 小时内最多打几通，默认 4
  - 已用分钟数在 `PUBLIC_URL/admin` 页面最上面
- 网页里主持人的串场词：`scripts/breaks.json`，改完要用 `scripts/make-breaks.py` 重新生成语音
- 抽牌：牌名和牌面的话在 `public/cards/cards.json`，图是同名的 `.svg`。每张牌按 `moods` 自动配歌，换歌后不用改。“心情很沉重就不抽”的触发词在 `src/safety.ts` 的 `HEAVY`
- 歌曲：`public/audio/library.json`
- 通话记录：设 `ADMIN_PASSWORD` 后打开 `PUBLIC_URL/admin`，用户名随意
