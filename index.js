/**
 * 会话文件夹（dsh-session-folders-sync）—— 宿主半区。
 *
 * 规则：
 *   - 每个会话在它自己的工作目录下拥有一个与【会话名称】一致的独立文件夹；
 *   - 会话创建时立即用默认名（新会话）建文件夹，标题变化时同步改名；
 *   - 手动改名重名或名称不符合 Windows 文件夹命名规范时，提示修改并回退；
 *   - fork 出来的会话新建独立文件夹，会话名自动追加 _2、_3…；
 *   - 归档时文件夹名加前缀「已归档_」，取消归档时去掉前缀；若与活跃会话重名，
 *     会话名与文件夹名都自动追加 _2、_3…；
 *   - 改名失败后台重试 3 次，仍失败则提示；
 *   - 每次打开 DSH 扫描一次会话与文件夹的差异，汇总后提示是否同步（会话名为准）；
 *   - 创造模式（预设 cordis）的会话文件夹位于 <工作目录>\DIY_plugins\，
 *     中间产物目录镜像到 <工作目录>\DIY_plugins_tmp\；
 *   - 所有规则都写在本插件目录下的 config.json 里，不读取 AGENTS.md。
 *
 * 规范（Windows）：
 *   - 任务要求仅对本插件管理、且存在 cwd 的顶层会话生效（subagent 子会话不建文件夹）；
 *   - 会话 ID ↔ 文件夹路径的映射存放在 $DSH_HOME/session-folders/mapping.json（插件自己的数据）。
 *   - 本文件不 import 任何 @deepseek-ai/* 包，只用 Node 内置模块，避免宿主侧解析失败。
 */
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { mkdir, rename as renameAsync } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'session-folders'
export const VERSION_INFO = '0.1.0'

const IS_WIN = process.platform === 'win32'
const PACKAGE_DIR = path.dirname(fileURLToPath(import.meta.url))

/** 默认规则；正式规则以插件目录下的 config.json 为准，这里只是兜底。 */
const DEFAULT_CONFIG = {
  archivePrefix: '已归档_',
  suffixStart: 2,
  defaultSessionName: '新会话',
  creatorPreset: 'cordis',
  creatorCodeDirectory: 'DIY_plugins',
  creatorTempDirectory: 'DIY_plugins_tmp',
  storageDirectory: 'session-folders',
  startupSync: true,
  renameRetries: 3,
  renameRetryDelayMs: 300,
}

const ROUTE_PATH = '/session-folders'
const BODY_LIMIT = 64 * 1024
const WIN_RESERVED = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/

function loadConfig(rawConfig, log) {
  let fileConfig = {}
  try {
    const file = path.join(PACKAGE_DIR, 'config.json')
    fileConfig = JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    if (error && error.code !== 'ENOENT') {
      log?.warn?.('[session-folders] 读取 config.json 失败，使用默认规则：', errText(error))
    }
  }
  const merged = { ...DEFAULT_CONFIG, ...fileConfig }
  if (rawConfig && typeof rawConfig === 'object') Object.assign(merged, rawConfig)
  // 数值兜底
  const start = Number(merged.suffixStart)
  merged.suffixStart = Number.isInteger(start) && start >= 1 ? start : 2
  const retries = Number(merged.renameRetries)
  merged.renameRetries = Number.isInteger(retries) && retries >= 0 ? retries : 3
  const delay = Number(merged.renameRetryDelayMs)
  merged.renameRetryDelayMs = Number.isFinite(delay) && delay >= 0 ? delay : 300
  if (typeof merged.archivePrefix !== 'string') merged.archivePrefix = '已归档_'
  if (typeof merged.defaultSessionName !== 'string' || merged.defaultSessionName === '') {
    merged.defaultSessionName = '新会话'
  }
  if (typeof merged.creatorPreset !== 'string' || merged.creatorPreset === '') {
    merged.creatorPreset = 'cordis'
  }
  if (typeof merged.creatorCodeDirectory !== 'string' || merged.creatorCodeDirectory === '') {
    merged.creatorCodeDirectory = 'DIY_plugins'
  }
  if (typeof merged.creatorTempDirectory !== 'string' || merged.creatorTempDirectory === '') {
    merged.creatorTempDirectory = 'DIY_plugins_tmp'
  }
  if (typeof merged.storageDirectory !== 'string' || merged.storageDirectory === '') {
    merged.storageDirectory = 'session-folders'
  }
  return merged
}

function makeLogger(ctx) {
  try {
    const logger = typeof ctx.logger === 'function' ? ctx.logger('session-folders') : undefined
    if (logger && typeof logger.info === 'function') return logger
  } catch {
    /* 日志能力不该影响插件 */
  }
  return console
}

function errText(error) {
  return error instanceof Error ? error.message : String(error)
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function dshHome() {
  return process.env.DSH_HOME || path.join(homedir(), '.dsh')
}

function pathKey(value) {
  if (typeof value !== 'string' || value === '') return ''
  const resolved = path.resolve(value)
  return IS_WIN ? resolved.toLowerCase() : resolved
}

function samePath(a, b) {
  if (!a || !b) return false
  return pathKey(a) === pathKey(b)
}

function isDirectory(value) {
  try {
    return statSync(value).isDirectory()
  } catch {
    return false
  }
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * 校验会话名称是否符合 Windows 文件夹命名规范。
 * @returns 失败原因（中文，附在会话名之后）；合法返回 null。
 */
export function validateFolderTitle(value) {
  if (typeof value !== 'string') return '不是有效的文本'
  if (value.length === 0) return '为空'
  if (value.trim().length === 0) return '只包含空白字符'
  if (value === '.' || value === '..') return '是保留的相对路径名'
  if (/[\u0000-\u001F<>:"/\\|?*]/.test(value)) {
    return '不符合 Windows 文件夹命名规范（含非法字符 < > : " / \\ | ? * 或控制字符）'
  }
  if (/[. ]$/.test(value)) return '不符合 Windows 文件夹命名规范（不能以空格或句点结尾）'
  const dot = value.indexOf('.')
  const base = (dot === -1 ? value : value.slice(0, dot)).toUpperCase()
  if (WIN_RESERVED.test(base)) return '不符合 Windows 文件夹命名规范（使用了系统保留名）'
  if (value.length > 255) return '超过 255 个字符，不符合 Windows 文件夹命名规范'
  return null
}

/** 与 DSH 客户端 fork 自动编号完全一致：无编号时追加 " (1)"，已有编号时递增。 */
export function incrementedForkTitle(title) {
  const ascii = /^(.*?)\((\d+)\)$/u.exec(title)
  if (ascii && ascii[1] !== undefined && ascii[2] !== undefined) {
    return `${ascii[1]}(${BigInt(ascii[2]) + 1n})`
  }
  const full = /^(.*?)（(\d+)）$/u.exec(title)
  if (full && full[1] !== undefined && full[2] !== undefined) {
    return `${full[1]}（${BigInt(full[2]) + 1n}）`
  }
  return `${title} (1)`
}

function isEligibleHeader(header) {
  if (!header || typeof header.cwd !== 'string' || header.cwd === '') return false
  if (header.origin === 'subagent') return false
  if (typeof header.delegationDepth === 'number' && header.delegationDepth > 0) return false
  return true
}

function isForkLikeHeader(header) {
  if (!header || header.isSeeded !== true) return false
  if (header.origin === 'subagent' || header.origin === 'rewind') return false
  return true
}

function lastTitleEvent(session) {
  let events
  try {
    events = session.snapshotEvents()
  } catch {
    return undefined
  }
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i]
    if (event && event.type === 'session/title') return event
  }
  return undefined
}

function createQueue() {
  let tail = Promise.resolve()
  return {
    push(task) {
      const run = tail.then(() => task(), () => task())
      tail = run.then(() => undefined, () => undefined)
      return run
    },
  }
}

export class SessionFolders {
  constructor(ctx, config, log, startedAt) {
    this.ctx = ctx
    this.config = config
    this.log = log
    this.startedAt = startedAt
    this.tmpSeq = 0
    this.tmpCounter = 0
    this.dataFile = path.join(dshHome(), config.storageDirectory, 'mapping.json')
    this.data = this.loadData()
    this.queue = createQueue()
    this.notices = []
    this.noticeSeq = 0
    this.pendingSync = null
    this.syncDecision = 'none'
    this.syncSeq = 0
    this.archived = new Set()
    this.internalRenames = new Map()
    this.forkPending = new Map()
    this.disposed = false
    this.ready = false
    try {
      this.archived = new Set([...ctx.workspaceRegistry.archivedSessionIds].map(String))
    } catch (error) {
      this.log.warn?.('[session-folders] 读取归档集合失败：', errText(error))
    }
  }

  /* ------------------------------ 持久化映射 ------------------------------ */

  loadData() {
    try {
      const parsed = JSON.parse(readFileSync(this.dataFile, 'utf8'))
      if (parsed && typeof parsed === 'object' && parsed.sessions && typeof parsed.sessions === 'object') {
        return { version: 1, sessions: parsed.sessions }
      }
    } catch (error) {
      if (!error || error.code !== 'ENOENT') {
        this.log.warn?.('[session-folders] 读取映射文件失败，重新开始：', errText(error))
      }
    }
    return { version: 1, sessions: {} }
  }

  saveData() {
    try {
      mkdirSync(path.dirname(this.dataFile), { recursive: true })
      const tmp = `${this.dataFile}.${process.pid}.${++this.tmpSeq}.tmp`
      writeFileSync(tmp, `${JSON.stringify(this.data, null, 2)}\n`, 'utf8')
      renameSync(tmp, this.dataFile)
    } catch (error) {
      this.log.warn?.('[session-folders] 保存映射文件失败：', errText(error))
    }
  }

  /* ------------------------------ 基础工具 ------------------------------ */

  enqueue(label, task) {
    return this.queue.push(async () => {
      if (this.disposed) return undefined
      try {
        return await task()
      } catch (error) {
        this.log.warn?.(`[session-folders] ${label}失败：`, errText(error))
        return undefined
      }
    })
  }

  addNotice(level, text) {
    this.noticeSeq += 1
    this.notices.push({ seq: this.noticeSeq, level, text, time: Date.now() })
    if (this.notices.length > 200) this.notices.splice(0, this.notices.length - 200)
  }

  truncateNotices(seq) {
    this.notices = this.notices.filter(item => item.seq > seq)
  }

  isArchived(sessionId) {
    return this.archived.has(String(sessionId))
  }

  isCreator(header) {
    if (header && typeof header.agentPreset === 'string') {
      return header.agentPreset === this.config.creatorPreset
    }
    try {
      const live = this.ctx.sessions.get(header.id)
      if (live) {
        const presets = this.ctx.get('agentPresets')
        const preset = presets?.presetForSession?.(live)
        if (typeof preset === 'string') return preset === this.config.creatorPreset
      }
    } catch {
      /* 忽略 */
    }
    return false
  }

  baseDirs(header) {
    const cwd = path.resolve(header.cwd)
    const creator = this.isCreator(header)
    return {
      cwd,
      creator,
      primaryBase: creator ? path.join(cwd, this.config.creatorCodeDirectory) : cwd,
      tmpBase: creator ? path.join(cwd, this.config.creatorTempDirectory) : null,
    }
  }

  leafFor(title, archived) {
    return archived ? `${this.config.archivePrefix}${title}` : title
  }

  titleError(title) {
    const reason = validateFolderTitle(title)
    if (reason) return reason
    const leaf = this.leafFor(title, false)
    if (leaf.length > 255) return '超过 255 个字符，不符合 Windows 文件夹命名规范'
    return null
  }

  pathOwnedByOther(target, selfId) {
    const key = pathKey(target)
    if (!key) return null
    for (const [id, record] of Object.entries(this.data.sessions)) {
      if (id === selfId || !record || typeof record !== 'object') continue
      if (record.folderPath && pathKey(record.folderPath) === key) return id
      if (record.tmpPath && pathKey(record.tmpPath) === key) return id
    }
    return null
  }

  async observationOf(sessionId) {
    const res = await this.ctx.sessionQuery.readTitleSnapshot(sessionId)
    return {
      id: String(res.session.id),
      header: res.session,
      title: res.title?.title,
    }
  }

  async listAllObservations() {
    const records = await this.ctx.sessionQuery.listSessions()
    const headers = []
    for (const record of records) {
      if (record && record.header && isEligibleHeader(record.header)) headers.push(record.header)
    }
    if (headers.length === 0) return []
    const ids = headers.map(header => header.id)
    const results = await this.ctx.sessionQuery.readTitleSnapshots(ids)
    const out = []
    for (const result of results) {
      if (!result || result.status !== 'fulfilled') {
        if (result && result.status === 'rejected') {
          this.log.warn?.(`[session-folders] 读取会话 ${String(result.sessionId)} 标题失败：`, errText(result.reason))
        }
        continue
      }
      const header = result.value.session
      if (!isEligibleHeader(header)) continue
      out.push({
        id: String(header.id),
        header,
        title: result.value.title?.title,
      })
    }
    return out
  }

  /**
   * 判断某个名称是否可用作该会话的「已接受」名称：
   * 1) 名称本身符合 Windows 命名规范；
   * 2) 同工作目录内没有其他活跃会话使用同名（不区分大小写）；
   * 3) 目标文件夹（含创造模式的 tmp 镜像）不存在、也未被其他会话的映射占用。
   * 手动创建的文件夹也算占用（冲突）。
   */
  async checkTitleAvailability(title, sessionId, header, archived) {
    const reason = this.titleError(title)
    if (reason) {
      return { ok: false, kind: 'invalid', message: `会话名「${title}」${reason}，请修改会话名称。` }
    }
    const leaf = this.leafFor(title, archived)
    if (leaf.length > 255) {
      return { ok: false, kind: 'invalid', message: `会话名「${title}」加上归档前缀后超过 255 个字符，不符合 Windows 文件夹命名规范，请修改会话名称。` }
    }
    const dirs = this.baseDirs(header)
    const primaryPath = path.join(dirs.primaryBase, leaf)
    const tmpPath = dirs.tmpBase ? path.join(dirs.tmpBase, leaf) : null
    const rec = this.data.sessions[sessionId]

    if (!archived) {
      let all = []
      try {
        all = await this.listAllObservations()
      } catch (error) {
        this.log.warn?.('[session-folders] 读取会话列表用于重名检查失败：', errText(error))
      }
      const needle = title.toLowerCase()
      for (const other of all) {
        if (other.id === sessionId) continue
        if (this.isArchived(other.id)) continue
        if (pathKey(other.header.cwd) !== pathKey(dirs.cwd)) continue
        if (other.title !== undefined && other.title.toLowerCase() === needle) {
          return { ok: false, kind: 'duplicate', message: `会话名「${title}」已被其他会话占用，请修改会话名称。` }
        }
      }
    }

    const sameAsCurrentPrimary = !!(rec && rec.folderPath && samePath(rec.folderPath, primaryPath))
    if (!sameAsCurrentPrimary) {
      if (existsSync(primaryPath)) {
        return { ok: false, kind: 'conflict', message: `会话名「${title}」对应的文件夹已存在（${primaryPath}），且不属于本会话，请修改会话名称。` }
      }
      if (this.pathOwnedByOther(primaryPath, sessionId)) {
        return { ok: false, kind: 'conflict', message: `会话名「${title}」对应的文件夹已被其他会话占用（${primaryPath}），请修改会话名称。` }
      }
    }
    if (tmpPath) {
      const sameAsCurrentTmp = !!(rec && rec.tmpPath && samePath(rec.tmpPath, tmpPath))
      if (!sameAsCurrentTmp) {
        if (existsSync(tmpPath)) {
          return { ok: false, kind: 'conflict', message: `会话名「${title}」对应的临时镜像文件夹已存在（${tmpPath}），且不属于本会话，请修改会话名称。` }
        }
        if (this.pathOwnedByOther(tmpPath, sessionId)) {
          return { ok: false, kind: 'conflict', message: `会话名「${title}」对应的临时镜像文件夹已被其他会话占用（${tmpPath}），请修改会话名称。` }
        }
      }
    }
    return { ok: true, primaryPath, tmpPath, leaf }
  }

  /** 在 base 后追加 _2、_3…，找到第一个可用的名称。 */
  async findUniqueTitle(base, sessionId, header, archived) {
    let safeBase = base
    if (validateFolderTitle(safeBase)) safeBase = this.config.defaultSessionName
    const start = this.config.suffixStart
    for (let n = start; n < start + 10000; n += 1) {
      const candidate = `${safeBase}_${n}`
      const check = await this.checkTitleAvailability(candidate, sessionId, header, archived)
      if (check.ok) return { title: candidate, ...check }
      if (check.kind === 'invalid') return null
    }
    return null
  }

  /** 为尚未有标题的新会话挑一个不冲突的默认文件夹名（新会话、新会话_2…）。 */
  async findUniquePlaceholder(header, archived, sessionId) {
    const names = [this.config.defaultSessionName]
    const start = this.config.suffixStart
    for (let n = start; n < start + 1000; n += 1) {
      names.push(`${this.config.defaultSessionName}_${n}`)
    }
    for (const name of names) {
      const check = await this.checkTitleAvailability(name, sessionId, header, archived)
      if (check.ok) return { title: name, ...check }
      if (check.kind === 'invalid') return null
    }
    return null
  }

  /* ------------------------------ 文件夹操作 ------------------------------ */

  async renameWithCaseSupport(from, to) {
    if (IS_WIN && samePath(from, to) && from !== to) {
      const mid = `${from}.__renaming_${process.pid}_${Date.now()}_${++this.tmpCounter}`
      await renameAsync(from, mid)
      try {
        await renameAsync(mid, to)
      } catch (error) {
        try {
          await renameAsync(mid, from)
        } catch {
          /* 尽力恢复 */
        }
        throw error
      }
      return
    }
    await renameAsync(from, to)
  }

  /**
   * 把文件夹从 from 挪到 to；from 缺失时在 to 创建。改名失败按配置后台重试；
   * 重试完仍失败则添加提示并返回失败。
   */
  async moveOrCreateFolder(from, to, meta) {
    const label = meta?.label || '文件夹'
    const target = to
    const source = from || ''
    if (!target) return { ok: false }
    try {
      if (source && samePath(source, target)) {
        if (existsSync(target)) {
          if (source !== target) {
            await this.renameWithCaseSupport(source, target)
          }
          return { ok: true, path: target }
        }
        await mkdir(target, { recursive: true })
        return { ok: true, path: target }
      }
      if (source && existsSync(source)) {
        if (existsSync(target)) {
          this.addNotice('error', `${label}改名冲突：目标已存在 ${target}，未覆盖。`)
          return { ok: false }
        }
        await mkdir(path.dirname(target), { recursive: true })
        const retries = this.config.renameRetries
        let lastError
        for (let attempt = 0; attempt <= retries; attempt += 1) {
          try {
            await this.renameWithCaseSupport(source, target)
            return { ok: true, path: target }
          } catch (error) {
            lastError = error
            if (attempt < retries) {
              this.log?.warn?.(
                `[session-folders] ${label}改名失败，${attempt + 1}/${retries} 次重试前等待：`,
                errText(error),
              )
              await sleep(this.config.renameRetryDelayMs * (attempt + 1))
            }
          }
        }
        this.addNotice(
          'error',
          `${label}改名失败（已重试 ${retries} 次）：${source} → ${target}。${lastError ? errText(lastError) : ''}`,
        )
        return { ok: false }
      }
      // 源不存在：直接创建目标
      if (existsSync(target)) {
        this.addNotice('error', `${label}创建冲突：目标已存在 ${target}。`)
        return { ok: false }
      }
      await mkdir(target, { recursive: true })
      return { ok: true, path: target }
    } catch (error) {
      this.addNotice('error', `${label}操作失败：${target}。${errText(error)}`)
      return { ok: false }
    }
  }

  /** 把该会话的主文件夹与（创造模式的）tmp 镜像移到目标路径，并落盘映射。 */
  async applyFolderTargets(sessionId, header, title, archived, primaryPath, tmpPath) {
    const dirs = this.baseDirs(header)
    if (!isDirectory(dirs.cwd)) {
      this.addNotice('warn', `工作目录不存在或不是文件夹：${dirs.cwd}，会话「${title}」的文件夹未处理。`)
      return false
    }
    const rec = this.data.sessions[sessionId] || {
      folderPath: '',
      tmpPath: null,
      title,
      archived,
      mode: dirs.creator ? 'creator' : 'standard',
      cwd: dirs.cwd,
      updatedAt: 0,
    }
    const primaryResult = await this.moveOrCreateFolder(rec.folderPath || '', primaryPath, {
      label: '会话文件夹',
      sessionTitle: title,
    })
    if (!primaryResult.ok) {
      this.data.sessions[sessionId] = {
        ...rec,
        mode: dirs.creator ? 'creator' : 'standard',
        cwd: dirs.cwd,
      }
      this.saveData()
      return false
    }
    rec.folderPath = primaryResult.path
    let tmpOk = true
    if (dirs.creator && tmpPath) {
      const tmpResult = await this.moveOrCreateFolder(rec.tmpPath || '', tmpPath, {
        label: '临时镜像文件夹',
        sessionTitle: title,
      })
      if (tmpResult.ok) rec.tmpPath = tmpResult.path
      else tmpOk = false
    }
    rec.title = title
    rec.archived = archived
    rec.mode = dirs.creator ? 'creator' : 'standard'
    rec.cwd = dirs.cwd
    rec.updatedAt = Date.now()
    this.data.sessions[sessionId] = rec
    this.saveData()
    return tmpOk
  }

  /** 校验名称后把文件夹同步到「名称 + 归档状态」对应的路径。 */
  async syncFolderFor(sessionId, header, title, archived, prechecked) {
    const check = prechecked || (await this.checkTitleAvailability(title, sessionId, header, archived))
    if (!check.ok) {
      this.addNotice(check.kind === 'invalid' ? 'warn' : 'error', check.message)
      return false
    }
    return this.applyFolderTargets(sessionId, header, title, archived, check.primaryPath, check.tmpPath)
  }

  /* ------------------------------ 会话重命名标记 ------------------------------ */

  markInternal(sessionId, title) {
    const list = this.internalRenames.get(sessionId) || []
    list.push(title)
    this.internalRenames.set(sessionId, list)
  }

  unmarkInternal(sessionId, title) {
    const list = this.internalRenames.get(sessionId)
    if (!list) return
    const index = list.indexOf(title)
    if (index !== -1) list.splice(index, 1)
    if (list.length === 0) this.internalRenames.delete(sessionId)
  }

  consumeInternal(sessionId, title) {
    const list = this.internalRenames.get(sessionId)
    if (!list || list.length === 0) return false
    const index = list.indexOf(title)
    if (index === -1) return false
    list.splice(index, 1)
    if (list.length === 0) this.internalRenames.delete(sessionId)
    return true
  }

  async renameSessionTitle(sessionId, title) {
    this.markInternal(sessionId, title)
    try {
      const live = this.ctx.sessions.get(sessionId)
      if (live) {
        this.ctx.sessionTitle.rename(live, title)
      } else {
        const controller = this.ctx.get('sessionController')
        if (!controller || typeof controller.rename !== 'function') {
          throw new Error('没有可用的会话重命名服务')
        }
        await controller.rename({ sessionId, title })
      }
    } catch (error) {
      this.unmarkInternal(sessionId, title)
      throw error
    }
  }

  async renameSessionTitleWithRetry(sessionId, title) {
    let lastError
    for (let attempt = 0; attempt <= this.config.renameRetries; attempt += 1) {
      try {
        await this.renameSessionTitle(sessionId, title)
        return
      } catch (error) {
        lastError = error
        if (attempt < this.config.renameRetries) await sleep(80 * (attempt + 1))
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError))
  }

  /* ------------------------------ 标题回退 ------------------------------ */

  revertTitle(session, event, sessionId) {
    const events = session.snapshotEvents()
    let previous = null
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const item = events[i]
      if (!item || item.type !== 'session/title') continue
      if (item.seq < event.seq) {
        previous = item
        break
      }
    }
    const rec = this.data.sessions[sessionId]
    let data
    if (previous) {
      data = {
        title: previous.data.title,
        messageSeqs: previous.data.messageSeqs,
        source: previous.data.source,
      }
    } else {
      const recordTitle = rec && typeof rec.title === 'string' ? rec.title : ''
      const fallback = recordTitle && !validateFolderTitle(recordTitle)
        ? recordTitle
        : this.config.defaultSessionName
      data = { title: fallback, messageSeqs: [], source: { kind: 'fallback' } }
    }
    if (data.title === event.data?.title) return
    this.markInternal(sessionId, data.title)
    try {
      session.append('session/title', data)
    } catch (error) {
      this.unmarkInternal(sessionId, data.title)
      this.addNotice('error', `会话名回退失败：${errText(error)}`)
    }
  }

  /* ------------------------------ 事件入口 ------------------------------ */

  attach() {
    this.ready = true
    this.ctx.on('session/created', session => this.onSessionCreated(session))
    this.ctx.on('session/event', (session, event) => this.onSessionEvent(session, event))
    this.ctx.on('domain/changed', change => this.onDomainChanged(change))
    this.enqueue('启动扫描', () => this.startupScan())
  }

  dispose() {
    this.disposed = true
    this.ready = false
  }

  onSessionCreated(session) {
    try {
      const header = session.header
      if (!isEligibleHeader(header)) return
      const id = String(session.id)
      const isNew = header.createdAt >= this.startedAt
      const titleEvent = lastTitleEvent(session)
      const inheritedTitle = titleEvent?.data?.title
      const fork = isForkLikeHeader(header)
      if (fork && isNew) {
        let base = inheritedTitle
        if (typeof base !== 'string' || validateFolderTitle(base)) base = this.config.defaultSessionName
        this.forkPending.set(id, {
          base,
          clientNext: incrementedForkTitle(base),
          expiresAt: Date.now() + 15000,
        })
      }
      this.enqueue('处理会话创建', () => this.processSessionCreated(id, isNew, inheritedTitle, fork))
    } catch (error) {
      this.log.warn?.('[session-folders] session/created 分发失败：', errText(error))
    }
  }

  onSessionEvent(session, event) {
    try {
      if (!event || event.type !== 'session/title') return
      const sessionId = String(session.id)
      const title = event.data?.title
      const sourceKind = event.data?.source?.kind
      const seq = event.seq
      const internal = this.consumeInternal(sessionId, title)
      const fp = this.forkPending.get(sessionId)
      let forkClient = false
      if (!internal && sourceKind === 'user' && fp) {
        if (Date.now() <= fp.expiresAt && title === fp.clientNext) forkClient = true
      }
      this.enqueue('处理标题变化', () => this.processTitleEvent({
        sessionId,
        title,
        sourceKind,
        seq,
        internal,
        forkClient,
      }))
    } catch (error) {
      this.log.warn?.('[session-folders] session/event 分发失败：', errText(error))
    }
  }

  onDomainChanged(change) {
    try {
      if (!change || change.domain !== 'workspace') return
      if (change.table !== '' || change.key !== '') return
      if (change.operation !== 'put') return
      const value = change.value
      if (!value || !Array.isArray(value.archivedSessionIds)) return
      const next = new Set(value.archivedSessionIds.map(String))
      const added = []
      const removed = []
      for (const id of next) if (!this.archived.has(id)) added.push(id)
      for (const id of this.archived) if (!next.has(id)) removed.push(id)
      this.archived = next
      for (const id of added) this.enqueue('归档处理', () => this.processArchived(id))
      for (const id of removed) this.enqueue('取消归档处理', () => this.processUnarchived(id))
    } catch (error) {
      this.log.warn?.('[session-folders] domain/changed 分发失败：', errText(error))
    }
  }

  /* ------------------------------ 会话创建 ------------------------------ */

  async processSessionCreated(sessionId, isNew, inheritedTitle, fork) {
    const session = this.ctx.sessions.get(sessionId)
    if (!session) return
    const header = session.header
    if (!isEligibleHeader(header)) return
    const archived = this.isArchived(sessionId)
    const rec = this.data.sessions[sessionId]
    const titleEvent = lastTitleEvent(session)
    const actualTitle = titleEvent?.data?.title

    if (!isNew) {
      if (!rec) return // 历史会话交给启动同步提示处理
      // 启动差异尚未确认（或用户已选择暂不处理）时，不擅自改动历史会话文件夹。
      if (this.syncDecision === 'pending' || this.syncDecision === 'declined') return
      const title = actualTitle !== undefined
        ? actualTitle
        : (typeof rec.title === 'string' && rec.title ? rec.title : this.config.defaultSessionName)
      await this.syncFolderFor(sessionId, header, title, archived)
      return
    }

    if (fork) {
      let base = inheritedTitle
      if (typeof base !== 'string' || validateFolderTitle(base)) base = this.config.defaultSessionName
      const unique = await this.findUniqueTitle(base, sessionId, header, archived)
      if (!unique) {
        this.addNotice('error', `无法为 fork 会话「${base}」生成不冲突的名称，请手动修改会话名称。`)
        return
      }
      try {
        await this.renameSessionTitleWithRetry(sessionId, unique.title)
      } catch (error) {
        this.addNotice('error', `fork 会话自动改名失败：${errText(error)}，请手动修改会话名称。`)
        return
      }
      await this.syncFolderFor(sessionId, header, unique.title, archived, unique)
      return
    }

    if (actualTitle !== undefined) {
      const check = await this.checkTitleAvailability(actualTitle, sessionId, header, archived)
      if (!check.ok) {
        this.addNotice('warn', check.message)
        return
      }
      await this.syncFolderFor(sessionId, header, actualTitle, archived, check)
      return
    }

    // 尚无标题：立刻用默认名建文件夹；重名时用 新会话_2、新会话_3…
    const placeholder = await this.findUniquePlaceholder(header, archived, sessionId)
    if (!placeholder) {
      this.addNotice('warn', '无法为会话生成可用的默认文件夹名，请修改会话名称。')
      return
    }
    await this.syncFolderFor(sessionId, header, placeholder.title, archived, placeholder)
  }

  /* ------------------------------ 标题变化 ------------------------------ */

  async processTitleEvent(ev) {
    const session = this.ctx.sessions.get(ev.sessionId)
    if (!session) return
    const header = session.header
    if (!isEligibleHeader(header)) return
    const archived = this.isArchived(ev.sessionId)

    if (ev.internal) {
      await this.syncFolderFor(ev.sessionId, header, ev.title, archived)
      return
    }

    if (ev.forkClient) {
      const fp = this.forkPending.get(ev.sessionId)
      if (fp) {
        const unique = await this.findUniqueTitle(fp.base, ev.sessionId, header, archived)
        if (!unique) {
          this.addNotice('error', `fork 会话自动改名失败：无法生成「${fp.base}_2」，请手动修改会话名称。`)
          return
        }
        try {
          await this.renameSessionTitleWithRetry(ev.sessionId, unique.title)
        } catch (error) {
          this.addNotice('error', `fork 会话自动改名失败：${errText(error)}，请手动修改会话名称。`)
          return
        }
        await this.syncFolderFor(ev.sessionId, header, unique.title, archived, unique)
        return
      }
    }

    const check = await this.checkTitleAvailability(ev.title, ev.sessionId, header, archived)
    if (!check.ok) {
      const prefix = ev.sourceKind === 'user' ? '' : '自动生成的'
      this.addNotice('warn', `${prefix}${check.message}`)
      this.revertTitle(session, { seq: ev.seq, data: { title: ev.title } }, ev.sessionId)
      return
    }
    await this.syncFolderFor(ev.sessionId, header, ev.title, archived, check)
  }

  /* ------------------------------ 归档 / 取消归档 ------------------------------ */

  async processArchived(sessionId) {
    if (!this.isArchived(sessionId)) return
    let obs
    try {
      obs = await this.observationOf(sessionId)
    } catch (error) {
      this.addNotice('warn', `归档会话 ${sessionId} 时读取会话信息失败：${errText(error)}`)
      return
    }
    const header = obs.header
    if (!isEligibleHeader(header)) return
    const rec = this.data.sessions[sessionId]
    const title = obs.title !== undefined
      ? obs.title
      : (rec && typeof rec.title === 'string' && rec.title ? rec.title : this.config.defaultSessionName)
    if (validateFolderTitle(title)) {
      this.addNotice('warn', `会话名「${title}」不符合 Windows 文件夹命名规范，无法改名归档文件夹，请修改会话名称。`)
      return
    }
    const dirs = this.baseDirs(header)
    if (!isDirectory(dirs.cwd)) return
    const prefix = this.config.archivePrefix
    const start = this.config.suffixStart
    const leaves = [prefix + title]
    for (let n = start; n < start + 1000; n += 1) leaves.push(`${prefix}${title}_${n}`)
    let chosen = null
    for (const leaf of leaves) {
      const primary = path.join(dirs.primaryBase, leaf)
      const tmp = dirs.tmpBase ? path.join(dirs.tmpBase, leaf) : null
      const primarySame = !!(rec && rec.folderPath && samePath(rec.folderPath, primary))
      const primaryFree = primarySame || (!existsSync(primary) && !this.pathOwnedByOther(primary, sessionId))
      if (!primaryFree) continue
      if (tmp) {
        const tmpSame = !!(rec && rec.tmpPath && samePath(rec.tmpPath, tmp))
        const tmpFree = tmpSame || (!existsSync(tmp) && !this.pathOwnedByOther(tmp, sessionId))
        if (!tmpFree) continue
      }
      chosen = { leaf, primary, tmp }
      break
    }
    if (!chosen) {
      this.addNotice('error', `归档时会话「${title}」的文件夹目标已存在且无法避让，请手动处理。`)
      return
    }
    if (chosen.leaf !== prefix + title) {
      this.addNotice('warn', `归档时会话「${title}」的目标文件夹已存在，已使用「${chosen.leaf}」。`)
    }
    await this.applyFolderTargets(sessionId, header, title, true, chosen.primary, chosen.tmp)
  }

  async processUnarchived(sessionId) {
    if (this.isArchived(sessionId)) return
    let obs
    try {
      obs = await this.observationOf(sessionId)
    } catch (error) {
      this.addNotice('warn', `取消归档会话 ${sessionId} 时读取会话信息失败：${errText(error)}`)
      return
    }
    const header = obs.header
    if (!isEligibleHeader(header)) return
    const rec = this.data.sessions[sessionId]
    let title = obs.title !== undefined
      ? obs.title
      : (rec && typeof rec.title === 'string' && rec.title ? rec.title : this.config.defaultSessionName)
    if (validateFolderTitle(title)) {
      this.addNotice('warn', `会话名「${title}」不符合 Windows 文件夹命名规范，无法取消归档文件夹，请修改会话名称。`)
      return
    }
    const dirs = this.baseDirs(header)
    if (!isDirectory(dirs.cwd)) return

    let check = await this.checkTitleAvailability(title, sessionId, header, false)
    if (!check.ok) {
      if (check.kind === 'invalid') {
        this.addNotice('warn', check.message)
        return
      }
      const unique = await this.findUniqueTitle(title, sessionId, header, false)
      if (!unique) {
        this.addNotice('warn', `取消归档时会话「${title}」重名，且无法生成可用的新名称，请修改会话名称。`)
        return
      }
      try {
        await this.renameSessionTitleWithRetry(sessionId, unique.title)
      } catch (error) {
        this.addNotice('warn', `取消归档时会话「${title}」重名，但自动修改会话名失败：${errText(error)}，请手动修改会话名称。`)
        return
      }
      title = unique.title
      check = unique
    }
    await this.syncFolderFor(sessionId, header, title, false, check)
  }

  /* ------------------------------ 启动同步 ------------------------------ */

  async startupScan() {
    try {
      this.archived = new Set([...this.ctx.workspaceRegistry.archivedSessionIds].map(String))
    } catch (error) {
      this.log.warn?.('[session-folders] 启动时读取归档集合失败：', errText(error))
    }
    let obs
    try {
      obs = await this.listAllObservations()
    } catch (error) {
      this.log.warn?.('[session-folders] 启动扫描读取会话失败：', errText(error))
      return
    }
    obs.sort((a, b) => (a.header.createdAt || 0) - (b.header.createdAt || 0))

    const resolved = []
    for (const item of obs) {
      const header = item.header
      const id = item.id
      const archived = this.isArchived(id)
      const rec = this.data.sessions[id]
      let title = item.title
      const actualTitle = title !== undefined
      if (title === undefined) {
        if (rec && typeof rec.title === 'string' && rec.title && !validateFolderTitle(rec.title)) {
          title = rec.title
        } else {
          const placeholder = await this.findUniquePlaceholder(header, archived, id)
          if (!placeholder) continue
          title = placeholder.title
        }
      }
      resolved.push({
        item,
        header,
        id,
        archived,
        rec,
        title,
        actualTitle,
        leaf: this.leafFor(title, archived),
      })
    }

    // 同一工作目录内名称（含已归档前缀后的文件夹名）重复的会话都需要用户改名。
    const groups = new Map()
    for (const entry of resolved) {
      const key = `${pathKey(entry.header.cwd)}\u0000${entry.leaf.toLowerCase()}`
      const list = groups.get(key) || []
      list.push(entry.id)
      groups.set(key, list)
    }
    const duplicateIds = new Set()
    for (const list of groups.values()) {
      if (list.length > 1) for (const id of list) duplicateIds.add(id)
    }

    const items = []
    let dataChanged = false
    for (const entry of resolved) {
      const { item, header, id, archived, rec, title, actualTitle } = entry
      if (duplicateIds.has(id)) {
        items.push(this.makeSyncItem(item, title, archived, actualTitle, 'conflict', null, `会话名「${title}」与其他会话重复，请修改会话名称。`))
        continue
      }
      const check = await this.checkTitleAvailability(title, id, header, archived)
      if (!check.ok) {
        items.push(this.makeSyncItem(item, title, archived, actualTitle, 'conflict', null, check.message))
        continue
      }
      const dirs = this.baseDirs(header)
      const ops = []
      if (!rec) {
        ops.push({ field: 'primary', action: 'create', from: null, to: check.primaryPath })
        if (check.tmpPath) ops.push({ field: 'tmp', action: 'create', from: null, to: check.tmpPath })
      } else {
        const curP = typeof rec.folderPath === 'string' ? rec.folderPath : ''
        if (!curP || !samePath(curP, check.primaryPath)) {
          if (curP && existsSync(curP)) ops.push({ field: 'primary', action: 'rename', from: curP, to: check.primaryPath })
          else ops.push({ field: 'primary', action: 'create', from: null, to: check.primaryPath })
        } else if (curP !== check.primaryPath) {
          ops.push({ field: 'primary', action: 'rename', from: curP, to: check.primaryPath })
        } else if (!existsSync(check.primaryPath)) {
          ops.push({ field: 'primary', action: 'create', from: null, to: check.primaryPath })
        }
        if (dirs.creator && check.tmpPath) {
          const curT = typeof rec.tmpPath === 'string' ? rec.tmpPath : ''
          if (!curT || !samePath(curT, check.tmpPath)) {
            if (curT && existsSync(curT)) ops.push({ field: 'tmp', action: 'rename', from: curT, to: check.tmpPath })
            else ops.push({ field: 'tmp', action: 'create', from: null, to: check.tmpPath })
          } else if (curT !== check.tmpPath) {
            ops.push({ field: 'tmp', action: 'rename', from: curT, to: check.tmpPath })
          } else if (!existsSync(check.tmpPath)) {
            ops.push({ field: 'tmp', action: 'create', from: null, to: check.tmpPath })
          }
        }
      }
      if (ops.length === 0) {
        const needUpdate = !rec
          || rec.title !== title
          || Boolean(rec.archived) !== archived
          || !samePath(rec.folderPath, check.primaryPath)
          || (dirs.creator && check.tmpPath && !samePath(rec.tmpPath, check.tmpPath))
        if (needUpdate) {
          this.data.sessions[id] = {
            folderPath: check.primaryPath,
            tmpPath: dirs.creator && check.tmpPath ? check.tmpPath : (rec?.tmpPath ?? null),
            title,
            archived,
            mode: dirs.creator ? 'creator' : 'standard',
            cwd: dirs.cwd,
            updatedAt: Date.now(),
          }
          dataChanged = true
        }
        continue
      }
      items.push(this.makeSyncItem(item, title, archived, actualTitle, 'sync', ops))
    }
    if (dataChanged) this.saveData()
    if (this.config.startupSync !== false && items.length > 0) {
      this.syncSeq += 1
      this.pendingSync = {
        id: `sync-${Date.now()}-${this.syncSeq}`,
        createdAt: Date.now(),
        items,
      }
      this.syncDecision = 'pending'
    } else {
      this.pendingSync = null
      this.syncDecision = 'none'
    }
    this.log.info?.(`[session-folders] 启动扫描完成：${obs.length} 个会话，${items.length} 项待同步`)
  }

  makeSyncItem(observation, title, archived, actualTitle, kind, ops, message) {
    const id = `item-${observation.id}-${this.syncSeq}-${Math.random().toString(36).slice(2, 8)}`
    let text = message
    if (!text) {
      const parts = (ops || []).map((op) => {
        const label = op.field === 'tmp' ? '临时镜像文件夹' : '会话文件夹'
        return op.action === 'create' ? `创建${label} ${op.to}` : `${label}改名为 ${op.to}`
      })
      text = `会话「${title}」：${parts.join('；')}`
    }
    return {
      itemId: id,
      sessionId: observation.id,
      sessionTitle: title,
      actualTitle: actualTitle === true,
      archived,
      cwd: observation.header.cwd,
      kind,
      ops: ops || [],
      message: text,
    }
  }

  async decideSync(id, accept) {
    if (!this.pendingSync || this.pendingSync.id !== id) return { stale: true }
    const pending = this.pendingSync
    this.pendingSync = null
    if (!accept) {
      this.syncDecision = 'declined'
      return { cancelled: true }
    }
    this.syncDecision = 'accepted'
    return this.enqueue('执行同步', () => this.applySync(pending))
  }

  async applySync(pending) {
    const conflicts = []
    let ok = 0
    let failed = 0
    for (const item of pending.items) {
      if (item.kind === 'conflict') {
        conflicts.push(item.message)
        failed += 1
        continue
      }
      let result
      try {
        result = await this.applySyncItem(item)
      } catch (error) {
        result = { ok: false, reason: errText(error) }
      }
      if (result && result.ok) ok += 1
      else {
        failed += 1
        if (result && result.reason) conflicts.push(result.reason)
      }
    }
    if (conflicts.length > 0) {
      const shown = conflicts.slice(0, 8).join('\n')
      const more = conflicts.length > 8 ? `\n…另有 ${conflicts.length - 8} 项` : ''
      this.addNotice('warn', `以下会话需要处理后再同步：\n${shown}${more}`)
    }
    this.addNotice(failed > 0 ? 'warn' : 'info', `会话文件夹同步完成：成功 ${ok} 项，未处理 ${failed} 项。`)
    return { ok, failed }
  }

  async applySyncItem(item) {
    const sessionId = item.sessionId
    let obs
    try {
      obs = await this.observationOf(sessionId)
    } catch (error) {
      return { ok: false, reason: `会话 ${sessionId} 不存在或读取失败：${errText(error)}` }
    }
    const header = obs.header
    if (!isEligibleHeader(header)) return { ok: false, reason: `会话 ${sessionId} 不符合管理范围。` }
    const archived = this.isArchived(sessionId)
    if (Boolean(archived) !== Boolean(item.archived)) {
      return { ok: false, reason: `会话「${item.sessionTitle}」的归档状态已变化，已跳过同步。` }
    }
    if (item.actualTitle) {
      if (obs.title === undefined || obs.title !== item.sessionTitle) {
        return { ok: false, reason: `会话名已从「${item.sessionTitle}」变化，已跳过该会话的同步。` }
      }
    } else if (obs.title !== undefined) {
      return { ok: false, reason: `会话「${item.sessionTitle}」已有新标题「${obs.title}」，已跳过该会话的同步。` }
    }
    const dirs = this.baseDirs(header)
    const rec = this.data.sessions[sessionId] || {
      folderPath: '',
      tmpPath: null,
      title: item.sessionTitle,
      archived,
      mode: dirs.creator ? 'creator' : 'standard',
      cwd: dirs.cwd,
      updatedAt: 0,
    }
    for (const op of item.ops || []) {
      const from = op.from || (op.field === 'primary' ? rec.folderPath : rec.tmpPath) || ''
      const result = await this.moveOrCreateFolder(from, op.to, {
        label: op.field === 'tmp' ? '临时镜像文件夹' : '会话文件夹',
        sessionTitle: item.sessionTitle,
      })
      if (!result.ok) return { ok: false, reason: `会话「${item.sessionTitle}」的${op.field === 'tmp' ? '临时镜像文件夹' : '会话文件夹'}同步失败：${op.to}` }
      if (op.field === 'primary') rec.folderPath = result.path
      else rec.tmpPath = result.path
    }
    rec.title = item.sessionTitle
    rec.archived = archived
    rec.mode = dirs.creator ? 'creator' : 'standard'
    rec.cwd = dirs.cwd
    if (!rec.tmpPath && dirs.creator) {
      const tmpOp = (item.ops || []).find(op => op.field === 'tmp')
      if (tmpOp) rec.tmpPath = tmpOp.to
    }
    rec.updatedAt = Date.now()
    this.data.sessions[sessionId] = rec
    this.saveData()
    return { ok: true }
  }
}

/* ------------------------------ HTTP 路由 ------------------------------ */

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

function readBody(req, limit = BODY_LIMIT) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(new Error('body too large'))
        try {
          req.destroy()
        } catch {
          /* 忽略 */
        }
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

async function handleHttp(req, res, holder, log) {
  let url
  try {
    url = new URL(req.url || '/', 'http://localhost')
  } catch {
    sendJson(res, 400, { ok: false, error: 'bad-url' })
    return
  }
  const pathname = url.pathname
  if (pathname !== ROUTE_PATH && !pathname.startsWith(`${ROUTE_PATH}/`)) {
    sendJson(res, 404, { ok: false, error: 'not-found' })
    return
  }
  const manager = holder.manager

  if (pathname === `${ROUTE_PATH}/status` && (req.method === 'GET' || req.method === 'HEAD')) {
    if (!manager) {
      sendJson(res, 200, { ok: true, ready: false, sync: null, notices: [] })
      return
    }
    sendJson(res, 200, {
      ok: true,
      ready: manager.ready,
      sync: manager.pendingSync,
      notices: manager.notices,
    })
    return
  }

  if (req.method !== 'POST') {
    sendJson(res, 405, { ok: false, error: 'method-not-allowed' })
    return
  }
  let payload
  try {
    const text = await readBody(req)
    payload = text === '' ? {} : JSON.parse(text)
  } catch (error) {
    sendJson(res, 400, { ok: false, error: 'bad-body', message: errText(error) })
    return
  }

  if (pathname === `${ROUTE_PATH}/sync`) {
    if (!manager) {
      sendJson(res, 503, { ok: false, error: 'not-ready' })
      return
    }
    if (!payload || typeof payload.id !== 'string') {
      sendJson(res, 400, { ok: false, error: 'bad-id' })
      return
    }
    try {
      const result = await manager.decideSync(payload.id, payload.accept === true)
      if (result && result.stale) {
        sendJson(res, 409, { ok: false, error: 'stale', message: '该同步提示已失效，请刷新页面。' })
        return
      }
      sendJson(res, 200, { ok: true, result })
    } catch (error) {
      log.warn?.('[session-folders] 同步失败：', errText(error))
      sendJson(res, 500, { ok: false, error: 'sync-failed', message: errText(error) })
    }
    return
  }

  if (pathname === `${ROUTE_PATH}/notices/ack`) {
    if (manager && payload && typeof payload.seq === 'number') {
      manager.truncateNotices(payload.seq)
    }
    sendJson(res, 200, { ok: true })
    return
  }

  sendJson(res, 404, { ok: false, error: 'not-found' })
}

/* ------------------------------ 插件入口 ------------------------------ */

export function apply(ctx, rawConfig) {
  const log = makeLogger(ctx)
  const config = loadConfig(rawConfig, log)
  const startedAt = Date.now()
  const holder = { manager: null }

  ctx.inject(['sessions', 'sessionTitle', 'sessionQuery', 'workspaceRegistry'], (scoped) => {
    scoped.effect(() => {
      const manager = new SessionFolders(scoped, config, log, startedAt)
      holder.manager = manager
      manager.attach()
      return () => {
        manager.dispose()
        if (holder.manager === manager) holder.manager = null
      }
    }, 'session-folders.manager')
  })

  // webServer 可选：没有它插件本身照常运行，只是页面收不到提示。
  ctx.inject(['webServer'], (scoped) => {
    scoped.effect(
      () => scoped.webServer.register({
        kind: 'prefix',
        path: ROUTE_PATH,
        handler: (req, res) => handleHttp(req, res, holder, log).catch((error) => {
          log.warn?.('[session-folders] 请求处理失败：', errText(error))
          try {
            sendJson(res, 500, { ok: false, error: 'internal' })
          } catch {
            /* 响应可能已经发出 */
          }
        }),
      }),
      'session-folders.route',
    )
  })
}
