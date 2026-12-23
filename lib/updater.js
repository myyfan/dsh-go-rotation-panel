// 版本检查与自动升级。
// 这个插件发布在 GitHub（不是 npm），所以用 GitHub API 取最新提交与版本号。
import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export const REPO_OWNER = 'myyfan'
export const REPO_NAME = 'dsh-go-rotation-panel'
export const REPO_BRANCH = 'main'

/** 网络请求超时：慢网下宁可不报更新，也不让面板卡住。 */
const TIMEOUT_MS = 8000

/** 读本地 package.json 的版本，读不到返回空串。 */
export function readLocalVersion(pkgDir) {
  try {
    const raw = fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8')
    const version = JSON.parse(raw)?.version
    return typeof version === 'string' ? version.trim() : ''
  } catch {
    return ''
  }
}

/** 取上游 package.json 的版本号；失败返回 null（不猜、不编）。 */
export async function fetchRemoteVersion() {
  const url = `https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/contents/package.json?ref=${REPO_BRANCH}`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
  try {
    const res = await fetch(url, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'dsh-go-rotation-panel',
      },
      signal: controller.signal,
    })
    if (!res.ok) return null
    const payload = await res.json()
    const encoded = payload?.content
    if (typeof encoded !== 'string' || encoded === '') return null
    const decoded = Buffer.from(encoded, 'base64').toString('utf8')
    const version = JSON.parse(decoded)?.version
    return typeof version === 'string' && version.trim() !== '' ? version.trim() : null
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

/** 三段式版本比较：a>b 返回 1，a<b 返回 -1，相等返回 0；无法解析返回 null。 */
export function compareVersions(a, b) {
  const parse = (value) => {
    const m = String(value ?? '').trim().match(/^(\d+)\.(\d+)\.(\d+)/)
    return m === null ? null : [Number(m[1]), Number(m[2]), Number(m[3])]
  }
  const left = parse(a)
  const right = parse(b)
  if (left === null || right === null) return null
  for (let i = 0; i < 3; i += 1) {
    if (left[i] > right[i]) return 1
    if (left[i] < right[i]) return -1
  }
  return 0
}

/** 是否有可用更新：只有能确定「远程更高」才为 true。 */
export function updateAvailable(localVersion, remoteVersion) {
  const cmp = compareVersions(localVersion, remoteVersion)
  return cmp !== null && cmp < 0
}

/**
 * 执行升级：走 dsh CLI 的 plugin add（和手动安装同一条路径，不另写安装器）。
 * 成功与否如实返回，不静默。
 */
export async function runUpgrade({ profileName = 'web', profileDir } = {}) {
  const spec = `github:${REPO_OWNER}/${REPO_NAME}`
  const args = ['plugin', '--profile', profileName, 'add', spec]
  try {
    const { stdout, stderr } = await execFileAsync('dsh', args, {
      cwd: profileDir,
      timeout: 300_000,
      maxBuffer: 8 * 1024 * 1024,
    })
    return { ok: true, output: String(stdout ?? '') + String(stderr ?? '') }
  } catch (error) {
    const message = String(error?.stderr ?? '') || String(error?.message ?? error)
    return { ok: false, output: message.slice(0, 800) }
  }
}
