// 模型轮巡原生面板（dsh-go）—— v2 交互卡版本。
//
// 设计目标：手机上也像网页版一样「能看、能点、能改」，而不是一串裸按钮。
// 结构：tabs 四页（概览 / 模型链 / 预设 / 设置）
// 读：解析 state.json（只读，快）
// 写：通过引擎 commands.execute 执行 /rotation 命令（与网页版同一链路）
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Schema from '@deepseek-ai/schemastery'
import { readLocalVersion, fetchRemoteVersion, updateAvailable, runUpgrade } from './updater.js'

export const name = 'dsh-go-rotation-panel'

export const Config = Schema.object({
  showModelChain: Schema.boolean()
    .default(true)
    .description('显示模型链表格 / Show the model chain table'),
  maxChainRows: Schema.number()
    .default(20)
    .description('模型链最多显示几行（1-50）/ Max chain rows (1-50)'),
  maxPresets: Schema.number()
    .default(10)
    .description('预设最多显示几项（1-30）/ Max presets (1-30)'),
  autoUpdate: Schema.boolean()
    .default(true)
    .description('自动升级 / Auto-upgrade when a newer version is found'),
  updateCheckHours: Schema.number()
    .default(6)
    .description('检查更新的间隔小时数（1-168）/ Hours between checks (1-168)'),
})

// Cordis 只把 inject 里列出的服务挂到 ctx 上；没声明的取不到（返回 undefined）。
// 这曾经导致"点加一档没反应"和"切预设不正常"。
export const inject = ['llm', 'commands', 'agents', 'tools']

const STATE_FILE = path.join(os.homedir(), '.dsh', 'state', 'dsh-model-rotation', 'state.json')

const EFFORT_VALUES = ['low', 'medium', 'high', 'xhigh', 'none', 'inherit']

function readState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'))
  } catch {
    return null
  }
}

/** 统一取链：activePreset 时读预设的链，否则读 chainOverride。 */
function chainsOf(state) {
  const normalize = (rows) => (Array.isArray(rows) ? rows : []).map((row, index) => ({
    index: index + 1,
    provider: String(row?.provider ?? ''),
    model: String(row?.model ?? ''),
    label: String(row?.label ?? '') || String(row?.model ?? ''),
    enabled: row?.enabled !== false,
    effort: String(row?.reasoningEffort ?? ''),
  }))
  const active = String(state?.activePreset ?? '')
  if (active !== '') {
    const presets = Array.isArray(state?.customPresets) ? state.customPresets : []
    const hit = presets.find((item) => String(item?.id ?? '') === active)
    if (hit !== undefined && Array.isArray(hit.chain) && hit.chain.length > 0) {
      return { rows: normalize(hit.chain), source: 'preset' }
    }
  }
  return { rows: normalize(state?.chainOverride), source: 'manual' }
}

/**
 * 复刻轮巡插件 orderedCandidates() 的排序，得出「下一次请求会先用哪一档」：
 *   1. 过滤掉 enabled === false
 *   2. 分成 live（不在冷却）和 cooling（冷却中）
 *   3. manual：live 按链序、cooling 按解冻时间
 *      auto：  live 按健康度打分降序（同分按链序）、cooling 按解冻时间
 *   4. live.concat(cooling) —— 冷却中的排在后面，全部冷却时仍会挨个试
 */
function activeRowOf(state, rows) {
  const cooldowns = Array.isArray(state?.cooldowns) ? state.cooldowns : []
  const now = Date.now()
  const untilOf = new Map()
  for (const c of cooldowns) {
    if (c === null || typeof c !== 'object') continue
    const key = String(c.key ?? '')
    const until = Number(c.until ?? 0)
    if (key !== '' && until > now) untilOf.set(key, until)
  }

  const live = []
  const cooling = []
  for (const row of rows) {
    if (!row.enabled) continue
    const until = untilOf.get(row.provider + '/' + row.model)
    if (until !== undefined) cooling.push({ row, until })
    else live.push({ row })
  }

  // 手动模式：live 按链序保持不变；auto 模式需要健康度打分，插件读不到，这里退回链序
  const order = live.map((item) => item.row)
  cooling.sort((a, b) => a.until - b.until)
  const merged = order.concat(cooling.map((item) => item.row))

  if (merged.length > 0) {
    return { row: merged[0], allCooling: live.length === 0 }
  }
  // 链里全部停用：轮巡会「所有条目都试一遍」，这里退回第一档
  return { row: rows.length > 0 ? rows[0] : undefined, allCooling: false }
}

function presetsOf(state) {
  const custom = Array.isArray(state?.customPresets) ? state.customPresets : []
  return custom
    .map((preset) => ({
      id: String(preset?.id ?? ''),
      label: String(preset?.label ?? '') || String(preset?.id ?? ''),
      size: Array.isArray(preset?.chain)
        ? preset.chain.filter((row) => row?.enabled !== false).length
        : 0,
    }))
    .filter((row) => row.id !== '')
}

function L(zh, cn, en) {
  return zh ? cn : en
}

export function apply(ctx, entryConfig) {
  const PKG_DIR = path.dirname(new URL(import.meta.url).pathname)
  const LOCAL_VERSION = readLocalVersion(path.dirname(PKG_DIR))
  // 插件文件自身的修改时间：用来确认 App 里跑的是不是最新代码
  const BUILD_STAMP = (() => {
    try {
      const st = fs.statSync(new URL(import.meta.url).pathname)
      const d = new Date(st.mtimeMs)
      const pad = (n) => String(n).padStart(2, '0')
      return pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds())
    } catch {
      return 'unknown'
    }
  })()

  const cfg = {
    showModelChain: entryConfig?.showModelChain !== false,
    maxChainRows: Math.min(50, Math.max(1, Number(entryConfig?.maxChainRows) || 20)),
    maxPresets: Math.min(30, Math.max(1, Number(entryConfig?.maxPresets) || 10)),
    autoUpdate: entryConfig?.autoUpdate !== false,
    updateCheckHours: Math.min(168, Math.max(1, Number(entryConfig?.updateCheckHours) || 6)),
  }

  // 渠道与模型目录缓存。
  // 关键约束：dsh-go 的 action 超时只有 3 秒，所以任何 action 里都不能同步等待网络。
  // 策略：渠道列表启动时后台加载；模型列表在选中渠道后后台加载，action 只读缓存。
  const catalogState = {
    providersLoaded: false,
    providersLoading: false,
    providers: [],
    modelsByProvider: {},
    modelLoading: {},   // { providerId: true }
    error: '',
    at: 0,
  }

  /** 只加载 provider 列表（一次调用，快）。 */
  async function loadProviders() {
    if (catalogState.providersLoading || catalogState.providersLoaded) return
    catalogState.providersLoading = true
    try {
      const llm = ctx.llm ?? ctx.get?.('llm')
      if (llm === undefined || typeof llm.listProviders !== 'function') {
        catalogState.error = 'no-llm'
        return
      }
      const raw = (await llm.listProviders()) ?? []
      catalogState.providers = (Array.isArray(raw) ? raw : [])
        .map((item) => ({ id: String(item?.id ?? ''), name: String(item?.name ?? item?.displayName ?? item?.id ?? '') }))
        .filter((item) => item.id !== '')
      catalogState.providersLoaded = true
      catalogState.error = ''
      catalogState.at = Date.now()
    } catch (error) {
      catalogState.error = String(error?.message ?? error).slice(0, 60)
    } finally {
      catalogState.providersLoading = false
    }
  }

  /** 后台加载某个渠道的模型列表。已在加载或已有缓存则跳过。 */
  async function loadModelsFor(providerId) {
    if (providerId === '') return
    if (catalogState.modelsByProvider[providerId] !== undefined) return
    if (catalogState.modelLoading[providerId] === true) return
    catalogState.modelLoading[providerId] = true
    try {
      const llm = ctx.llm ?? ctx.get?.('llm')
      if (llm === undefined || typeof llm.listModels !== 'function') {
        catalogState.modelsByProvider[providerId] = []
        return
      }
      const models = (await llm.listModels(providerId)) ?? []
      catalogState.modelsByProvider[providerId] = (Array.isArray(models) ? models : [])
        .map((m) => ({ id: String(m?.id ?? ''), name: String(m?.name ?? m?.id ?? '') }))
        .filter((m) => m.id !== '')
        .slice(0, 80)
    } catch {
      catalogState.modelsByProvider[providerId] = []
    } finally {
      catalogState.modelLoading[providerId] = false
    }
  }

  /** 后台预取前几个常见渠道的模型（不阻塞任何 action）。 */
  async function warmModels() {
    for (const item of catalogState.providers.slice(0, 6)) {
      await loadModelsFor(item.id)
    }
  }

  /**
   * 轮巡运行态缓存。
   * state.json 只有静态配置 + 冷却表，没有「谁成功了、现在排第几」。
   * 真实数据只在引擎内存里，唯一可靠来源是 /rotation status 命令的输出。
   * 这里后台定期拉一次，解析成结构化数据供视图使用。
   */
  /** 最近一次带 sessionId 的 scope，供定时刷新复用（启动时还没有会话）。 */
  let lastScope = null

  // 诊断：readRuntimeText 每一步的结果（同时写文件，便于外部排查）
  const diag = { tools: null, agents: null, sessionId: null, agent: null, probe: null, rawLen: 0, error: '', snap: '', snapAt: 0, wsGot: null, postCommand: false }
  const DIAG_FILE = path.join(os.tmpdir(), 'rotation-panel-diag.json')
  function dumpDiag(extra) {
    try {
      fs.writeFileSync(DIAG_FILE, JSON.stringify({
        at: new Date().toISOString(),
        diag,
        runtime: { fetched: runtimeCache.fetched, fetching: runtimeCache.fetching, rows: runtimeCache.parsed !== null ? runtimeCache.parsed.rows.length : 0, error: runtimeCache.error },
        snapshot: panelSnapshot !== null ? { hasData: panelSnapshot.data !== null, at: panelSnapshot.at, error: panelSnapshot.error } : null,
        ...extra,
      }, null, 2), 'utf8')
    } catch { /* 写不了就算了 */ }
  }

  /** webServer 快照缓存（含 lastAnswer，与网页设置页同源） */
  let panelSnapshot = null
  /** 由 webServer inject 赋值的刷新函数，供 view 触发 */
  let pullSnapshot = null
  /** 由 webServer inject 赋值的命令直调函数（不写会话） */
  let postCommandRef = null

  const runtimeCache = {
    fetched: false,
    fetching: false,
    /** 最近一次 /rotation status 的纯文本 */
    text: '',
    /** 解析结果：{ order: [key...], stats: {...}, modes: {...} } */
    parsed: null,
    error: '',
    at: 0,
  }

  /** 档位下拉每页多少项（schema 里 select 的 options 上限就是 24） */
  const ROW_PAGE_SIZE = 24

  /** 档位操作区的选择状态。buildData 每次视图重建都会重跑，存内存才不会被重置。 */
  const uiSel = { page: '1', row: '', effort: 'inherit', preset: '', gen: 0 }
  /** data 回调的 emit，供 action 主动推新值 */
  let dataEmit = null
  /** 由 webServer inject 赋值的「查某模型支持哪些强度」函数 */
  let readEffortsRef = null
  /** 最近一次查到的强度列表（选中档位时后台更新） */
  let effortOptions = []
  /** 最近一次查的是哪个档位，避免重复查 */
  let effortFor = ''
  /** 把档位选择状态推给 App（App 的 data 只认 emit，不认 view.data） */
  /** 查这一档模型支持的强度，回来后刷新视图 */
  function loadEffortsFor(rowIndex) {
    if (readEffortsRef === null) return
    const hit = chainsOf(readState()).rows.find((r) => String(r.index) === String(rowIndex))
    if (hit === undefined) return
    const key = hit.provider + '/' + hit.model
    if (effortFor === key) return
    effortFor = key
    void readEffortsRef(hit.provider, hit.model).then((list) => {
      effortOptions = list
      pushSel()
    }).catch(() => {})
  }

  function pushSel() {
    if (dataEmit === null) return
    dataEmit({
      cmdPage: uiSel.page,
      cmdRow0: uiSel.row,
      cmdRow1: uiSel.row,
      cmdEffort0: uiSel.effort,
      cmdEffort1: uiSel.effort,
      presetPick0: uiSel.preset,
      presetPick1: uiSel.preset,
    })
  }
  /** 当前档位下拉的 bind 字段名。每次移动后轮换，逼 App 把它当新组件重读初值。 */
  const rowField = () => 'cmdRow' + String(uiSel.gen % 2)
  /** 强度下拉的 bind 字段名，与档位同步轮换，保证重读初值 */
  const effortField = () => 'cmdEffort' + String(uiSel.gen % 2)
  /** 预设管理下拉的 bind 字段名，同样轮换 */
  const pmFieldOf = () => 'presetPick' + String(uiSel.gen % 2)

  // 加模型的多步流程中间状态（prompt 不自动传递上一步的值，用内存接）
  const pendingAdd = { provider: '', model: '', page: 0, modelPage: 0 }
  // 改名流程的中间状态（同样不能用 prompt）
  const pendingRename = { preset: '', label: '' }

  /** prompt 选项的 label 上限 24 字，超了截断加省略号。 */
  function shortLabel(value, max = 24) {
    const text = String(value ?? '').trim()
    if (text.length <= max) return text
    return text.slice(0, Math.max(1, max - 1)) + '…'
  }


  const updateState = {
    checked: false,
    local: LOCAL_VERSION,
    remote: null,
    available: false,
    upgrading: false,
    checking: false,
    error: '',
  }

  async function checkOnce() {
    if (updateState.checking || updateState.upgrading) return false
    updateState.checking = true
    const remote = await fetchRemoteVersion()
    updateState.checking = false
    updateState.checked = true
    updateState.remote = remote
    updateState.error = remote === null ? 'network' : ''
    updateState.available = remote === null ? false : updateAvailable(LOCAL_VERSION, remote)
    if (updateState.available && cfg.autoUpdate && !updateState.upgrading) {
      updateState.upgrading = true
      try {
        const result = await runUpgrade({ profileName: 'web' })
        updateState.upgrading = false
        return result.ok
      } catch {
        updateState.upgrading = false
        return false
      }
    }
    return false
  }

  /** 执行一条 /rotation 命令。 */
  /** 面板自身的 HTTP 端口（从环境或默认 3080）。 */
  function enginePort() {
    const fromEnv = String(process.env.DSH_WEB_PORT ?? process.env.PORT ?? '')
    if (/^\d+$/.test(fromEnv)) return Number(fromEnv)
    return 3080
  }

  /**
   * 执行一条轮巡命令。
   * 优先走轮巡插件自己的 HTTP 接口（不需要 agent，最可靠）；
   * 万一 HTTP 不通，再退回引擎的 commands.execute。
   */
  // 最近一次命令执行的诊断信息（在设置页显示）
  const lastCmd = { line: '', code: '', text: '', at: 0 }

  async function runCmd(scope, line) {
    lastCmd.line = String(line)
    lastCmd.at = Date.now()
    const argv = String(line).trim().split(/\s+/).filter(Boolean)
    // /rotation xxx → 去掉开头的 /rotation
    if (argv[0] === '/rotation') argv.shift()
    if (argv.length === 0) return { ok: false, code: 'empty', text: '' }

    // ① 服务端直调轮巡的 /command handler —— 免认证、不写会话事件（首选）
    if (postCommandRef !== null) {
      try {
        const r = await postCommandRef(argv)
        lastCmd.code = r.ok ? 'ok' : 'error'
        lastCmd.text = String(r.text).slice(0, 120)
        return { ok: r.ok, code: r.ok ? 'ok' : 'error', text: r.text }
      } catch (error) {
        lastCmd.code = 'direct-error'
        lastCmd.text = String(error?.message ?? error).slice(0, 80)
        // 继续尝试下面的通道
      }
    }

    // ② HTTP 接口
    try {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 2500)
      try {
        const response = await fetch('http://127.0.0.1:' + String(enginePort()) + '/plugins/model-rotation/command', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ argv }),
          signal: controller.signal,
        })
        if (response.ok) {
          const data = await response.json()
          return {
            ok: data?.ok !== false,
            code: data?.ok === false ? 'error' : 'ok',
            text: String(data?.text ?? ''),
          }
        }
      } finally {
        clearTimeout(timer)
      }
    } catch {
      // 落到下面的引擎通道
    }

    // ② 引擎 commands.execute（需要会话里的 agent）
    const commands = ctx.commands ?? ctx.get?.('commands')
    // agents 可能不在 inject 里也拿不到；尝试多种途径
    const agents = ctx.agents ?? ctx.get?.('agents')
    const sessionId = String(scope?.sessionId ?? '')
    let agent
    if (agents !== undefined && sessionId !== '') {
      try {
        agent = agents.get(sessionId)
      } catch (error) {
        lastCmd.code = 'agent-throw'
        lastCmd.text = String(error?.message ?? error).slice(0, 60)
      }
    }
    if (commands === undefined || typeof commands.execute !== 'function') {
      lastCmd.code = 'no-command'
      lastCmd.text = 'commands=' + (commands === undefined ? 'undefined' : typeof commands)
      return { ok: false, code: 'no-command', text: '' }
    }
    if (agents === undefined) {
      lastCmd.code = 'no-agents-service'
      lastCmd.text = 'ctx.agents 和 ctx.get(agents) 都拿不到；inject=' + JSON.stringify(inject)
      return { ok: false, code: 'no-agent', text: '' }
    }
    if (agent === undefined) {
      let ids = ''
      try {
        ids = agents.list !== undefined ? String((agents.list() ?? []).length) : 'n/a'
      } catch { ids = 'err' }
      lastCmd.code = 'no-agent'
      lastCmd.text = 'sessionId=' + sessionId.slice(0, 20) + ' agents.list=' + ids
      return { ok: false, code: 'no-agent', text: '' }
    }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 2500)
    try {
      const settled = await commands.execute(agent, '/rotation ' + argv.join(' '), [], controller.signal)
      const result = settled?.result
      if (result === undefined) {
        lastCmd.code = 'not-found'
        lastCmd.text = '命令未注册或解析失败'
        return { ok: false, code: 'no-command', text: '' }
      }
      lastCmd.code = result.kind === 'error' ? 'error' : 'ok'
      lastCmd.text = String(result.text ?? '').slice(0, 120)
      return {
        ok: result.kind !== 'error',
        code: result.kind === 'error' ? 'error' : 'ok',
        text: String(result.text ?? ''),
      }
    } catch (error) {
      lastCmd.code = 'exception'
      lastCmd.text = String(error?.message ?? error).slice(0, 120)
      return { ok: false, code: 'exception', text: String(error?.message ?? error) }
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * 从 webServer 快照（网页设置页用的同一份数据）构建生效顺序表。
   * 快照字段：chain[{index,key,label,display,enabled,cooling,cooldownCode,health{successRate,avgLatencyMs},reasoningEffort}]
   */
  function rowsFromSnapshot(snap) {
    if (snap === null || !Array.isArray(snap.chain)) return []
    return snap.chain.map((c, i) => {
      const cooling = c.cooling === true
      const enabled = c.enabled !== false
      const h = c.health !== undefined && c.health !== null ? c.health : {}
      return {
        // 快照的 index 是 0-based，显示用 1-based
        index: typeof c.index === 'number' ? c.index + 1 : i + 1,
        key: String(c.key ?? ''),
        displayName: String(c.label ?? '') || String(c.display ?? '') || String(c.model ?? '') || String(c.key ?? ''),
        effort: String(c.reasoningEffort ?? ''),
        enabled,
        cooling,
        usable: enabled && !cooling,
        successRate: typeof h.successRate === 'number' ? h.successRate : null,
        latencyMs: typeof h.avgLatencyMs === 'number' ? h.avgLatencyMs : null,
        // 冷却剩余与原因码（快照直接给了，与网页一致）
        cooldownMs: typeof c.cooldownRemainingMs === 'number' ? c.cooldownRemainingMs : 0,
        cooldownCode: String(c.cooldownCode ?? ''),
      }
    })
  }

  /** 解析 /rotation status 的纯文本输出。 */
  function parseStatus(text) {
    const out = { activePreset: '', sortMode: '', order: [], rows: [], stats: {} }
    const lines = String(text ?? '').split('\n')
    for (const line of lines) {
      const t = line.trim()
      // 排序模式与预设
      const mode = t.match(/^排序模式:\s*(auto|manual)([^·]*)(?:·\s*预设:\s*(.+))?$/)
      if (mode !== null) {
        out.sortMode = mode[1]
        const preset = String(mode[3] ?? '').trim()
        out.activePreset = preset
        continue
      }
      // 链上每一档：#N key [effort] · ... · 冷却 Xm Ys（CODE） / 成功 X%
      // 状态行：✅/⏸️/⚪ [分组] #N <名称> [强度] · <provider/model> · 冷却/成功/延迟/尝试
      const row = t.match(/^(✅|⏸️|⚪)\s+\[[^\]]*\]\s+#(\d+)\s+(.*)$/)
      if (row !== null) {
        const state = row[1]
        const index = Number(row[2])
        const tail = row[3] ?? ''
        // 用第一个 ' · ' 切成 [label+effort] 和 [key · 状态详情]
        const sep = tail.indexOf(' · ')
        const labelPart = sep >= 0 ? tail.slice(0, sep) : tail
        const rest = sep >= 0 ? tail.slice(sep + 3) : ''
        // label 形如 "<名称> [high]" 或 "<名称>" 或 "<名称>（已停用）"
        const lm = labelPart.match(/^(.*?)(?:\s+\[([^\]]+)\])?(?:（已停用）)?$/)
        const displayName = lm !== null ? String(lm[1]).trim() : labelPart
        const effort = lm !== null && lm[2] !== undefined ? String(lm[2]) : ''
        // rest 的第一段是 provider/model
        const keyEnd = rest.indexOf(' · ')
        const key = keyEnd >= 0 ? rest.slice(0, keyEnd).trim() : rest.trim()
        const detail = keyEnd >= 0 ? rest.slice(keyEnd + 3) : ''
        const coolM = detail.match(/冷却\s+(?:(\d+)m)?([\d.]+)s（([A-Z_]+)）/)
        const okM = detail.match(/成功\s+(\d+)%/)
        const latM = detail.match(/延迟\s+([\d.]+)s/)
        const item = {
          index,
          key,
          displayName,
          effort,
          enabled: state !== '⚪',
          cooling: state === '⏸️',
          cooldownCode: coolM !== null ? coolM[3] : '',
          successRate: okM !== null ? Number(okM[1]) : null,
          latencyS: latM !== null ? Number(latM[1]) : null,
          usable: state === '✅',
        }
        out.rows.push(item)
        if (item.usable) out.order.push(key)
        continue
      }
      // 统计行
      const stat = t.match(/^统计：调用\s+(\d+)\s+次，切换\s+(\d+)\s+次(?:；最近成功\s+(\S+))?(?:；最近切换\s+(\S+)（([A-Z_]+)）)?$/)
      if (stat !== null) {
        out.stats = {
          calls: Number(stat[1]),
          switches: Number(stat[2]),
          lastSuccess: String(stat[3] ?? ''),
          lastSwitch: String(stat[4] ?? ''),
          lastSwitchCode: String(stat[5] ?? ''),
        }
      }
    }
    return out
  }

  /** 后台拉取 /rotation status，更新 runtimeCache。绝不 await 在网络之外。 */
  /**
   * 读轮巡运行态。
   * 优先用 tools 服务直接调 rotation_probe —— 不进会话事件流，不会在对话里显示；
   * 拿不到工具时才退回 commands.execute（那条会在会话里留下记录）。
   */
  async function readRuntimeText(scope) {
    try {
      const tools = ctx.tools ?? ctx.get?.('tools')
      const agents = ctx.agents ?? ctx.get?.('agents')
      const sessionId = String(scope?.sessionId ?? '')
      const agent = agents !== undefined && sessionId !== '' ? agents.get(sessionId) : undefined
      diag.tools = tools !== undefined
      diag.agents = agents !== undefined
      diag.sessionId = sessionId !== ''
      diag.agent = agent !== undefined
      if (tools !== undefined && typeof tools.get === 'function' && agent !== undefined) {
        const probe = tools.get('rotation_probe', agent)
        diag.probe = probe !== undefined
        if (probe !== undefined && typeof probe.execute === 'function') {
          const result = await probe.execute({ mode: 'status' }, { signal: new AbortController().signal })
          // 返回值可能是字符串，也可能是带 content 的对象
          const text = typeof result === 'string'
            ? result
            : (Array.isArray(result?.content)
                ? result.content.map((c) => (typeof c === 'string' ? c : String(c?.text ?? ''))).join('\n')
                : String(result?.text ?? ''))
          diag.rawLen = text.length
          dumpDiag()
          if (text.trim() !== '') return { ok: true, text }
        }
      }
      // 工具存在但拿不到内容：直接失败，不退回命令（避免往会话里写事件）
      if (tools !== undefined) return { ok: false, code: 'probe-empty', text: '' }
    } catch (error) {
      diag.error = String(error?.message ?? error).slice(0, 80)
      dumpDiag()
      return { ok: false, code: 'probe-error', text: String(error?.message ?? error).slice(0, 60) }
    }
    // 只有完全没有 tools 服务的极老版本才退回命令通道
    return runCmd(scope, '/rotation status')
  }

  async function refreshRuntime(scope) {
    if (runtimeCache.fetching) return
    runtimeCache.fetching = true
    try {
      const result = await readRuntimeText(scope)
      if (result.ok && result.text !== '') {
        runtimeCache.text = result.text
        runtimeCache.parsed = parseStatus(result.text)
        runtimeCache.fetched = true
        runtimeCache.error = ''
        runtimeCache.at = Date.now()
      } else {
        runtimeCache.error = result.code || 'empty'
      }
    } catch (error) {
      runtimeCache.error = String(error?.message ?? error).slice(0, 40)
    } finally {
      runtimeCache.fetching = false
    }
  }

  function effect(result, zh, okText) {
    if (result.ok) return { toast: okText, refresh: true }
    if (result.code === 'no-agent') {
      return { toast: L(zh, '请在对话里打开本面板（命令需绑定会话）', 'Open this panel inside a chat') }
    }
    if (result.code === 'no-command') {
      return { toast: L(zh, '找不到 /rotation 命令', 'Command /rotation not found') }
    }
    const first = String(result.text ?? '').split('\n')[0].slice(0, 44)
    return { toast: (zh ? '失败：' : 'Failed: ') + (first !== '' ? first : String(result.code)) }
  }

  // ─────────────────────────────────────────────────────────────
  //  视图构建
  // ─────────────────────────────────────────────────────────────

  function buildData(state) {
    const presets = presetsOf(state)
    // 存为新预设：默认带入当前正在用的预设 ID（原样，不加后缀）
    const activeId = String(state?.activePreset ?? '')
    // 覆盖目标：默认选中当前预设；输入新 ID 时优先用新的
    const savePick = activeId
    return {
      // 档位操作区：用内存里的选择状态，避免视图重建后被重置
      cmdPage: uiSel.page,
      // 两个槽位轮换，让 select 每次都像新组件一样读取 value
      [rowField()]: uiSel.row,
      [effortField()]: uiSel.effort,
      [pmFieldOf()]: uiSel.preset,
      presetNewId: '',
      presetPickSave: savePick,
      renameName: pendingRename.label !== '' ? pendingRename.label : '',
      addProvider: catalogState.providers.length > 0 ? catalogState.providers[0].id : '',
      addProviderManual: '',
      addModel: '',
      // 下拉的默认值：取当前已选渠道的第一个模型，避免 App 不回写 bind 时拿到空串
      addModelPick: (() => {
        const p = pendingAdd.provider
        const list = p !== '' ? (catalogState.modelsByProvider[p] ?? []) : []
        return list.length > 0 ? list[0].id.slice(0, 200) : ''
      })(),
      addEffort: 'inherit',
      // 每档的强度选择框（与表格行数一致，最多 50 档）
      ...(() => {
        const out = {}
        for (const row of chainsOf(state).rows.slice(0, 50)) {
          out['effort_' + String(row.index)] = row.effort !== '' ? row.effort : 'inherit'
        }
        return out
      })(),
    }
  }

  function overviewTab(zh, state, data) {
    const chain = chainsOf(state)
    const presets = presetsOf(state)
    const active = String(state?.activePreset ?? '')
    const auto = String(state?.sortMode ?? 'manual') === 'auto'
    const enabled = chain.rows.filter((row) => row.enabled)
    const children = [
      // 表格 1：计数
      {
        type: 'table',
        columns: [
          { label: L(zh, '项目', 'Item'), align: 'start' },
          { label: L(zh, '当前', 'Current'), align: 'end' },
          { label: L(zh, '总数', 'Total'), align: 'end' },
        ],
        rows: [
          [L(zh, '预设数', 'Presets'), String(presets.length), '—'],
          [L(zh, '启用档位', 'Enabled'), String(enabled.length), String(chain.rows.length)],
        ],
      },
      // 表格 2：当前预设与上次回答
      {
        type: 'table',
        columns: [
          { label: L(zh, '项目', 'Item'), align: 'start' },
          { label: L(zh, '值', 'Value') },
        ],
        rows: [
          [L(zh, '当前预设', 'Active preset'), active !== '' ? active : L(zh, '手动链', 'manual chain')],
          // 行始终显示；没有 lastAnswer 时「值」格留空，不填任何推测值
          [L(zh, '上次回答', 'Last answer'), (() => {
            const la = panelSnapshot !== null && panelSnapshot.data !== null
              ? panelSnapshot.data.lastAnswer
              : null
            if (la === null || la === undefined) return null   // 真正空白
            const name = String(la.label ?? '') || String(la.model ?? '')
            return name === '' ? null : name
          })()],
        ],
      },
      { type: 'divider' },
      {
        type: 'table',
        columns: [
          { label: L(zh, '项目', 'Item'), align: 'start' },
          { label: L(zh, '值', 'Value') },
        ],
        rows: [
          [L(zh, '排序模式', 'Ordering'), auto ? L(zh, '自动（健康度+延迟）', 'Auto') : L(zh, '手动（按链顺序）', 'Manual')],
          [L(zh, '链来源', 'Chain source'), chain.source === 'preset' ? L(zh, '当前预设', 'active preset') : L(zh, '手动链', 'manual chain')],
        ],
      },
      {
        type: 'actions',
        items: [
          auto
            ? { label: L(zh, '切手动排序', 'Use manual'), action: 'sortManual', style: 'plain' }
            : { label: L(zh, '切自动排序', 'Use auto'), action: 'sortAuto', style: 'plain' },
        ],
      },
      { type: 'divider' },
      ...(() => {
        // 优先：webServer 快照（网页同源，含 lastAnswer/健康度）
        const snap = panelSnapshot !== null ? panelSnapshot.data : null
        const snapRows = rowsFromSnapshot(snap)
        if (snapRows.length > 0) {
          // 可用的在前（按链序），冷却的按解冻时间在后
          const live = snapRows.filter((r) => r.usable)
          const cool = snapRows.filter((r) => !r.usable && r.enabled)
          const off = snapRows.filter((r) => !r.enabled)
          const orderedSnap = live.concat(cool).concat(off)
          return [{
            type: 'text',
            text: L(zh, '**生效顺序**（引擎实时状态）', '**Fallback order** (live)'),
          }, {
            type: 'table',
            columns: [
              { label: '#', align: 'start' },
              { label: L(zh, '状态', 'State') },
              { label: L(zh, '模型', 'Model') },
              { label: L(zh, '成功', 'Rate') },
              { label: L(zh, '冷却', 'Cooldown') },
              { label: L(zh, '强度', 'Effort'), align: 'end' },
              { label: L(zh, '延迟', 'Lat'), align: 'end' },
            ],
            rows: orderedSnap.slice(0, 50).map((item) => {
              let state
              if (item.usable) state = L(zh, '可用', 'ok')
              else if (item.cooling) state = L(zh, '冷却', 'cool')
              else state = L(zh, '停用', 'off')
              // 冷却列：13m40s（QUOTA），不在冷却就留空
              let cooldownText = null
              if (item.cooling && item.cooldownMs > 0) {
                const mins = Math.floor(item.cooldownMs / 60000)
                const secs = Math.floor((item.cooldownMs % 60000) / 1000)
                const left = mins > 0 ? String(mins) + 'm' + String(secs) + 's' : String(secs) + 's'
                cooldownText = left + (item.cooldownCode !== '' ? '（' + item.cooldownCode + '）' : '')
              }
              return [
                String(item.index),
                state,
                item.displayName,
                item.successRate !== null ? String(item.successRate) + '%' : '—',
                cooldownText,
                item.effort !== '' ? item.effort : '—',
                item.latencyMs !== null ? (item.latencyMs / 1000).toFixed(1) + 's' : '—',
              ]
            }),
          }, {
            type: 'text',
            tone: 'muted',
            text: (() => {
              const s = snap !== null && snap.stats !== undefined ? snap.stats : {}
              const parts = []
              if (s.calls !== undefined) parts.push(L(zh, '调用 ', 'calls ') + String(s.calls) + L(zh, ' 次', ''))
              if (s.switches !== undefined) parts.push(L(zh, '切换 ', 'switches ') + String(s.switches) + L(zh, ' 次', ''))
              return parts.join(' · ')
            })(),
          }]
        }
        // 次选：/rotation status 解析结果
        const rt = runtimeCache.parsed
        if (rt !== null && rt.rows.length > 0) {
          // 真实顺序：可用的在前（按引擎给的次序），冷却中的按解冻时间在后
          const byKey = new Map(chain.rows.map((r) => [r.provider + '/' + r.model, r]))
          const ordered = rt.rows
            .filter((item) => item.enabled)
            .map((item) => ({ item, chainRow: byKey.get(item.key) }))
          if (ordered.length > 0) {
            return [{
              type: 'text',
              text: L(zh, '**生效顺序**（引擎实时状态）', '**Fallback order** (live)'),
            }, {
              type: 'table',
              columns: [
                { label: '#', align: 'start' },
                { label: L(zh, '状态', 'State') },
                { label: L(zh, '模型', 'Model') },
                { label: L(zh, '强度', 'Effort'), align: 'end' },
                { label: L(zh, '成功', 'Rate'), align: 'end' },
                { label: L(zh, '延迟', 'Lat'), align: 'end' },
              ],
              rows: ordered.slice(0, 50).map(({ item }) => {
                // 名称与强度都来自引擎状态（与网页完全一致）
                let state
                if (item.usable) state = L(zh, '可用', 'ok')
                else if (item.cooling) state = L(zh, '冷却', 'cool')
                else state = L(zh, '停用', 'off')
                return [
                  String(item.index),
                  state,
                  item.displayName,
                  item.effort !== '' ? item.effort : '—',
                  item.successRate !== null ? String(item.successRate) + '%' : '—',
                  item.latencyS !== null ? String(item.latencyS) + 's' : '—',
                ]
              }),
            }, {
              type: 'text',
              tone: 'muted',
              text: 'v' + LOCAL_VERSION + ' · ' + BUILD_STAMP + ' · 实时',
            }, {
              type: 'text',
              tone: 'muted',
              text: (() => {
                const s = rt.stats
                if (s === undefined || s.calls === undefined) return ''
                const parts = [L(zh, '调用 ', 'calls ') + String(s.calls) + L(zh, ' 次', '')]
                if (s.switches !== undefined) parts.push(L(zh, '切换 ', 'switches ') + String(s.switches) + L(zh, ' 次', ''))
                if (s.lastSuccess !== '') parts.push(L(zh, '最近成功 ', 'last ok ') + shortLabel(s.lastSuccess, 24))
                return parts.join(' · ')
              })(),
            }]
          }
        }
        // 退回：按链序
        if (enabled.length === 0) {
          return [{ type: 'callout', tone: 'warn', text: L(zh, '当前链里没有启用的档位，轮巡不会工作。', 'No enabled candidates.') }]
        }
        return [{
          type: 'text',
          text: L(zh, '**生效顺序**（从上到下依次尝试）', '**Fallback order**'),
        }, {
          type: 'table',
          columns: [
            { label: '#', align: 'start' },
            { label: L(zh, '模型', 'Model') },
            { label: L(zh, '强度', 'Effort'), align: 'end' },
          ],
          rows: enabled.slice(0, 50).map((row) => [
            String(row.index),
            row.label,
            row.effort !== '' ? row.effort : '—',
          ]),
        }, ...(enabled.length > 50
          ? [{ type: 'text', tone: 'muted', text: L(zh, '还有 ' + String(enabled.length - 50) + ' 档未列出。', '+' + String(enabled.length - 50) + ' more') }]
          : [])]
      })(),
    ]

    return { label: L(zh, '概览', 'Overview'), children }
  }

  function chainTab(zh, state, data) {
    const chain = chainsOf(state)
    const allRows = chain.rows
    const presets = presetsOf(state)
    const active = String(state?.activePreset ?? '')
    const children = []

    if (allRows.length === 0) {
      children.push({
        type: 'emptyState',
        title: L(zh, '链是空的', 'Chain is empty'),
        message: L(zh, '到「加模型」页添加一档。', 'Add a model in the Add tab.'),
        icon: 'list',
      })
      return { label: L(zh, '模型链', 'Chain'), children }
    }

    if (cfg.showModelChain) {
      children.push({
        type: 'table',
        columns: [
          { label: '#', align: 'start' },
          { label: L(zh, '模型', 'Model') },
          { label: L(zh, '强度', 'Effort'), align: 'end' },
          { label: L(zh, '状态', 'State'), align: 'end' },
        ],
        rows: allRows.slice(0, 50).map((row) => [
          String(row.index),
          row.label,
          row.effort !== '' ? row.effort : '—',
          row.enabled ? L(zh, '启用', 'on') : L(zh, '停用', 'off'),
        ]),
      })
      if (allRows.length > 50) {
        children.push({
          type: 'text',
          tone: 'muted',
          text: L(zh, '还有 ' + String(allRows.length - 50) + ' 档未列出（表格上限 50 行）。', '+' + String(allRows.length - 50) + ' more'),
        })
      }
    }

    // 档位操作：选一档再操作（替代每档展开的 accordion，省 15KB+）
    // select 的 options 上限 24（schema maxItems），链超过 24 档时必须分段
    if (allRows.length > 0) {
      const rowPages = []
      for (let start = 0; start < allRows.length; start += ROW_PAGE_SIZE) {
        rowPages.push(allRows.slice(start, start + ROW_PAGE_SIZE))
      }
      const pageNo = rowPages.length > 1
        ? Math.min(rowPages.length - 1, Math.max(0, Math.floor((Number(data?.cmdPage ?? 1) || 1) - 1)))
        : 0
      const visible = rowPages[pageNo] ?? []

      children.push({ type: 'divider' })
      children.push({ type: 'text', text: L(zh, '**档位操作**', '**Step controls**') })

      // 链超过一页：先选区间
      if (rowPages.length > 1) {
        children.push({
          type: 'select',
          label: L(zh, '区间', 'Range'),
          bind: 'data.cmdPage',
          value: { $: 'data.cmdPage' },
          options: rowPages.map((rows, i) => ({
            label: L(
              zh,
              '#' + String(rows[0].index) + '–#' + String(rows[rows.length - 1].index),
              '#' + String(rows[0].index) + '–#' + String(rows[rows.length - 1].index)
            ),
            value: String(i + 1),
          })),
          onChange: { id: 'setRowPage', args: { page: { $: 'data.cmdPage' } } },
        })
      }

      const field = rowField()
      children.push({
        type: 'select',
        label: L(zh, '选择档位', 'Pick a step'),
        bind: 'data.' + field,
        // 初值从 data 读（bind 只写回不显示，必须另给 value）
        value: { $: 'data.' + field },
        options: visible.map((row) => ({
          label: ('#' + String(row.index) + ' ' + shortLabel(row.label, 14)
            + (row.enabled ? '' : '（停用）')).slice(0, 40),
          value: String(row.index),
        })),
        // 选了档位就记到内存并刷新，让启用/停用按钮的文字跟着变
        onChange: { id: 'setRowPick', args: { row: { $: 'data.' + field } } },
      })
      // 启用/停用合并成一个按钮：按当前选中档位的状态决定文字与动作
      const picked = allRows.find((row) => String(row.index) === String(uiSel.row))
      const pickedOn = picked !== undefined ? picked.enabled : true
      children.push({
        type: 'actions',
        items: [
          {
            label: pickedOn ? L(zh, '停用', 'Disable') : L(zh, '启用', 'Enable'),
            action: { id: 'toggleRow', args: { row: { $: 'data.' + field }, on: !pickedOn } },
            style: pickedOn ? 'plain' : 'primary',
          },
          { label: '↑', action: { id: 'moveRow', args: { row: { $: 'data.' + field }, dir: 'up' } }, style: 'plain' },
          { label: '↓', action: { id: 'moveRow', args: { row: { $: 'data.' + field }, dir: 'down' } }, style: 'plain' },
          { label: L(zh, '删除', 'Del'), action: { id: 'removeRow', args: { row: { $: 'data.' + field } } }, style: 'plain' },
        ],
      })
      // 思考强度：显示当前选中档位的强度，选中后立即生效
      const eField = effortField()
      // 选项来自该模型真实支持的强度（后台查 /catalog 缓存）；
      // 当前值必须永远在选项里，否则 App 显示不出来
      const effortOpts = (() => {
        const list = []
        const seen = new Set()
        const push = (val, label) => {
          if (val === '' || seen.has(val)) return
          seen.add(val)
          list.push({ label, value: val })
        }
        push('inherit', L(zh, '跟随默认', 'default'))
        for (const eff of effortOptions) push(eff, eff)
        push('none', L(zh, '不带思考', 'none'))
        // 兜底：当前选中的值即使不在模型列表里也要能显示
        if (uiSel.effort !== '' && !seen.has(uiSel.effort)) push(uiSel.effort, uiSel.effort)
        return list.slice(0, 24)
      })()
      children.push({
        type: 'select',
        label: L(zh, '思考强度', 'Effort'),
        bind: 'data.' + eField,
        value: { $: 'data.' + eField },
        options: effortOpts,
        onChange: {
          id: 'setRowEffort',
          args: { row: { $: 'data.' + field }, level: { $: 'data.' + eField } },
        },
      })
    }


    // 存为预设：select 选已有预设（覆盖）或 textField 输入新 ID
    children.push({ type: 'divider' })
    children.push({ type: 'text', text: L(zh, '**把当前链存为预设**', '**Save chain as preset**'), style: { weight: 'bold' } })
    children.push({
      type: 'form',
      submitLabel: L(zh, '保存并切换', 'Save & switch'),
      submit: { id: 'savePreset', args: { picked: { $: 'data.presetPickSave' }, typed: { $: 'data.presetNewId' } } },
      children: [
        ...(presets.length > 0
          ? [{
              type: 'select',
              label: L(zh, '覆盖已有预设', 'Overwrite an existing preset'),
              bind: 'data.presetPickSave',
              value: { $: 'data.presetPickSave' },
              options: presets.slice(0, 20).map((preset) => ({
                label: preset.label + (preset.id === active ? L(zh, '（当前）', ' (active)') : ''),
                value: preset.id,
              })),
            }]
          : []),
        {
          type: 'textField',
          label: L(zh, '或输入新 ID', 'or type a new ID'),
          bind: 'data.presetNewId',
          required: true,
          maxLength: 40,
          placeholder: L(zh, '新预设名，例如 my-chain', 'new-preset-id'),
        },
        {
          type: 'text',
          tone: 'muted',
          text: L(zh, '填了新 ID 就用新的；留空则覆盖上面选中的预设。', 'A typed ID wins; otherwise the selected preset is overwritten.'),
        },
      ],
    })

    // 加模型：form 级联（不用 prompt —— 它需要 App 的 WS 能力协商，你的 App 没开）
    children.push({ type: 'divider' })
    children.push({ type: 'text', text: L(zh, '**往链末尾加一档**', '**Add a step**'), style: { weight: 'bold' } })

    if (!catalogState.providersLoaded) {
      children.push({
        type: 'actions',
        items: [{ label: L(zh, '加载渠道列表', 'Load providers'), action: 'reloadCatalog', style: 'primary' }],
      })
      children.push({
        type: 'text',
        tone: 'muted',
        text: catalogState.providersLoading
          ? L(zh, '正在加载…', 'Loading…')
          : L(zh, '点上面加载可用渠道', 'Tap to load providers'),
      })
    } else if (pendingAdd.provider === '') {
      // 第 1 步：选渠道
      const opts = catalogState.providers.slice(0, 24).map((item) => ({
        label: shortLabel(item.name !== item.id ? item.name : item.id, 40),
        value: item.id.slice(0, 200),
      }))
      children.push({
        type: 'form',
        submitLabel: L(zh, '下一步：选模型', 'Next: pick model'),
        submit: { id: 'addPickProvider', args: { provider: { $: 'data.addProvider' } } },
        children: [
          {
            type: 'select',
            label: L(zh, '渠道（共 ' + String(catalogState.providers.length) + ' 个）', 'Provider'),
            bind: 'data.addProvider',
            options: opts,
          },
          {
            type: 'textField',
            label: L(zh, '或手动输入 provider id', 'or type a provider id'),
            bind: 'data.addProviderManual',
            maxLength: 60,
            placeholder: L(zh, '列表里没有的渠道', 'provider not listed'),
          },
        ],
      })
      if (catalogState.providers.length > 24) {
        children.push({
          type: 'text',
          tone: 'muted',
          text: L(zh, '下拉只列前 24 个，其余请手动输入。', 'First 24 listed; type others manually.'),
        })
      }
    } else if (pendingAdd.model === '') {
      // 第 2 步：选模型
      const models = catalogState.modelsByProvider[pendingAdd.provider]
      children.push({
        type: 'keyValue',
        items: [[L(zh, '已选渠道', 'Provider'), shortLabel(pendingAdd.provider, 40)]],
      })
      if (models === undefined) {
        children.push({
          type: 'actions',
          items: [{ label: L(zh, '加载该渠道的模型', 'Load models'), action: 'loadModelsForPicked', style: 'primary' }],
        })
        if (catalogState.modelLoading[pendingAdd.provider] === true) {
          children.push({ type: 'text', tone: 'muted', text: L(zh, '正在加载模型…', 'Loading models…') })
        }
      } else if (models.length === 0) {
        children.push({ type: 'callout', tone: 'warn', text: L(zh, '该渠道没列出模型，请手动输入。', 'No models listed; type one.') })
      }
      const modelOpts = (models ?? []).slice(0, 24).map((m) => ({
        label: shortLabel(m.name !== m.id ? m.name : m.id, 40),
        value: m.id.slice(0, 200),
      }))
      children.push({
        type: 'form',
        submitLabel: L(zh, '下一步：选强度', 'Next: pick effort'),
        submit: { id: 'addPickModel', args: { picked: { $: 'data.addModelPick' }, typed: { $: 'data.addModel' } } },
        children: [
          ...(modelOpts.length > 0
            ? [{
                type: 'select',
                label: L(zh, '模型', 'Model'),
                bind: 'data.addModelPick',
                options: modelOpts,
              }]
            : []),
          {
            type: 'textField',
            label: modelOpts.length > 0
              ? L(zh, '或手动输入模型 ID', 'or type a model id')
              : L(zh, '模型 ID', 'Model ID'),
            bind: 'data.addModel',
            required: modelOpts.length === 0,
            maxLength: 120,
            placeholder: 'model-id',
          },
        ],
      })
      children.push({
        type: 'actions',
        items: [{ label: L(zh, '← 重选渠道', '← Change provider'), action: 'resetAddFlow', style: 'plain' }],
      })
    } else {
      // 第 3 步：选强度
      children.push({
        type: 'keyValue',
        items: [
          [L(zh, '渠道', 'Provider'), shortLabel(pendingAdd.provider, 30)],
          [L(zh, '模型', 'Model'), shortLabel(pendingAdd.model, 40)],
        ],
      })
      children.push({
        type: 'form',
        submitLabel: L(zh, '添加到链', 'Add to chain'),
        submit: { id: 'addConfirm', args: { level: { $: 'data.addEffort' } } },
        children: [
          {
            type: 'select',
            label: L(zh, '思考强度', 'Effort'),
            bind: 'data.addEffort',
            options: [
              { label: L(zh, '跟随默认', 'default'), value: 'inherit' },
              { label: 'low', value: 'low' },
              { label: 'medium', value: 'medium' },
              { label: 'high', value: 'high' },
              { label: 'xhigh', value: 'xhigh' },
              { label: L(zh, '不带思考', 'none'), value: 'none' },
            ],
          },
        ],
      })
      children.push({
        type: 'actions',
        items: [{ label: L(zh, '← 重选', '← Restart'), action: 'resetAddFlow', style: 'plain' }],
      })
    }
    return { label: L(zh, '模型链', 'Chain'), children }
  }


  function presetsTab(zh, state, data) {
    const presets = presetsOf(state)
    const active = String(state?.activePreset ?? '')
    const children = []

    if (presets.length === 0) {
      children.push({
        type: 'emptyState',
        title: L(zh, '还没有预设', 'No presets yet'),
        message: L(zh, '用下面的表单把当前链存成一个预设。', 'Save the current chain below.'),
        icon: 'bookmark',
      })
    } else {
      children.push({ type: 'text', text: L(zh, '**已有预设**（点一行切换）', '**Saved presets** (tap to switch)') })
      children.push({
        type: 'list',
        items: presets.slice(0, cfg.maxPresets).map((preset) => ({
          title: preset.label,
          subtitle: preset.id + ' · ' + String(preset.size) + L(zh, ' 档启用', ' enabled'),
          trailing: preset.id === active ? L(zh, '使用中', 'active') : '',
          tone: preset.id === active ? 'good' : undefined,
          action: { id: 'usePreset', args: { preset: preset.id } },
        })),
      })

      if (active !== '') {
        children.push({
          type: 'actions',
          items: [
            { label: L(zh, '退出预设（回到手动链）', 'Leave preset'), action: 'leavePreset', style: 'plain' },
          ],
        })
      }

      // 管理：每个预设一行，两个按钮（改名 / 删除）—— 比折叠区省组件
      children.push({ type: 'divider' })
      children.push({ type: 'text', text: L(zh, '**管理预设**', '**Manage presets**') })

      // 改名：点「改名」后展开输入表单（不用 prompt —— App 没协商该能力）
      if (pendingRename.preset !== '') {
        children.push({
          type: 'stack',
          style: { card: 'tinted', gap: 'S' },
          children: [
            {
              type: 'keyValue',
              items: [[L(zh, '正在改名', 'Renaming'), shortLabel(pendingRename.preset, 40)]],
            },
            {
              type: 'form',
              submitLabel: L(zh, '保存名称', 'Save name'),
              submit: { id: 'renameApply', args: { preset: pendingRename.preset, name: { $: 'data.renameName' } } },
              children: [
                {
                  type: 'textField',
                  label: L(zh, '名称', 'Name'),
                  bind: 'data.renameName',
                  value: { $: 'data.renameName' },
                  required: true,
                  maxLength: 60,
                  placeholder: L(zh, '留空则不改', 'leave empty to skip'),
                },
              ],
            },
            {
              type: 'actions',
              items: [{ label: L(zh, '取消', 'Cancel'), action: 'cancelRename', style: 'plain' }],
            },
          ],
        })
      } else {
        // 与模型链一致：先选预设，再用按钮操作（切换仍靠上面列表点行）
        const pmField = pmFieldOf()
        children.push({
          type: 'select',
          label: L(zh, '选择预设', 'Pick a preset'),
          bind: 'data.' + pmField,
          value: { $: 'data.' + pmField },
          options: presets.slice(0, 24).map((preset) => ({
            label: (preset.label + '  (' + preset.id + ')').slice(0, 40),
            value: preset.id,
          })),
          onChange: { id: 'setPresetPick', args: { preset: { $: 'data.' + pmField } } },
        })
        children.push({
          type: 'actions',
          items: [
            {
              label: L(zh, '改名', 'Rename'),
              action: { id: 'renamePrompt', args: { preset: { $: 'data.' + pmField }, label: '' } },
              style: 'plain',
            },
            {
              label: L(zh, '删除', 'Delete'),
              action: { id: 'deletePreset', args: { preset: { $: 'data.' + pmField } } },
              style: 'plain',
            },
          ],
        })
      }
      children.push({
        type: 'text',
        tone: 'muted',
        text: L(zh, '改名和删除会写状态文件，需要重启引擎才生效。', 'Restart the engine after rename/delete.'),
      })
    }


    return { label: L(zh, '预设', 'Presets'), children }
  }

  function settingsTab(zh, state, data) {
    const children = [
      { type: 'text', text: L(zh, '**版本**', '**Version**') },
      {
        type: 'keyValue',
        items: [
          [L(zh, '当前版本', 'Installed'), updateState.local],
          [L(zh, '线上版本', 'Latest'), updateState.remote ?? L(zh, '未检查', 'not checked')],
          [L(zh, '自动升级', 'Auto-upgrade'), cfg.autoUpdate ? L(zh, '开启', 'on') : L(zh, '关闭', 'off')],
          [L(zh, '检查间隔', 'Interval'), String(cfg.updateCheckHours) + L(zh, ' 小时', ' h')],
        ],
      },
    ]

    if (updateState.error !== '') {
      children.push({ type: 'callout', tone: 'warn', text: L(zh, '上次检查失败，请检查网络。', 'Last check failed.') })
    } else if (updateState.available === true) {
      children.push({
        type: 'callout',
        tone: 'info',
        text: (L(zh, '有新版本 ', 'Update available: ') + String(updateState.remote ?? '')).slice(0, 200),
      })
    }

    if (updateState.upgrading) {
      children.push({ type: 'progress', value: 1, max: 1, label: L(zh, '正在升级…', 'Upgrading…') })
    }

    children.push({
      type: 'actions',
      items: [
        updateState.available === true
          ? { label: L(zh, '立即升级', 'Upgrade now'), action: 'upgrade', style: 'primary' }
          : { label: L(zh, '检查更新', 'Check for update'), action: 'check', style: 'primary' },
      ],
    })

    children.push({
      type: 'callout',
      tone: 'info',
      text: L(zh, '想改面板自身的行为（显示行数、自动升级开关），去 设置 → 插件 → 模型轮巡面板 → 设置。', 'Panel options live under Settings → Plugins.'),
    })

    return { label: L(zh, '设置', 'Settings'), children }
  }

  function buildView(state, zh) {
    if (state === null) {
      return {
        v: 2,
        type: 'stack',
        title: L(zh, '模型轮巡', 'Model rotation'),
        children: [
          {
            type: 'emptyState',
            title: L(zh, '读不到轮巡状态', 'Rotation state not found'),
            message: L(zh, '确认已安装 dsh-model-rotation，并至少运行过一次。', 'Install dsh-model-rotation first.'),
            icon: 'warning',
          },
        ],
      }
    }

    const data = buildData(state)
    const tabs = [
      overviewTab(zh, state, data),
      chainTab(zh, state, data),
      presetsTab(zh, state, data),
      settingsTab(zh, state, data),
    ]

    return {
      v: 2,
      type: 'stack',
      title: L(zh, '模型轮巡', 'Model rotation'),
      accent: 'teal',
      data,
      children: [{ type: 'tabs', items: tabs }],
    }
  }

  // ─────────────────────────────────────────────────────────────
  //  注册
  // ─────────────────────────────────────────────────────────────

  // 通过 webServer 拿到轮巡的 /plugins/model-rotation/state 路由，直接读它的实时快照
  // （这是网页设置页用的同一份数据，含 lastAnswer）
  ctx.inject(['webServer'], (webCtx) => {
    try {
      const ws = webCtx.webServer ?? webCtx.get?.('webServer')
      diag.wsGot = ws !== undefined
      if (ws === undefined || typeof ws.register !== 'function') return

      // 服务端直接调用轮巡的 /command handler（免认证、不写会话事件）
      const postCommand = async (argv) => {
        const route = ws.exact !== undefined ? ws.exact.get('/plugins/model-rotation/command') : undefined
        if (route === undefined || typeof route.handler !== 'function') {
          return { ok: false, text: 'command route not found' }
        }
        let body = ''
        const res = {
          writeHead() {},
          setHeader() {},
          end(text) { body = String(text ?? '') },
          write(text) { body += String(text ?? '') },
        }
        // 构造一个能喂给 readJsonBody 的 req：它靠 on('data')/on('end') 收 body
        const listeners = { data: [], end: [], error: [] }
        const req = {
          method: 'POST',
          url: '/plugins/model-rotation/command',
          headers: { 'content-type': 'application/json' },
          on(event, fn) {
            if (listeners[event] !== undefined) listeners[event].push(fn)
            return req
          },
          once(event, fn) {
            if (listeners[event] !== undefined) listeners[event].push(fn)
            return req
          },
        }
        // 先把 body 塞进去，再异步触发 end
        setImmediate(() => {
          for (const fn of listeners.data) fn(Buffer.from(JSON.stringify({ argv })))
          for (const fn of listeners.end) fn()
        })
        await route.handler(req, res)
        try {
          const data = JSON.parse(body)
          return { ok: data.ok !== false, text: String(data.text ?? ''), snapshot: data }
        } catch {
          return { ok: false, text: 'bad response' }
        }
      }
      postCommandRef = postCommand
      diag.postCommand = true

      /** 某个 provider/model 支持的思考强度（轮巡 /catalog 接口，已缓存） */
      const effortsCache = new Map()
      const EFFORTS_TTL_MS = 10 * 60 * 1000
      const readEfforts = async (provider, model) => {
        if (provider === '' || model === '') return []
        const key = provider + '/' + model
        const hit = effortsCache.get(key)
        if (hit !== undefined && Date.now() - hit.at < EFFORTS_TTL_MS) return hit.list
        const route = ws.exact !== undefined ? ws.exact.get('/plugins/model-rotation/catalog') : undefined
        if (route === undefined || typeof route.handler !== 'function') return []
        let body = ''
        const res = {
          writeHead() {},
          setHeader() {},
          end(text) { body = String(text ?? '') },
          write(text) { body += String(text ?? '') },
        }
        const qs = '?provider=' + encodeURIComponent(provider) + '&model=' + encodeURIComponent(model)
        try {
          await route.handler({ method: 'GET', url: '/plugins/model-rotation/catalog' + qs, headers: {} }, res)
          const data = JSON.parse(body)
          const list = Array.isArray(data?.efforts) ? data.efforts.map((e) => String(e?.id ?? '')).filter((x) => x !== '') : []
          effortsCache.set(key, { list, at: Date.now() })
          return list
        } catch {
          effortsCache.set(key, { list: [], at: Date.now() })
          return []
        }
      }
      readEffortsRef = readEfforts

      const readState = async () => {
        // webServer 内部可能有 exact 路由表；尝试读轮巡注册的 handler
        const tables = [ws.exact, ws.prefixes].filter((t) => t !== undefined && typeof t.get === 'function')
        diag.wsTables = tables.length
        diag.exactSize = ws.exact !== undefined ? ws.exact.size : -1
        diag.prefixSize = ws.prefixes !== undefined ? ws.prefixes.size : -1
        if (ws.exact !== undefined && ws.exact.size > 0) {
          diag.exactKeys = [...ws.exact.keys()].slice(0, 20)
        }
        for (const table of tables) {
          const route = table.get('/plugins/model-rotation/state')
          diag.routeFound = route !== undefined
          if (route === undefined || typeof route.handler !== 'function') continue
          // 构造一个最小的 req/res，收集 handler 的 JSON 输出
          let body = ''
          const res = {
            writeHead() {},
            setHeader() {},
            end(text) { body = String(text ?? '') },
            write(text) { body += String(text ?? '') },
          }
          await route.handler({ method: 'GET', url: '/plugins/model-rotation/state', headers: {} }, res)
          if (body !== '') {
            try { return JSON.parse(body) } catch { return null }
          }
        }
        return null
      }

      // 定期拉一次快照，缓存给视图用
      const snapshot = { data: null, at: 0, error: '' }
      const pull = async () => {
        try {
          const data = await readState()
          if (data !== null && data.ok === true) {
            snapshot.data = data
            snapshot.at = Date.now()
            snapshot.error = ''
            diag.snap = 'ok'
            diag.snapAt = Date.now()
            // 记录快照实际包含哪些字段
            diag.snapKeys = Object.keys(data)
            diag.hasLastAnswer = data.lastAnswer !== undefined && data.lastAnswer !== null
            diag.lastAnswerKeys = data.lastAnswer !== null && data.lastAnswer !== undefined ? Object.keys(data.lastAnswer) : null
            diag.chainLen = Array.isArray(data.chain) ? data.chain.length : -1
          } else {
            snapshot.error = 'empty'
            diag.snap = 'empty'
          }
          dumpDiag()
        } catch (error) {
          snapshot.error = String(error?.message ?? error).slice(0, 60)
          diag.snap = 'error:' + snapshot.error
          dumpDiag()
        }
      }
      // 轮巡可能晚于本插件注册路由；先 6 秒后拉，失败每 3 秒重试，最多 10 次
      let attempts = 0
      pullSnapshot = pull
      const t = setTimeout(async () => {
        for (let i = 0; i < 10; i++) {
          await pull()
          if (diag.snap === 'ok') break
          await new Promise((r) => setTimeout(r, 3_000))
        }
      }, 6_000)
      t.unref?.()
      const iv = setInterval(() => { void pull() }, 25_000)
      iv.unref?.()
      panelSnapshot = snapshot
      webCtx.effect?.(() => () => { clearInterval(iv); clearTimeout(t) })
    } catch { /* webServer 拿不到就放弃，退回工具通道 */ }
  })

  ctx.inject(['dshGo'], (ctx) => {
    // 记住最近一次视图的 scope（有 sessionId 才能跑命令），定时刷新复用
    const runtimeTimer = setInterval(() => {
      if (lastScope !== null) void refreshRuntime(lastScope).catch(() => {})
    }, 30_000)
    runtimeTimer.unref?.()

    // 启动后后台加载渠道列表，再预热前几个渠道的模型（全程不阻塞 action）
    const startCatalogLoad = () => {
      const timer = setTimeout(() => {
        void loadProviders().then(() => warmModels()).catch(() => {})
      }, 3_000)
      timer.unref?.()
    }
    try { startCatalogLoad() } catch { /* 加载失败不影响面板 */ }

    const startUpdateWatch = () => {
      const intervalMs = Math.min(168, Math.max(1, Number(cfg.updateCheckHours) || 6)) * 3600 * 1000
      const first = setTimeout(() => {
        void checkOnce().catch(() => {})
        const timer = setInterval(() => { void checkOnce().catch(() => {}) }, intervalMs)
        timer.unref?.()
      }, 30_000)
      first.unref?.()
    }
    try { startUpdateWatch() } catch { /* 调度失败不影响面板 */ }

    ctx.dshGo.panel('rotation', {
      view: (scope, caps) => {
        // 记住带 sessionId 的 scope，供后台刷新用
        if (scope !== null && typeof scope === 'object' && String(scope.sessionId ?? '') !== '') {
          lastScope = scope
        }
        if (pullSnapshot !== null && panelSnapshot !== null && Date.now() - panelSnapshot.at > 10_000) {
          void pullSnapshot().catch(() => {})
        }
        return buildView(readState(), !String(caps?.locale ?? '').startsWith('en'))
      },
      data: (scope, emit) => {
        // App 的 data 只来自这里（不是 view.data），下拉初值必须从这里给
        dataEmit = emit
        emit({
          cmdPage: uiSel.page,
          cmdRow0: uiSel.row,
          cmdRow1: uiSel.row,
          cmdEffort0: uiSel.effort,
          cmdEffort1: uiSel.effort,
          presetPick0: uiSel.preset,
          presetPick1: uiSel.preset,
        })
        return () => { dataEmit = null }
      },
      actions: {
        // ── 预设 ──────────────────────────────────────────
        // 立即拉取运行态并报告结果（排查用）
        probeRuntime: async (scope, event) => {
          const zh = !String(event?.locale ?? '').startsWith('en')
          runtimeCache.fetching = false
          runtimeCache.error = ''
          await refreshRuntime(scope)
          if (runtimeCache.fetched) {
            const n = runtimeCache.parsed !== null ? runtimeCache.parsed.rows.length : 0
            return { toast: L(zh, '运行态已获取：' + String(n) + ' 档', 'runtime ok: ' + String(n)), refresh: true }
          }
          return {
            toast: L(zh, '获取失败：' + (runtimeCache.error !== '' ? runtimeCache.error : '空结果'), 'failed: ' + runtimeCache.error),
            refresh: true,
          }
        },
        // 强制重新加载渠道与模型目录
        reloadCatalog: async (scope, event) => {
          const zh = !String(event?.locale ?? '').startsWith('en')
          // 重置缓存标记，触发后台重新加载
          catalogState.providersLoaded = false
          catalogState.providersLoading = false
          catalogState.modelsByProvider = {}
          catalogState.modelLoading = {}
          catalogState.error = ''
          void loadProviders()
            .then(() => warmModels())
            .then(() => {
              const llm = ctx.llm ?? ctx.get?.('llm')
              if (llm === undefined) {
                // 拿不到 llm 时至少留痕
                catalogState.error = 'no-llm'
              }
            })
            .catch((error) => { catalogState.error = String(error?.message ?? error).slice(0, 40) })
          return {
            toast: L(zh, '正在重新加载渠道列表…', 'Reloading providers…'),
            refresh: true,
          }
        },
        // 复制当前预设 ID（视图不支持长按选择，所以给个按钮）
        copyPresetId: async (scope, event) => {
          const zh = !String(event?.locale ?? '').startsWith('en')
          const state = readState()
          const active = String(state?.activePreset ?? '')
          if (active === '') return { toast: L(zh, '当前没有使用预设，用「预设」页选一个', 'No active preset') }
          return { copy: active, toast: L(zh, '已复制：' + active, 'Copied: ' + active) }
        },
        // 没有预设时，复制当前手动链的简要说明
        copyChainLabel: async (scope, event) => {
          const zh = !String(event?.locale ?? '').startsWith('en')
          const state = readState()
          const chain = chainsOf(state)
          const enabled = chain.rows.filter((r) => r.enabled)
          if (enabled.length === 0) return { toast: L(zh, '当前链没有启用的档位', 'No enabled steps') }
          const text = enabled.map((r) => r.provider + '/' + r.model).join(' → ')
          return {
            copy: text,
            toast: L(zh, '已复制链路（' + String(enabled.length) + ' 档）', 'Copied chain'),
          }
        },
        // 记住选中的预设（让改名/删除按钮知道操作谁）
        setPresetPick: async (scope, event) => {
          const preset = String(event?.value?.preset ?? '')
          if (preset === '') return { toast: '' }
          uiSel.preset = preset
          uiSel.gen += 1
          pushSel()
          return [{ refresh: true }]
        },
        usePreset: async (scope, event) => {
          const zh = !String(event?.locale ?? '').startsWith('en')
          const preset = String(event?.value?.preset ?? '')
          if (preset === '') return { toast: L(zh, '预设无效', 'Invalid preset') }
          const r = await runCmd(scope, '/rotation preset use ' + preset)
          return effect(r, zh, L(zh, '已切到 ' + preset, 'Switched to ' + preset))
        },
        leavePreset: async (scope, event) => {
          const zh = !String(event?.locale ?? '').startsWith('en')
          const r = await runCmd(scope, '/rotation preset use chain')
          return effect(r, zh, L(zh, '已退出预设', 'Left the preset'))
        },
        savePreset: async (scope, event) => {
          const zh = !String(event?.locale ?? '').startsWith('en')
          const typed = String(event?.value?.typed ?? '').trim()
          const picked = String(event?.value?.picked ?? '').trim()
          const id = typed !== '' ? typed : picked
          if (id === '') {
            return { toast: L(zh, '填一个新 ID，或选一个已有预设', 'Type an ID or pick a preset') }
          }
          const r = await runCmd(scope, '/rotation preset save ' + id)
          return effect(r, zh, L(zh, '已存为 ' + id + ' 并切换', 'Saved as ' + id))
        },
        // 预设改名：第 1 步只标记要改哪个（form 提交），视图切换到输入表单
        renamePrompt: async (scope, event) => {
          const zh = !String(event?.locale ?? '').startsWith('en')
          const preset = String(event?.value?.preset ?? '')
          if (preset === '') return { toast: L(zh, '预设无效', 'Invalid preset') }
          pendingRename.preset = preset
          pendingRename.label = String(event?.value?.label ?? '')
          return { toast: L(zh, '请输入新名称', 'Type a new name'), refresh: true }
        },
        // 取消改名
        cancelRename: async (scope, event) => {
          const zh = !String(event?.locale ?? '').startsWith('en')
          pendingRename.preset = ''
          pendingRename.label = ''
          return { toast: L(zh, '已取消', 'Cancelled'), refresh: true }
        },
        renameApply: async (scope, event) => {
          const zh = !String(event?.locale ?? '').startsWith('en')
          const value = event?.value ?? {}
          const preset = String(value.preset ?? '') || pendingRename.preset
          const name = String(value.name ?? '').trim()
          if (preset === '') return { toast: L(zh, '预设无效', 'Invalid preset') }
          if (name === '') return { toast: L(zh, '名称不能为空', 'Name required') }
          try {
            const state = readState()
            if (state === null) return { toast: L(zh, '读不到状态', 'State not found') }
            const list = Array.isArray(state.customPresets) ? [...state.customPresets] : []
            const index = list.findIndex((item) => String(item?.id ?? '') === preset)
            if (index < 0) return { toast: L(zh, '只能改自定义预设', 'Only custom presets') }
            list[index] = { ...list[index], label: name.slice(0, 60) }
            fs.writeFileSync(STATE_FILE, JSON.stringify({ ...state, customPresets: list, updatedAt: Date.now() }, null, 2) + '\n', 'utf8')
            return { toast: L(zh, '已改名（重启引擎后生效）', 'Renamed (restart the engine)'), refresh: true }
          } catch {
            return { toast: L(zh, '改名失败', 'Rename failed') }
          }
        },
        deletePreset: async (scope, event) => {
          const zh = !String(event?.locale ?? '').startsWith('en')
          const preset = String(event?.value?.preset ?? '')
          if (preset === '') return { toast: L(zh, '预设无效', 'Invalid preset') }
          const r = await runCmd(scope, '/rotation preset delete ' + preset)
          if (r.ok) return effect(r, zh, L(zh, '已删除 ' + preset, 'Deleted ' + preset))
          if (r.code !== 'no-agent' && r.code !== 'no-command') return effect(r, zh, '')
          try {
            const state = readState()
            if (state === null) return { toast: L(zh, '读不到状态', 'State not found') }
            const list = Array.isArray(state.customPresets) ? state.customPresets : []
            const remaining = list.filter((item) => String(item?.id ?? '') !== preset)
            if (remaining.length === list.length) return { toast: L(zh, '只能删自定义预设', 'Only custom presets') }
            fs.writeFileSync(STATE_FILE, JSON.stringify({
              ...state,
              customPresets: remaining,
              activePreset: String(state.activePreset ?? '') === preset ? '' : state.activePreset,
              updatedAt: Date.now(),
            }, null, 2) + '\n', 'utf8')
            return { toast: L(zh, '已删除（重启引擎后生效）', 'Deleted (restart the engine)'), refresh: true }
          } catch {
            return { toast: L(zh, '删除失败', 'Delete failed') }
          }
        },

        // ── 链：逐档 ──────────────────────────────────────
        toggleRow: async (scope, event) => {
          // 探针：把收到的参数写到临时文件，便于排查（不影响功能）
          try {
            fs.writeFileSync('/tmp/rotation-action-probe.json', JSON.stringify({
              at: new Date().toISOString(),
              scope,
              event: { surface: event?.surface, id: event?.id, action: event?.action, value: event?.value, locale: event?.locale },
            }, null, 2))
          } catch {}
          const zh = !String(event?.locale ?? '').startsWith('en')
          const row = Number(event?.value?.row ?? 0)
          const on = event?.value?.on === true
          if (!Number.isInteger(row) || row < 1) return { toast: L(zh, '序号无效', 'Invalid index') }
          const r = await runCmd(scope, '/rotation ' + (on ? 'enable' : 'disable') + ' ' + String(row))
          const base = effect(r, zh, on ? L(zh, '已启用 #' + String(row), 'Enabled #' + String(row)) : L(zh, '已停用 #' + String(row), 'Disabled #' + String(row)))
          if (!r.ok) return base
          // 记住这一档，让合并后的按钮刷新成正确的文字
          uiSel.row = String(row)
          uiSel.gen += 1
          pushSel()
          return [{ toast: base.toast }, { refresh: true }]
        },
        moveRow: async (scope, event) => {
          const zh = !String(event?.locale ?? '').startsWith('en')
          const row = Number(event?.value?.row ?? 0)
          const dir = String(event?.value?.dir ?? '')
          if (!Number.isInteger(row) || row < 1) return { toast: L(zh, '序号无效', 'Invalid index') }
          if (dir === 'up' && row <= 1) return { toast: L(zh, '已是第一档', 'Already first') }
          if (dir !== 'up' && dir !== 'down') return { toast: L(zh, '方向无效', 'Invalid direction') }
          const r = await runCmd(scope, '/rotation ' + dir + ' ' + String(row))
          if (!r.ok) {
            return effect(r, zh, dir === 'up' ? L(zh, '已上移 #' + String(row), 'Moved up') : L(zh, '已下移 #' + String(row), 'Moved down'))
          }
          // 这一档移动后的新行号
          const newRow = dir === 'up' ? row - 1 : row + 1
          uiSel.row = String(newRow)
          // 跨页时目标页不同，必须跟过去，否则下拉里找不到这一档显示为空
          uiSel.page = String(Math.floor((newRow - 1) / ROW_PAGE_SIZE) + 1)
          const moved = chainsOf(readState()).rows.find((r) => String(r.index) === String(newRow))
          uiSel.effort = moved !== undefined && moved.effort !== '' ? moved.effort : 'inherit'
          uiSel.gen += 1
          pushSel()
          loadEffortsFor(newRow)
          return [{
            toast: dir === 'up'
              ? L(zh, '#' + String(row) + ' 上移到 #' + String(newRow), '#' + String(row) + ' → #' + String(newRow))
              : L(zh, '#' + String(row) + ' 下移到 #' + String(newRow), '#' + String(row) + ' → #' + String(newRow)),
          }, { refresh: true }]
        },
        removeRow: async (scope, event) => {
          const zh = !String(event?.locale ?? '').startsWith('en')
          const row = Number(event?.value?.row ?? 0)
          if (!Number.isInteger(row) || row < 1) return { toast: L(zh, '序号无效', 'Invalid index') }
          const r = await runCmd(scope, '/rotation remove ' + String(row))
          if (r.ok) {
            uiSel.row = ''
            uiSel.gen += 1
            pushSel()
          }
          const base = effect(r, zh, L(zh, '已删除 #' + String(row), 'Removed #' + String(row)))
          if (!r.ok) return base
          return [{ toast: base.toast }, { refresh: true }]
        },
        // 记住选中的档位（让启用/停用按钮知道该显示哪个）
        setRowPick: async (scope, event) => {
          const row = String(event?.value?.row ?? '')
          if (row === '') return { toast: '' }
          uiSel.row = row
          // 把该档当前的强度读进内存，让下拉显示它
          const hit = chainsOf(readState()).rows.find((r) => String(r.index) === row)
          uiSel.effort = hit !== undefined && hit.effort !== '' ? hit.effort : 'inherit'
          uiSel.gen += 1
          pushSel()
          loadEffortsFor(row)
          return [{ refresh: true }]
        },
        // 切换档位区间（select 上限 24 项，链更长时分段）
        setRowPage: async (scope, event) => {
          const zh = !String(event?.locale ?? '').startsWith('en')
          const page = Number(event?.value?.page ?? 0)
          if (!Number.isInteger(page) || page < 1) return { toast: L(zh, '区间无效', 'Invalid range') }
          uiSel.page = String(page)
          uiSel.row = ''
          uiSel.gen += 1
          pushSel()
          return [{ refresh: true }]
        },
        setRowEffort: async (scope, event) => {
          const zh = !String(event?.locale ?? '').startsWith('en')
          const row = Number(event?.value?.row ?? 0)
          const level = String(event?.value?.level ?? '')
          if (!Number.isInteger(row) || row < 1) return { toast: L(zh, '序号无效', 'Invalid index') }
          if (!EFFORT_VALUES.includes(level)) return { toast: L(zh, '强度无效', 'Invalid effort') }
          const r = await runCmd(scope, '/rotation effort ' + String(row) + ' ' + level)
          const base = effect(r, zh, L(zh, '#' + String(row) + ' → ' + level, '#' + String(row) + ' → ' + level))
          if (!r.ok) return base
          uiSel.row = String(row)
          uiSel.effort = level
          uiSel.gen += 1
          pushSel()
          return [{ toast: base.toast }, { refresh: true }]
        },
        // 第 1 步：选渠道（form 提交）
        addPickProvider: async (scope, event) => {
          const zh = !String(event?.locale ?? '').startsWith('en')
          const picked = String(event?.value?.provider ?? '').trim()
          const manual = String(event?.value?.providerManual ?? '').trim()
          const provider = manual !== '' ? manual : picked
          if (provider === '') {
            return { toast: L(zh, '请选一个渠道或手动输入', 'Pick or type a provider') }
          }
          pendingAdd.provider = provider
          pendingAdd.model = ''
          // 后台加载该渠道模型
          void loadModelsFor(provider).catch(() => {})
          return { toast: L(zh, '已选 ' + shortLabel(provider, 20), 'Provider set'), refresh: true }
        },
        // 第 2 步：选模型（form 提交）
        addPickModel: async (scope, event) => {
          const zh = !String(event?.locale ?? '').startsWith('en')
          const picked = String(event?.value?.picked ?? '').trim()
          const typed = String(event?.value?.typed ?? '').trim()
          // 兜底：App 没回写 bind 时，用该渠道的第一个模型（下拉默认选中的那个）
          const list = catalogState.modelsByProvider[pendingAdd.provider] ?? []
          const fallback = list.length > 0 ? String(list[0].id) : ''
          const model = typed !== '' ? typed : (picked !== '' ? picked : fallback)
          if (model === '') {
            return { toast: L(zh, '请选一个模型或手动输入', 'Pick or type a model') }
          }
          pendingAdd.model = model
          return { toast: L(zh, '已选 ' + shortLabel(model, 20), 'Model set'), refresh: true }
        },
        // 第 3 步：确认添加
        addConfirm: async (scope, event) => {
          const zh = !String(event?.locale ?? '').startsWith('en')
          const level = String(event?.value?.level ?? '').trim()
          const provider = pendingAdd.provider
          const model = pendingAdd.model
          if (provider === '' || model === '') {
            return { toast: L(zh, '流程状态丢失，请重新开始', 'State lost, restart') }
          }
          const line = '/rotation add ' + provider + '/' + model + (level !== '' && level !== 'inherit' ? ' ' + level : '')
          const r = await runCmd(scope, line)
          if (r.ok) {
            pendingAdd.provider = ''
            pendingAdd.model = ''
            return effect(r, zh, L(zh, '已添加 ' + shortLabel(model, 20), 'Added'))
          }
          return effect(r, zh, '')
        },
        // 重置加模型流程
        resetAddFlow: async (scope, event) => {
          const zh = !String(event?.locale ?? '').startsWith('en')
          pendingAdd.provider = ''
          pendingAdd.model = ''
          return { toast: L(zh, '已重置', 'Reset'), refresh: true }
        },
        // 加载当前已选渠道的模型
        loadModelsForPicked: async (scope, event) => {
          const zh = !String(event?.locale ?? '').startsWith('en')
          const provider = pendingAdd.provider
          if (provider === '') return { toast: L(zh, '还没选渠道', 'No provider') }
          void loadModelsFor(provider).catch(() => {})
          return { toast: L(zh, '正在加载模型…再点一次查看', 'Loading… tap again'), refresh: true }
        },

        // ── 排序 ──────────────────────────────────────────
        sortAuto: async (scope, event) => {
          const zh = !String(event?.locale ?? '').startsWith('en')
          const r = await runCmd(scope, '/rotation sort auto')
          return effect(r, zh, L(zh, '已切到自动排序', 'Switched to auto'))
        },
        sortManual: async (scope, event) => {
          const zh = !String(event?.locale ?? '').startsWith('en')
          const r = await runCmd(scope, '/rotation sort manual')
          return effect(r, zh, L(zh, '已切到手动排序', 'Switched to manual'))
        },

        // ── 更新 ──────────────────────────────────────────
        upgrade: async (scope, event) => {
          const zh = !String(event?.locale ?? '').startsWith('en')
          if (updateState.upgrading) return { toast: L(zh, '正在升级中…', 'Upgrading…') }
          const remote = await fetchRemoteVersion()
          updateState.checked = true
          updateState.remote = remote
          updateState.error = remote === null ? 'network' : ''
          if (remote === null) return { toast: L(zh, '检查更新失败', 'Check failed') }
          updateState.available = updateAvailable(LOCAL_VERSION, remote)
          if (!updateState.available) {
            return { toast: L(zh, '已是最新 ' + LOCAL_VERSION, 'Up to date: ' + LOCAL_VERSION), refresh: true }
          }
          updateState.upgrading = true
          const result = await runUpgrade({ profileName: 'web' })
          updateState.upgrading = false
          if (result.ok) {
            return { toast: L(zh, '已升级到 ' + remote + '，重启引擎后生效', 'Upgraded; restart the engine'), refresh: true }
          }
          return { toast: (L(zh, '升级失败：', 'Failed: ') + String(result.output ?? '').slice(0, 40)) }
        },
        check: async (scope, event) => {
          const zh = !String(event?.locale ?? '').startsWith('en')
          const remote = await fetchRemoteVersion()
          updateState.checked = true
          updateState.remote = remote
          updateState.error = remote === null ? 'network' : ''
          if (remote === null) return { toast: L(zh, '检查失败', 'Check failed') }
          updateState.available = updateAvailable(LOCAL_VERSION, remote)
          return {
            toast: updateState.available
              ? L(zh, '有新版本 ' + remote, 'Update available: ' + remote)
              : L(zh, '已是最新 ' + LOCAL_VERSION, 'Up to date'),
            refresh: true,
          }
        },
      },
    })
  })
}
