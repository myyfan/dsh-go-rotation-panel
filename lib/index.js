// 模型轮巡的原生面板（dsh-go）。
// 数据源：轮巡插件的 state.json（只读）；切换预设走引擎内部 commands 服务。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const name = 'dsh-go-rotation-panel'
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

function buildView(state, zh) {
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
  } else {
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
      rows: enabled.slice(0, 12).map((row) => [
        String(row.index),
        row.label,
        row.effort !== '' ? row.effort : '—',
      ]),
    })
  }

  if (presets.length > 0) {
    children.push({ type: 'text', text: zh ? '切换预设' : 'Switch preset' })
    children.push({
      type: 'list',
      items: presets.slice(0, 10).map((preset) => ({
        title: preset.label,
        subtitle: preset.id + (preset.size > 0 ? ' · ' + String(preset.size) + (zh ? ' 档' : ' steps') : ''),
        trailing: preset.id === active ? (zh ? '当前' : 'active') : '',
        tone: preset.id === active ? 'good' : undefined,
        action: { id: 'use', args: { preset: preset.id } },
      })),
    })
  }

  return {
    type: 'stack',
    title: zh ? '模型轮巡' : 'Model rotation',
    children,
  }
}

export function apply(ctx) {
  ctx.inject(['dshGo'], (ctx) => {
    // 面板
    ctx.dshGo.panel('rotation', {
      view: (scope, caps) => buildView(readState(), !String(caps?.locale ?? '').startsWith('en')),
      data: (scope, emit) => {
        emit({})
        return () => {}
      },
      actions: {
        // 切换预设：走引擎的 commands 服务，等价于 /rotation preset use <id>
        use: async (scope, event) => {
          const zh = !String(event?.locale ?? '').startsWith('en')
          const preset = String(event?.value?.preset ?? '')
          if (preset === '') return { toast: zh ? '预设无效' : 'Invalid preset' }

          const commands = ctx.get('commands')
          if (!commands || typeof commands.run !== 'function') {
            // 没有 commands 服务时退化为提示
            return { toast: zh ? '需要手动执行 /rotation preset use ' + preset : 'Run /rotation preset use ' + preset }
          }

          try {
            await commands.run('/rotation preset use ' + preset)
            return {
              toast: zh ? '已切换到 ' + preset : 'Switched to ' + preset,
              refresh: true,
            }
          } catch (error) {
            return {
              toast: (zh ? '切换失败：' : 'Failed: ') + String(error?.message ?? error).slice(0, 40),
            }
          }
        },
      },
    })
  })
}
