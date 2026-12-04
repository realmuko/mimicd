# 微信 PC 扫码登录 · 操作手册（2026-11-27 实测跑通）

PC 微信掉登录后，按这个流程把「小鱼」重新登录回笔记本。**不需要再摸索。**

- 环境：笔记本 本机（1920×1080，125% 缩放）、手机 示例机型（1080×2160，USB adb）
- 账号：小鱼 / `wxid_xxxxxxxxxxxx`
- 微信 PC 客户端：`D:\Weixin\Weixin.exe`，登录窗固定 294×387

---

## 一、一键脚本（推荐）

```
node D:\mimicd\tools\pc-qr-login.mjs
```

配套文件：

| 文件 | 作用 |
|---|---|
| `D:\mimicd\tools\pc-qr-login.mjs` | 主流程：查状态 → 开扫一扫 → 置顶登录窗 → 等确认 → 点登录 → 点继续登录 → 轮询是否登录成功 |
| `D:\mimicd\tools\pc-win.ps1` | 窗口操作：`-Action status / find / pin`（枚举微信窗口、置顶登录窗、判断已登录） |

**⚠️ 必须在交互桌面会话（session 1）里运行**，不能在 SSH 里直接跑——SSH 落在 session 0，`EnumWindows` 看不到微信窗口，会误判成“没有窗口”。

我在台机上的执行方式：用交互式计划任务把命令投进 session 1（`dsh-run` + `cmd.txt`），
命令就是上面那一行。返回码：

| 返回码 | 含义 |
|---|---|
| 0 | 已登录，或本次登录成功 |
| 2 | 没能打开手机扫一扫 |
| 3 | 手机没进入「登录确认」（二维码没被识别） |
| 4 | 点了「登录/继续登录」但 PC 20 次轮询后仍未进主界面 |

脚本可选读 `D:\mimicd\tools\pc-qr-login.token`（放了就用），没有则自动从
`%USERPROFILE%\.dsh\.credentials.yaml` 的 `deepseek-account-platform/default` 取 token 做 API 视觉；
两者都没有时退回写死坐标 `(539,1748)` / `(540,1750)`。

---

## 二、手动步骤（脚本失效时照着做）

> 坐标基准：手机 1080×2160、PC 1920×1080。分辨率变了要重算。

| # | 操作 | 说明 |
|---|---|---|
| 1 | 手机点「发现」`(644,2100)` → 「扫一扫」`(540,775)` | 确认前台类名含 `BaseScanUI`；若落到 `FTSMainUI`（搜索页），按一次 BACK 重来 |
| 2 | PC 登录窗置顶 | 枚举 `Weixin` 进程的 `Qt51514QWindowIcon`，取 294×387 那个；`ShowWindow` + `SetWindowPos TOPMOST` + `SetForegroundWindow`。**别用 PrintWindow 抓它，抓到空白**，要截就 CopyFromScreen |
| 3 | 手机对准屏幕等 3–5 秒 | 前台变成 `com.tencent.mm.plugin.webwx.ui.ExtDeviceWXLoginUI` = 已进入「登录确认」 |
| 4 | 点绿色「登录」`(539,1748)` | 按钮像素范围 x291–787 / y1684–1813（微信绿 #07C160） |
| 5 | 等 3 秒倒计时后点「继续登录」`(540,1750)` | 弹出的是「新设备登录提醒」：登录地点=未知 / 设备=Windows / 名称=本机。**这个按钮 OCR 读不到**（灰色倒计时），必须用视觉或像素定位 |
| 6 | 验证 | PC 出现**宽 ≥700 的主窗（常见 894×647 或 1118×809）、标题「微信」、聊天列表**；手机顶部横幅「已登录 Windows 电脑，手机通知已关闭」 |

### 判据提醒
`D:\xwechat_files\<账号>\db_storage` 的时间戳**会滞后，不能用来判断登录成功**。
可靠判据只有两条：PC 主窗（`pc-win.ps1 -Action status` 返回 `state: logged_in`）+ 手机横幅。

---

## 三、坑（都踩过）

1. **二维码会刷新**：抓图→投屏→扫的链路超过约 2 分钟就会扫到失效码；正确姿势是「先开着扫一扫，再把屏幕对上去」。
2. **多开微信**：每多启动一次 `Weixin.exe` 就多一个登录窗，扫码结果可能落到别的实例。正确做法：先 `Stop-Process` 全部 Weixin，再启动一个。
3. **别在登录前删设备**：从手机「登录过的设备」里删掉 PC 后，会被当成新设备，多出「新设备登录提醒」这步（流程已覆盖）。
4. **PC 登录窗拉不大**：`SetWindowPos` 改尺寸无效，二维码只有约 250px；手机太远（>30cm）扫不出来，必须凑近或投屏放大。
5. **PowerShell 窗口会抢前台**：计划任务调 `powershell -File` 会在屏幕上闪「管理员: powershell.exe」并挡住微信——用 `-WindowStyle Hidden` 或 VBS `Run(...,0)` 启动。

---

## 四、辅助：API 视觉

```
node D:\mimicd\tools\apivision.mjs <图片.png> "<问题>"
```

用 DSH 账户 token 调 `api.deepseek.com/v1/chat/completions`（模型 `deepseek-flash`，`input_modalities` 含 `image`），
请求头 `x-dsh-auth-token`。实测能准确读出 OCR 漏掉的「继续登录（3秒）」按钮及其坐标。

---

## 五、验证记录（2026-11-27 夜）

- 22:43 首轮：扫一扫→登录确认→点登录→进入「新设备登录提醒」，但点继续登录失败（坐标偏了）
- 22:52 再跑：同样的步骤，点完继续登录后手机回聊天列表
- 23:00 复查：PC 出现主窗「微信」（宽 1118），聊天列表含 群A / 群B / 文件传输助手 / 联系人C
  → **登录成功**
- 23:10 脚本部署到笔记本，`pc-win.ps1 -Action status` 在 session 1 返回 `logged_in`，`pc-qr-login.mjs --dry` 退出码 0