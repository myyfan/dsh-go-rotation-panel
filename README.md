# dsh-go-rotation-panel

给 [dsh-model-rotation](https://www.npmjs.com/package/dsh-model-rotation) 加一个 **dsh-go 手机原生面板**。

dsh-model-rotation 本身只有网页版界面（`settings.section`），在 dsh-go 的原生界面里看不到。这个插件把最常用的两件事搬到了手机上：

- **看**：当前预设、排序模式、启用的模型链（模型名 + 思考强度）
- **切**：点预设列表直接切换（等价于 `/rotation preset use <id>`）

## 安装

```sh
# 先在主机上装好轮巡本体
dsh plugin --profile web add dsh-model-rotation

# 再装这个面板
dsh plugin --profile web add github:<你的用户名>/dsh-go-rotation-panel
```

装完重启引擎：

**设置 → 本机引擎 → 停止 → 启动**

## 在哪看

| 位置 | 内容 |
|---|---|
| 对话详情（左滑）→ **插件** 页签 | 「模型轮巡」面板 |
| 全部功能 → 插件分组 | 同上 |

面板里列出预设，点任意一项即可切换。

## 原理

- **读**：直接读 `~/.dsh/state/dsh-model-rotation/state.json`
- **写**：通过引擎的 `commands` 服务执行 `/rotation preset use <id>`
- **只读优先**：不在没有点按时改动轮巡配置

## 配置

在 **设置 → 插件 → 模型轮巡面板 → 设置** 里可以调整：

| 配置项 | 默认 | 说明 |
|---|---|---|
| 显示模型链表格 | 开 | 面板里是否显示启用的模型链 |
| 模型链最多行数 | 12 | 1–50 |
| 预设最多项数 | 10 | 1–30 |
| **自动升级** | **开** | 发现新版时自动升级 |
| 检查间隔 | 6 小时 | 1–168 |

## 预设管理

面板底部可以：

| 操作 | 说明 |
|---|---|
| 点预设行 | 切换到这个预设 |
| **改名 XX** | 弹输入框改显示名 |
| **删除 XX** | 从自定义预设里移除 |

**注意**：改名和删除写的是 `state.json`，**重启引擎后生效**。「模型链的具体内容」需要去网页版设置里编辑，原生面板改不了。

## 更新

插件会定期检查 GitHub 上的新版本：

- **自动升级开启**：发现新版直接执行 `dsh plugin --profile web add github:myyfan/dsh-go-rotation-panel`，重启引擎后生效
- **关闭自动升级**：面板底部会出现「立即升级」按钮，手动点才升级

也可以随时点面板底部的「检查更新」看有没有新版。

## 限制

- **看不到「上一次回答实际用了哪个模型」**。那个数据只存在引擎内存（轮巡插件的 `lastAnswer`），不落盘，外部插件读不到。想看它用 `/rotation status` 或网页版的会话头徽章。
- **不能编辑预设内容**（比如把某个预设改成内置）。那需要改轮巡插件的 Config schema，请在网页版设置里操作。
- 面板会读取 `state.json`，请确认 `dsh-model-rotation` 已安装并至少运行过一次。

## 兼容性

- dsh-go App：需要支持原生面板的版本
- dsh-model-rotation：>= 0.8.0

## License

MIT
