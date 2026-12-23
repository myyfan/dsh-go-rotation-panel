// 模型轮巡的原生面板（dsh-go）。
// 数据源：轮巡插件的 state.json（只读）；切换预设走引擎内部 commands 服务。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Schema from '@deepseek-ai/schemastery'
import { readLocalVersion, fetchRemoteVersion, updateAvailable, runUpgrade } from './updater.js'

export const name = 'dsh-go-rotation-panel'
export const Config = Schema.object({
  showModelChain: Schema.boolean()
    .default(true)
    .description('在面板里显示启用的模型链表格 / Show the enabled model chain table'),
  maxChainRows: Schema.number()
    .default(12)
    .description('模型链最多显示几行（1-50）/ Max chain rows to show (1-50)'),
  maxPresets: Schema.number()
    .default(10)
    .description('预设列表最多显示几项（1-30）/ Max presets to list (1-30)'),
  autoUpdate: Schema.boolean()
    .default(true)
    .description('发现新版本时自动升级 / Auto-upgrade when a newer version is found'),
  updateCheckHours: Schema.number()
    .default(6)
    .description('检查更新的间隔小时数（1-168）/ Hours between update checks (1-168)'),
})

export const inject = []

const STATE_FILE = path.join(os.homedir(), '.dsh', 'state', 'dsh-model-rotation', 'state.json')

function readState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'))
  } catch {
    return null
  }
}

function chainRows(state) {
  const rows = Array.isArray(state?.chainOverride) ? state.chainOverride : []
  return rows.map((row, index) => ({
    index: index + 1,
    provider: String(row?.provider ?? ''),
    model: String(row?.model ?? ''),
    label: String(row?.label ?? '') || String(row?.model ?? ''),
    enabled: row?.enabled !== false,
    effort: String(row?.reasoningEffort ?? ''),
  }))
}

function presetRows(state) {
  const custom = Array.isArray(state?.customPresets) ? state.customPresets : []
  return custom
    .map((preset) => ({
      id: String(preset?.id ?? ''),
      label: String(preset?.label ?? '') || String(preset?.id ?? ''),
      size: Array.isArray(preset?.chain) ? preset.chain.length : 0,
    }))
    .filter((row) => row.id !== '')
}

function buildView(state, zh, cfg) {
  if (state === null) {
    return {
      type: 'stack',
      title: zh ? '模型轮巡' : 'Model rotation',
      children: [
        {
          type: 'callout',
          tone: 'warn',
          text: zh
            ? '读不到轮巡状态文件。确认 dsh-model-rotation 已安装并运行过。'
            : 'Rotation state not found.',
        },
      ],
    }
  }

  const chain = chainRows(state)
  const enabled = chain.filter((row) => row.enabled)
  const presets = presetRows(state)
  const active = String(state?.activePreset ?? '')
  const auto = String(state?.sortMode ?? 'manual') === 'auto'

  const children = [
    {
      type: 'row',
      children: [
        {
          type: 'metric',
          label: zh ? '当前预设' : 'Preset',
          value: active !== '' ? active : (zh ? '未设置' : 'none'),
          tone: active !== '' ? 'good' : 'warn',
        },
        {
          type: 'metric',
          label: zh ? '启用档位' : 'Enabled',
          value: String(enabled.length),
          caption: '/ ' + String(chain.length),
        },
      ],
    },
    {
      type: 'keyValue',
      items: [
        [zh ? '排序模式' : 'Order', auto ? (zh ? '自动' : 'Auto') : (zh ? '手动' : 'Manual')],
      ],
    },
  ]

  if (enabled.length === 0) {
    children.push({
      type: 'callout',
      tone: 'warn',
      text: zh ? '当前链里没有启用的档位。' : 'No enabled candidates.',
    })
  } else if (cfg.showModelChain) {
    children.push({
      type: 'text',
      text: zh ? '当前链（启用）' : 'Active chain',
    })
    children.push({
      type: 'table',
      columns: [
        { label: '#', align: 'start' },
        { label: zh ? '模型' : 'Model' },
        { label: zh ? '强度' : 'Effort' },
      ],
      rows: enabled.slice(0, cfg.maxChainRows).map((row) => [
        String(row.index),
        row.label,
        row.effort !== '' ? row.effort : '—',
      ]),
    })
  }

  if (presets.length > 0) {
    children.push({ type: 'text', text: zh ? '预设（点一行切换）' : 'Presets (tap a row to switch)' })
    children.push({
      type: 'list',
      items: presets.slice(0, cfg.maxPresets).map((preset) => ({
        title: preset.label,
        subtitle: preset.id + (preset.size > 0 ? ' · ' + String(preset.size) + (zh ? ' 档' : ' steps') : ''),
        trailing: preset.id === active ? (zh ? '当前' : 'active') : '',
        tone: preset.id === active ? 'good' : undefined,
        action: { id: 'use', args: { preset: preset.id } },
      })),
    })

    // 预设管理：选中一个预设后，可以改名或删除这里保存的是 customPresets（用户自建的）
    children.push({ type: 'text', text: zh ? '管理预设' : 'Manage presets' })
    children.push({
      type: 'actions',
      items: presets.slice(0, 4).map((preset) => ({
        label: (zh ? '改名 ' : 'Rename ') + preset.id,
        action: { id: 'renamePreset', args: { preset: preset.id, label: preset.label } },
        style: 'plain',
      })),
    })
    children.push({
      type: 'actions',
      items: presets.slice(0, 4).map((preset) => ({
        label: (zh ? '删除 ' : 'Delete ') + preset.id,
        action: { id: 'deletePreset', args: { preset: preset.id } },
        style: 'plain',
      })),
    })
    children.push({
      type: 'text',
      tone: 'muted',
      text: zh
        ? '预设的模型链内容请在网页版设置里编辑；这里只能改名和删除。'
        : 'Edit a preset\'s model chain in the web settings; here you can only rename or delete.',
    })
  }

  // 更新状态（由 panel data 注入，读不到时不显示）
  if (state?.__update && state.__update.checked === true) {
    const u = state.__update
    if (u.available === true) {
      children.push({
        type: 'callout',
        tone: 'info',
        text: (zh ? '有新版本 ' : 'Update available: ') + String(u.remote ?? '') + (u.auto ? (zh ? '，将自动升级' : ', will auto-upgrade') : (zh ? '，可在下方手动升级' : ', upgrade below')),
      })
    } else if (u.remote) {
      children.push({
        type: 'text',
        tone: 'muted',
        text: (zh ? '已是最新版本 ' : 'Up to date: ') + String(u.local ?? '') + ' / ' + String(u.remote),
      })
    }
  }

  // 升级操作区
  if (state !== null) {
    const u = state.__update
    const children2 = [
      {
        type: 'actions',
        items: [
          u?.available === true
            ? { label: zh ? '立即升级' : 'Upgrade', action: 'upgrade', style: 'primary' }
            : { label: zh ? '检查更新' : 'Check update', action: 'check' },
        ],
      },
    ]
    if (u?.checking === true || u?.upgrading === true) {
      children2.unshift({
        type: 'progress',
        value: 1,
        max: 1,
        label: u.upgrading ? (zh ? '正在升级…' : 'Upgrading…') : (zh ? '检查中…' : 'Checking…'),
      })
    }
    children.push(...children2)
  }

  return {
    type: 'stack',
    title: zh ? '模型轮巡' : 'Model rotation',
    children,
  }
}

export function apply(ctx, entryConfig) {
  // 本插件的安装目录与版本
  const PKG_DIR = path.dirname(new URL(import.meta.url).pathname)
  const LOCAL_VERSION = readLocalVersion(path.dirname(PKG_DIR))

  // 更新状态：一次检查的结果，供面板读取
  const updateState = {
    checked: false,
    local: LOCAL_VERSION,
    remote: null,
    available: false,
    auto: entryConfig?.autoUpdate !== false,
    lastCheckAt: 0,
    upgrading: false,
    checking: false,
  }

  /** 检查一次更新；autoUpdate 开启且确有新版时执行升级。 */
  async function checkOnce() {
    if (updateState.checking || updateState.upgrading) return false
    updateState.checking = true
    const remote = await fetchRemoteVersion()
    updateState.checking = false
    updateState.checked = true
    updateState.lastCheckAt = Date.now()
    updateState.remote = remote
    if (remote === null) {
      updateState.available = false
      return false
    }
    updateState.available = updateAvailable(LOCAL_VERSION, remote)
    if (updateState.available && updateState.auto && !updateState.upgrading) {
      updateState.upgrading = true
      try {
        const result = await runUpgrade({ profileName: 'web', profileDir: undefined })
        updateState.upgrading = false
        return result.ok
      } catch {
        updateState.upgrading = false
        return false
      }
    }
    return false
  }

  const cfg = {
    showModelChain: entryConfig?.showModelChain !== false,
    maxChainRows: Math.min(50, Math.max(1, Number(entryConfig?.maxChainRows) || 12)),
    maxPresets: Math.min(30, Math.max(1, Number(entryConfig?.maxPresets) || 10)),
    autoUpdate: entryConfig?.autoUpdate !== false,
    updateCheckHours: Math.min(168, Math.max(1, Number(entryConfig?.updateCheckHours) || 6)),
  }
  ctx.inject(['dshGo'], (ctx) => {
    // 启动后调度更新检查：延迟 30 秒，之后按 updateCheckHours 周期
    const startUpdateWatch = () => {
      const hours = Math.min(168, Math.max(1, Number(cfg.updateCheckHours) || 6))
      const intervalMs = hours * 3600 * 1000
      const first = setTimeout(() => {
        void checkOnce().catch(() => {})
        const timer = setInterval(() => { void checkOnce().catch(() => {}) }, intervalMs)
        timer.unref?.()
      }, 30_000)
      first.unref?.()
    }
    try { startUpdateWatch() } catch { /* 调度失败不影响面板 */ }

    // 面板
    ctx.dshGo.panel('rotation', {
      view: (scope, caps) => {
        const state = readState()
        // 把更新状态挂上去，供视图判断是否提示
        const withUpdate = state === null ? state : { ...state, __update: { ...updateState } }
        return buildView(withUpdate, !String(caps?.locale ?? '').startsWith('en'), cfg)
      },
      data: (scope, emit) => {
        emit({})
        return () => {}
      },
      actions: {
        // 手动检查/升级
        upgrade: async (scope, event) => {
          const zh = !String(event?.locale ?? '').startsWith('en')
          if (updateState.upgrading) return { toast: zh ? '正在升级中…' : 'Upgrading…' }
          const remote = await fetchRemoteVersion()
          updateState.checked = true
          updateState.remote = remote
          if (remote === null) return { toast: zh ? '检查更新失败，请检查网络' : 'Update check failed' }
          updateState.available = updateAvailable(LOCAL_VERSION, remote)
          if (!updateState.available) {
            return { toast: zh ? '已是最新版本 ' + LOCAL_VERSION : 'Up to date: ' + LOCAL_VERSION, refresh: true }
          }
          updateState.upgrading = true
          const result = await runUpgrade({ profileName: 'web' })
          updateState.upgrading = false
          if (result.ok) {
            return {
              toast: zh ? '已升级到 ' + remote + '，重启引擎后生效' : 'Upgraded to ' + remote + '; restart the engine',
              refresh: true,
            }
          }
          return { toast: (zh ? '升级失败：' : 'Upgrade failed: ') + String(result.output ?? '').slice(0, 40) }
        },
        // 只检查不升级
        check: async (scope, event) => {
          const zh = !String(event?.locale ?? '').startsWith('en')
          const remote = await fetchRemoteVersion()
          updateState.checked = true
          updateState.remote = remote
          if (remote === null) return { toast: zh ? '检查失败，请检查网络' : 'Check failed' }
          updateState.available = updateAvailable(LOCAL_VERSION, remote)
          return {
            toast: updateState.available
              ? (zh ? '有新版本 ' + remote : 'Update available: ' + remote)
              : (zh ? '已是最新 ' + LOCAL_VERSION : 'Up to date: ' + LOCAL_VERSION),
            refresh: true,
          }
        },
        // 切换预设：走引擎的 commands 服务，等价于 /rotation preset use <id>
        use: async (scope, event) => {
          const zh = !String(event?.locale ?? '').startsWith('en')
          const preset = String(event?.value?.preset ?? '')
          if (preset === '') return { toast: zh ? '预设无效' : 'Invalid preset' }

          // 引擎内部执行斜杠命令的唯一入口：commands.execute(agent, line, attachments, signal)。
          const commands = ctx.get('commands')
          const agents = ctx.get('agents')
          const sessionId = String(scope?.sessionId ?? '')
          const agent = agents !== undefined && sessionId !== '' ? agents.get(sessionId) : undefined

          if (commands !== undefined && typeof commands.execute === 'function' && agent !== undefined) {
            const controller = new AbortController()
            const timer = setTimeout(() => controller.abort(), 15_000)
            try {
              const settled = await commands.execute(agent, '/rotation preset use ' + preset, [], controller.signal)
              const result = settled?.result
              if (result !== undefined && result.kind === 'error') {
                return { toast: (zh ? '切换失败：' : 'Failed: ') + String(result.text ?? '').slice(0, 40) }
              }
              if (result === undefined) {
                return { toast: zh ? '命令未找到，确认已装 dsh-model-rotation' : 'Command not found' }
              }
              return { toast: zh ? '已切换到 ' + preset : 'Switched to ' + preset, refresh: true }
            } catch (error) {
              return { toast: (zh ? '切换失败：' : 'Failed: ') + String(error?.message ?? error).slice(0, 40) }
            } finally {
              clearTimeout(timer)
            }
          }

          // 退路：改状态文件。当前进程内的轮巡运行时不会立刻切换，需重启引擎。
          try {
            const state = readState()
            if (state === null) return { toast: zh ? '读不到轮巡状态' : 'Rotation state not found' }
            const presets = Array.isArray(state.customPresets) ? state.customPresets : []
            const known = presets.some((item) => String(item?.id ?? '') === preset)
            if (known !== true) return { toast: zh ? '没有这个预设' : 'Unknown preset' }
            const next = { ...state, activePreset: preset, updatedAt: Date.now() }
            fs.writeFileSync(STATE_FILE, JSON.stringify(next, null, 2) + '\n', 'utf8')
            return {
              toast: zh ? '已写入 ' + preset + '（重启引擎后生效）' : 'Saved ' + preset + ' (restart the engine)',
              refresh: true,
            }
          } catch {
            return { toast: zh ? '切换失败' : 'Switch failed' }
          }
        },

        // 预设改名：先弹输入框收集新名字（prompt），提交后回到本 action。
        renamePreset: async (scope, event) => {
          const zh = !String(event?.locale ?? '').startsWith('en')
          const value = event?.value ?? {}
          const preset = String(value.preset ?? '')
          if (preset === '') return { toast: zh ? '预设无效' : 'Invalid preset' }

          // 第二阶段：prompt 已提交，value 里带 promptId 与字段值
          if (typeof value.promptId === 'string' && value.promptId !== '') {
            const newLabel = String(value.name ?? '').trim()
            if (newLabel === '') return { toast: zh ? '名称不能为空' : 'Name required' }
            try {
              const state = readState()
              if (state === null) return { toast: zh ? '读不到轮巡状态' : 'State not found' }
              const list = Array.isArray(state.customPresets) ? [...state.customPresets] : []
              const index = list.findIndex((item) => String(item?.id ?? '') === preset)
              if (index < 0) return { toast: zh ? '只能改自定义预设' : 'Only custom presets' }
              list[index] = { ...list[index], label: newLabel.slice(0, 60) }
              fs.writeFileSync(STATE_FILE, JSON.stringify({ ...state, customPresets: list, updatedAt: Date.now() }, null, 2) + '\n', 'utf8')
              return { toast: zh ? '已改名（重启引擎后生效）' : 'Renamed (restart the engine)', refresh: true }
            } catch {
              return { toast: zh ? '改名失败' : 'Rename failed' }
            }
          }

          // 第一阶段：弹输入框
          const current = String(value.label ?? '')
          return {
            prompt: {
              action: 'renamePreset',
              title: zh ? '预设改名' : 'Rename preset',
              description: ((zh ? '当前：' : 'Current: ') + preset).slice(0, 80),
              submitLabel: zh ? '保存' : 'Save',
              fields: [
                {
                  name: 'name',
                  type: 'text',
                  label: zh ? '新名称' : 'New name',
                  required: true,
                  maxLength: 60,
                  placeholder: current !== '' ? current : preset,
                  default: current !== '' ? current : preset,
                },
              ],
            },
          }
        },

        // 预设删除：从 customPresets 移除；若删的是当前预设，同时清空 activePreset
        deletePreset: async (scope, event) => {
          const zh = !String(event?.locale ?? '').startsWith('en')
          const preset = String(event?.value?.preset ?? '')
          if (preset === '') return { toast: zh ? '预设无效' : 'Invalid preset' }
          try {
            const state = readState()
            if (state === null) return { toast: zh ? '读不到轮巡状态' : 'State not found' }
            const list = Array.isArray(state.customPresets) ? state.customPresets : []
            const remaining = list.filter((item) => String(item?.id ?? '') !== preset)
            if (remaining.length === list.length) {
              return { toast: zh ? '只能删自定义预设' : 'Only custom presets can be deleted' }
            }
            const next = {
              ...state,
              customPresets: remaining,
              activePreset: String(state.activePreset ?? '') === preset ? '' : state.activePreset,
              updatedAt: Date.now(),
            }
            fs.writeFileSync(STATE_FILE, JSON.stringify(next, null, 2) + '\n', 'utf8')
            return {
              toast: zh ? '已删除（重启引擎后生效）' : 'Deleted (restart the engine)',
              refresh: true,
            }
          } catch {
            return { toast: zh ? '删除失败' : 'Delete failed' }
          }
        },
      },
    })
  })
}
