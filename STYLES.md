# dsh-account-glance 的两种卡片样式

这个仓库保留了两版侧栏卡片样式。两版的功能相同（按**模型**计价的今日估算、DeepSeek 官方峰谷时钟、
余额探测、今日回填、`pricing.json` 模型价目覆盖、读数失败重试），区别只在卡片的布局与配色。
选择哪一版都可以直接安装，不必修改配置。

| | 单栏卡片（旧，`v1.6.2`） | 双栏卡片（新，`v1.6.3` / `main`） |
| --- | --- | --- |
| 布局 | 三行单栏：标题 + 余额、峰谷胶囊 + 倒计时、今日估算 | 左右两栏：左侧余额，右侧费率 + 倒计时；底部一行今日估算 |
| 颜色 | 浅灰底；只有峰谷胶囊上色 | 整张卡片随峰谷换色：峰时暖橙、谷时青绿（浅色/深色主题各一套） |
| 插画 | 无 | 峰时为山形、谷时为水波图形 |
| 分支 | `style/single-column` | `main`、`style/two-column` |
| 发行版 | [`v1.6.2`](../../releases/tag/v1.6.2) | [`v1.6.3`](../../releases/tag/v1.6.3) |

## 单栏卡片 — v1.6.2（`style/single-column`）

![单栏卡片：灰色小卡片，三行显示账户余额、峰谷胶囊、今日估算](docs/styles/single-column.png)

## 双栏卡片 — v1.6.3（`main` / `style/two-column`）

![双栏卡片：浅色和深色主题下的谷时（青绿）与峰时（暖橙）样式](docs/styles/two-column.png)

## 获取或切换

- **下载源码**：在 [Releases](../../releases) 里选 `v1.6.2`（单栏）或 `v1.6.3`（双栏），下载
  `Source code (zip)`；也可以直接下载对应分支的 ZIP。
- **在本地插件仓库切换**（`dsh-account-glance` 一般是
  `~/.dsh/profiles/desktop/plugins/dsh-account-glance`）：

  ```powershell
  cd $env:USERPROFILE\.dsh\profiles\desktop\plugins\dsh-account-glance
  git stash push -u -m "wip before switching card style"   # 如果工作区有未提交改动
  git switch style/single-column   # 单栏 v1.6.2
  # 或
  git switch main                 # 双栏 v1.6.3
  ```

  切换后在 DSH「插件」页重载 `dsh-account-glance`（或重启 DSH）即可生效。需要保留本地未提交改动时，
  切回 `main` 后 `git stash pop`。

版本号说明：`v1.6.2` 是单栏卡片的最后状态；之后的双栏改版记为 `v1.6.3`。两个版本在 GitHub 上都有
独立标签、分支和 Release，旧样式不会被后续更新覆盖。
