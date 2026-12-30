/**
 * 本机状态存储门面：数据源清单 + 巡检历史 + 规则覆盖 + 模板 + 定时计划。
 *
 * 存储后端可切换（DSH_DBCHECK_STORE=sqlite|mysql|postgres，默认 sqlite），
 * 三套后端实现同一套异步接口；本文件负责建 SQL、行<->对象映射与业务裁剪，
 * 首次调用时懒初始化（连接 + 建表），用单例 Promise 防并发重入。
 *
 * 与旧的 state.json 相比：
 *   - 全部接口异步化（MySQL/PG 驱动是 Promise）；
 *   - 写入走行级 upsert / 局部 update，天然并发安全，不再有整文档覆盖；
 *   - 不再限制历史记录条数（原 40/20 上限是 JSON 文件体积护栏，DB 下无需）。
 */
import { statSync } from 'node:fs'
import { hasType } from './types.js'
import { buildStoreConfig, dataDir as configDataDir, describeStoreConfig, persistStoreConfig, resolveStoreConfig, storeConfig } from './store/config.js'
import { columnList, deserializeRow, qi, qTable, serializeRow, updateSql, upsertSql } from './store/schema.js'
import { decryptSecret, encryptSecret, isEncrypted, keySource } from './store/crypto.js'
import { createSqliteBackend } from './store/backends/sqlite.js'
import { createMysqlBackend } from './store/backends/mysql.js'
import { createPostgresBackend } from './store/backends/postgres.js'

/** 当前存储配置（模块加载时定格；切换存储时会整体替换） */
let CONFIG = storeConfig()

/** 后端实例（懒创建） */
let backend = null

/** 初始化 Promise（懒执行，防并发重入） */
let readyPromise = null

/** 后端是否已成功初始化（连接 + 建表），供切换前警告用 */
let initialized = false

/**
 * 按配置造后端实例
 * @param {object} config 存储配置
 * @returns {object} 后端
 */
function makeBackend(config) {
  if (config.driver === 'mysql') return createMysqlBackend(config)
  if (config.driver === 'postgres') return createPostgresBackend(config)

  return createSqliteBackend(config)
}

/**
 * 取后端实例（不触发连接，仅保证 dialect 可用）
 * @returns {object} 后端
 */
function getBackend() {
  if (!backend) backend = makeBackend(CONFIG)

  return backend
}

/**
 * 当前方言
 * @returns {'sqlite'|'mysql'|'postgres'} 方言
 */
function dialect() {
  return getBackend().dialect
}

/**
 * 确保后端已连接并建好表
 * @returns {Promise<void>} 完成
 */
async function ready() {
  const instance = getBackend()

  if (!readyPromise) {
    readyPromise = instance.init().then(() => {
      initialized = true
    }).catch((error) => {
      readyPromise = null

      throw error
    })
  }

  return readyPromise
}

/**
 * 查询多行
 * @param {string} sql SQL
 * @param {Array<unknown>=} params 参数
 * @returns {Promise<Array<object>>} 行
 */
async function qAll(sql, params = []) {
  await ready()

  return getBackend().all(sql, params)
}

/**
 * 查询单行
 * @param {string} sql SQL
 * @param {Array<unknown>=} params 参数
 * @returns {Promise<object|undefined>} 行
 */
async function qGet(sql, params = []) {
  await ready()

  return getBackend().get(sql, params)
}

/**
 * 执行写入
 * @param {string} sql SQL
 * @param {Array<unknown>=} params 参数
 * @returns {Promise<void>} 完成
 */
async function qRun(sql, params = []) {
  await ready()

  await getBackend().run(sql, params)
}

/**
 * upsert 一行
 * @param {string} table 表名
 * @param {object} obj 对象
 * @returns {Promise<void>} 完成
 */
async function upsert(table, obj) {
  await qRun(upsertSql(dialect(), table), serializeRow(table, obj))
}

/**
 * 取某表全列的 SELECT 前缀
 * @param {string} table 表名
 * @returns {string} SQL 片段
 */
function selectAll(table) {
  const d = dialect()

  return `SELECT ${columnList(d, table)} FROM ${qTable(d, table)}`
}

/**
 * 日志裁剪：只留最近 80 条，单条限长
 * @param {Array<object>=} logs 日志
 * @returns {Array<object>} 裁剪后的日志
 */
function trimLogs(logs) {
  return (logs ?? []).slice(-80).map((line) => ({
    at: line.at,
    level: line.level,
    message: String(line.message ?? '').slice(0, 400),
    ...(line.detail ? { detail: String(line.detail).slice(0, 1200) } : {}),
  }))
}

/* ------------------------------------------------------------------ *
 * 展示用（同步，基于配置/文件，不触发连接）
 * ------------------------------------------------------------------ */

/**
 * 存储位置描述（sqlite 为库文件，mysql/pg 为连接串，不含密码）
 * @returns {string} 位置
 */
export function dataDir() {
  return describeStoreConfig(CONFIG)
}

/**
 * 底层数据目录（仅 sqlite 有意义，供脚本隔离用）
 * @returns {string} 目录
 */
export function stateDir() {
  return configDataDir()
}

/**
 * 状态占用大小：sqlite 返回库文件字节数，远程后端返回 0
 * @returns {number} 字节
 */
export function stateSize() {
  if (CONFIG.driver !== 'sqlite') return 0

  try {
    return statSync(CONFIG.sqlite.file).size
  } catch {
    return 0
  }
}

/**
 * 当前存储后端名
 * @returns {'sqlite'|'mysql'|'postgres'} 后端
 */
export function storeDriver() {
  return CONFIG.driver
}

/**
 * 关闭后端连接（供脚本收尾，释放文件句柄 / 连接池）
 * @returns {Promise<void>} 完成
 */
export async function closeStore() {
  try {
    await backend?.close()
  } catch {
    // 忽略关闭异常
  }

  backend = null
  readyPromise = null
  initialized = false
}

/* ------------------------------------------------------------------ *
 * 启动初始化与运行时切换存储后端
 * ------------------------------------------------------------------ */

/**
 * 主动初始化存储（连接 + 建表），供启动时打印日志与尽早暴露配置错误
 * @returns {Promise<void>} 完成
 */
export async function initStore() {
  await ready()
}

/**
 * 当前非敏感连接参数（供设置页回填，不含密码）
 * @returns {{host?: string, port?: number, user?: string, database?: string}} 连接参数
 */
function publicConn() {
  if (CONFIG.driver === 'mysql') {
    const { host, port, user, database } = CONFIG.mysql

    return { host, port, user, database }
  }

  if (CONFIG.driver === 'postgres') {
    const { host, port, user, database } = CONFIG.pg

    return { host, port, user, database }
  }

  return {}
}

/**
 * 当前存储状态（给浏览器看，绝不含密码）
 * @returns {{driver: 'sqlite'|'mysql'|'postgres', location: string, initialized: boolean, passwordSet: boolean, keySource: string, conn: object}} 状态
 */
export function storeStatus() {
  const conn = publicConn()
  const secret = CONFIG.driver === 'mysql' ? CONFIG.mysql?.password : CONFIG.driver === 'postgres' ? CONFIG.pg?.password : ''

  return {
    driver: CONFIG.driver,
    location: describeStoreConfig(CONFIG),
    initialized,
    passwordSet: Boolean(secret),
    keySource: keySource(),
    conn,
  }
}

/**
 * 数据源密码的加密统计（供设置页展示加密状态，绝不返回任何密码）
 * @returns {Promise<{total: number, encrypted: number, plaintext: number}|null>} 统计；后端不可用时返回 null
 */
export async function secretsStatus() {
  try {
    const rows = await qAll(selectAll('sources'))
    let encrypted = 0
    let plaintext = 0

    for (const row of rows) {
      const source = deserializeRow('sources', row)

      if (!source.password) continue

      if (isEncrypted(source.password)) encrypted += 1
      else plaintext += 1
    }

    return { total: encrypted + plaintext, encrypted, plaintext }
  } catch {
    return null
  }
}

/**
 * 当前生效的原始配置（仅 Host 内部用，含密码；切换时合并空密码用）
 * @returns {object} 配置
 */
export function liveConfig() {
  return CONFIG
}

/**
 * 造一份候选后端配置（切换 / 测试用）
 * @param {'sqlite'|'mysql'|'postgres'} driver 后端
 * @param {object=} conn 连接参数
 * @returns {object} 配置
 */
export function candidateConfig(driver, conn = {}) {
  return buildStoreConfig(driver, conn)
}

/**
 * 验证一份候选配置能否连接并完成建表（不触碰现网后端）
 * @param {object} config 候选配置
 * @returns {Promise<void>} 完成；失败抛错
 */
export async function testStoreBackend(config) {
  const probe = makeBackend(config)

  try {
    await probe.init()
  } finally {
    try {
      await probe.close()
    } catch {
      // 忽略关闭异常
    }
  }
}

/**
 * 内部：验证候选后端可连接且能建表后热替换当前后端；失败时原后端毫发无损。
 * @param {object} config 目标配置
 * @param {boolean} persist 是否把选择写入 store.json（切换要写，重载不写）
 * @returns {Promise<{driver: string, location: string}>} 结果
 */
async function applyStoreBackend(config, persist) {
  const candidate = makeBackend(config)

  // 1. 先验证：连接 + 建表都在候选实例上跑，失败时现网后端毫发无损
  await candidate.init()

  // 2. 验证通过才替换：关掉旧后端，接管为新后端
  const previous = backend

  CONFIG = config
  backend = candidate
  readyPromise = Promise.resolve()
  initialized = true

  try {
    await previous?.close()
  } catch {
    // 旧后端关闭失败不影响新后端已生效
  }

  // 3. 按需持久化选择，保证重启后仍用新后端
  if (persist) persistStoreConfig(config)

  return { driver: CONFIG.driver, location: describeStoreConfig(CONFIG) }
}

/**
 * 运行时切换存储后端：先验证新后端可连接且能建表，成功才热切换并持久化；
 * 任一步失败都保留原后端不动（自动回退），并抛出原因。
 * @param {object} config 目标配置
 * @returns {Promise<{driver: string, location: string, needsRestart: boolean}>} 切换结果
 */
export async function switchStoreBackend(config) {
  const result = await applyStoreBackend(config, true)

  return { ...result, needsRestart: true }
}

/**
 * 重新读取 store.json / 环境变量并热替换当前后端，无需重启进程。
 * 与 switchStoreBackend 的区别：目标配置来自磁盘与环境的重新解析，且不回写 store.json
 * （避免把仅由环境变量推导出的配置固化到磁盘）。失败同样自动回退并抛错。
 * @returns {Promise<{driver: string, location: string, changed: boolean, needsRestart: boolean}>} 重载结果
 */
export async function reloadStoreBackend() {
  const fresh = resolveStoreConfig()
  const changed = fresh.driver !== CONFIG.driver || describeStoreConfig(fresh) !== describeStoreConfig(CONFIG)
  const result = await applyStoreBackend(fresh, false)

  return { ...result, changed, needsRestart: false }
}

/* ------------------------------------------------------------------ *
 * 数据源
 * ------------------------------------------------------------------ */

/**
 * 去掉密码，给浏览器看的版本
 * @param {object} source 数据源
 * @param {object=} last 最近一次巡检摘要
 * @returns {object} 脱敏数据源
 */
export function publicSource(source, last = null) {
  const { password, ...rest } = source

  return {
    ...rest,
    passwordSet: Boolean(password),
    lastRunAt: last?.finishedAt ?? null,
    lastStatus: last?.status ?? null,
    lastScore: last?.score ?? null,
    lastGrade: last?.gradeLabel ?? null,
  }
}

/**
 * 某数据源最近一次巡检的摘要（用于列表展示）
 * @param {string} sourceId 数据源
 * @returns {Promise<object|null>} 摘要
 */
async function lastRunOf(sourceId) {
  const d = dialect()
  const row = await qGet(
    `SELECT ${qi(d, 'finishedAt')}, ${qi(d, 'status')}, ${qi(d, 'score')}, ${qi(d, 'gradeLabel')} FROM ${qTable(d, 'runs')} WHERE ${qi(d, 'sourceId')} = ? ORDER BY ${qi(d, 'finishedAt')} DESC LIMIT 1`,
    [sourceId],
  )

  if (!row) return null

  return {
    finishedAt: row.finishedAt == null ? null : Number(row.finishedAt),
    status: row.status ?? null,
    score: row.score == null ? null : Number(row.score),
    gradeLabel: row.gradeLabel ?? null,
  }
}

/**
 * 数据源列表（脱敏，按创建时间倒序）
 * @returns {Promise<Array<object>>} 列表
 */
export async function listSources() {
  const rows = await qAll(`${selectAll('sources')} ORDER BY ${qi(dialect(), 'createdAt')} DESC`)
  const out = []

  for (const row of rows) {
    const source = deserializeRow('sources', row)

    out.push(publicSource(source, await lastRunOf(source.id)))
  }

  return out
}

/**
 * 按 ID 取数据源（含解密后的明文密码，仅 Host 内部使用）
 * @param {string} id ID
 * @returns {Promise<object|undefined>} 数据源
 */
export async function getSource(id) {
  const row = await qGet(`${selectAll('sources')} WHERE ${qi(dialect(), 'id')} = ?`, [id])

  if (!row) return undefined

  const source = deserializeRow('sources', row)

  if (source.password) source.password = decryptSecret(source.password)

  return source
}

/**
 * 按名称 / host 模糊查数据源（工具用）
 * @param {string} keyword 关键字
 * @returns {Promise<object|undefined>} 数据源
 */
export async function findSource(keyword) {
  const rows = await qAll(selectAll('sources'))
  const sources = rows.map((row) => deserializeRow('sources', row))
  const word = String(keyword)
  const found = sources.find((source) => String(source.name ?? '').includes(word))
    ?? sources.find((source) => String(source.host ?? '').includes(word))

  if (found?.password) found.password = decryptSecret(found.password)

  return found
}

/**
 * 新增或更新数据源
 * @param {object} input 输入
 * @param {string} id 生成 ID 的函数
 * @returns {Promise<object>} 脱敏数据源
 */
export async function upsertSource(input, id) {
  const existing = input.id ? await getSource(input.id) : null
  const next = {
    id: existing?.id ?? id,
    name: String(input.name ?? '').trim() || `${input.host ?? input.file ?? '未命名'} · ${input.type ?? 'mysql'}`,
    type: hasType(input.type) ? input.type : 'mysql',
    host: String(input.host ?? '').trim(),
    port: input.port === '' || input.port === undefined || input.port === null ? '' : Number(input.port),
    user: String(input.user ?? '').trim(),
    database: String(input.database ?? '').trim(),
    file: String(input.file ?? '').trim(),
    diskPath: String(input.diskPath ?? '').trim(),
    ssl: Boolean(input.ssl),
    note: String(input.note ?? '').trim(),
    createdAt: existing?.createdAt ?? Date.now(),
    updatedAt: Date.now(),
  }

  // 密码落库前加密；留空表示「沿用旧密码」，避免编辑时把密码抹掉
  // （existing 由 getSource 返回，password 已解密成明文，沿用时需重新加密）
  if (typeof input.password === 'string' && input.password.length > 0) next.password = encryptSecret(input.password)
  else if (existing?.password) next.password = encryptSecret(existing.password)

  await upsert('sources', next)

  return publicSource(next, await lastRunOf(next.id))
}

/**
 * 删除数据源（同时清掉它的历史与定时计划）
 * @param {string} id ID
 * @returns {Promise<boolean>} 是否删除
 */
export async function removeSource(id) {
  const d = dialect()
  const existed = await getSource(id)

  await qRun(`DELETE FROM ${qTable(d, 'runs')} WHERE ${qi(d, 'sourceId')} = ?`, [id])
  await qRun(`DELETE FROM ${qTable(d, 'schedules')} WHERE ${qi(d, 'sourceId')} = ?`, [id])
  await qRun(`DELETE FROM ${qTable(d, 'sources')} WHERE ${qi(d, 'id')} = ?`, [id])

  return Boolean(existed)
}

/**
 * 一次性迁移：把当前生效后端 sources 表里的存量明文密码就地加密为密文。
 * 直接读原始列（不经 getSource 的解密）判定是否已是密文，只改密码列、不动其它字段；
 * 已是密文（v1: 前缀）的行自动跳过，因此可安全重复运行。
 * @param {{dryRun?: boolean}=} options dryRun=true 时只统计待迁移数量、不改写
 * @returns {Promise<{total: number, migrated: number}>} 迁移结果
 */
export async function migrateSourceSecrets({ dryRun = false } = {}) {
  await ready()

  return migrateSourceSecretsOn(getBackend(), { dryRun })
}

/**
 * 在指定后端实例上迁移 sources 明文密码（migrateSourceSecrets / migrateAllBackends 共用核心）
 * @param {object} backend 已初始化的后端实例
 * @param {{dryRun?: boolean}=} options dryRun=true 时只统计不改写
 * @returns {Promise<{total: number, migrated: number}>} 迁移结果
 */
async function migrateSourceSecretsOn(backend, { dryRun = false } = {}) {
  const d = backend.dialect
  const rows = await backend.all(`SELECT ${columnList(d, 'sources')} FROM ${qTable(d, 'sources')}`, [])
  let migrated = 0

  for (const row of rows) {
    const source = deserializeRow('sources', row)

    if (!source.password || isEncrypted(source.password)) continue

    migrated += 1

    if (dryRun) continue

    const built = updateSql(d, 'sources', { password: encryptSecret(source.password), id: source.id })

    if (built) await backend.run(built.sql, built.params)
  }

  return { total: rows.length, migrated }
}

/**
 * 某后端是否已通过环境变量配置了连接信息（全量迁移时据此判断是否值得尝试连接）
 * @param {'mysql'|'postgres'} driver 后端
 * @returns {boolean} 是否配置
 */
function hasConnEnv(driver) {
  const prefix = driver === 'mysql' ? 'DSH_DBCHECK_MYSQL_' : 'DSH_DBCHECK_PG_'

  return Object.keys(process.env).some((key) => key.startsWith(prefix))
}

/**
 * 一次性全量迁移：依次扫描 sqlite / mysql / postgres 三种后端，各自把 sources 表里的存量明文密码就地加密。
 * 当前生效后端用其已解析的连接配置（含密码）；其余后端仅在通过环境变量配置了连接信息时才尝试，
 * 未配置 / 无 SQLite 库文件 / 连接失败的后端跳过并记录原因，互不影响。
 * @param {{dryRun?: boolean}=} options dryRun=true 时只统计不改写
 * @returns {Promise<Array<{driver: string, ok: boolean, location: string, total?: number, migrated?: number, skipped?: string}>>} 逐后端报告
 */
export async function migrateAllBackends({ dryRun = false } = {}) {
  const reports = []

  for (const driver of ['sqlite', 'mysql', 'postgres']) {
    const active = CONFIG.driver === driver
    const config = active ? CONFIG : buildStoreConfig(driver)
    const location = describeStoreConfig(config)

    if (!active && driver !== 'sqlite' && !hasConnEnv(driver)) {
      reports.push({ driver, ok: false, location, skipped: '未配置连接信息（设 DSH_DBCHECK_MYSQL_* / DSH_DBCHECK_PG_* 或先切到该后端）' })
      continue
    }

    if (driver === 'sqlite') {
      try {
        statSync(config.sqlite.file)
      } catch {
        reports.push({ driver, ok: false, location, skipped: '未找到 SQLite 库文件' })
        continue
      }
    }

    let backend = null

    try {
      backend = makeBackend(config)
      await backend.init()

      const { total, migrated } = await migrateSourceSecretsOn(backend, { dryRun })

      reports.push({ driver, ok: true, location, total, migrated })
    } catch (error) {
      reports.push({ driver, ok: false, location, skipped: String(error?.message ?? error) })
    } finally {
      try {
        await backend?.close()
      } catch {
        // 忽略关闭异常
      }
    }
  }

  return reports
}

/* ------------------------------------------------------------------ *
 * 巡检历史
 * ------------------------------------------------------------------ */

/**
 * 记录一次巡检结果
 * @param {object} result 结果
 * @returns {Promise<object>} 结果
 */
export async function addRun(result) {
  const trimmed = {
    ...result,
    status: 'success',
    logs: trimLogs(result.logs),
    // 采集明细里的行已经截断过，这里再保险一次：单条 SQL 不超过 2KB
    findings: (result.findings ?? []).map((finding) => ({
      ...finding,
      fixSql: String(finding.fixSql ?? '').slice(0, 2000),
      evidence: String(finding.evidence ?? '').slice(0, 1200),
    })),
  }

  await upsert('runs', trimmed)

  return trimmed
}

/**
 * 记录一次失败的巡检（保留现场，便于排查）
 * @param {{id: string, sourceId?: string, name?: string, type?: string, startedAt: number, finishedAt: number, error: string, logs?: Array<object>, demo?: boolean, trigger?: string, scheduleId?: string}} record 失败记录
 * @returns {Promise<object>} 记录
 */
export async function addFailedRun(record) {
  const entry = {
    id: record.id,
    status: 'failed',
    sourceId: record.sourceId ?? '',
    trigger: record.trigger ?? 'manual',
    scheduleId: record.scheduleId ?? null,
    name: record.name ?? '数据库',
    type: record.type ?? 'mysql',
    startedAt: record.startedAt,
    finishedAt: record.finishedAt,
    durationMs: record.finishedAt - record.startedAt,
    error: String(record.error ?? '巡检失败').slice(0, 600),
    logs: trimLogs(record.logs),
    demo: Boolean(record.demo),
    score: null,
    grade: '',
    gradeLabel: '',
    counts: { high: 0, medium: 0, low: 0, info: 0 },
    findings: [],
    dimensions: [],
    metrics: [],
    sections: [],
    warnings: [],
    summary: `巡检失败：${String(record.error ?? '').slice(0, 200)}`,
  }

  await upsert('runs', entry)

  return entry
}

/**
 * 历史列表（只返回摘要，按完成时间倒序）
 * @param {string=} sourceId 数据源
 * @returns {Promise<Array<object>>} 摘要
 */
export async function listRuns(sourceId) {
  const d = dialect()
  const where = sourceId ? ` WHERE ${qi(d, 'sourceId')} = ?` : ''
  const params = sourceId ? [sourceId] : []
  const rows = await qAll(`${selectAll('runs')}${where} ORDER BY ${qi(d, 'finishedAt')} DESC`, params)

  return rows.map((row) => {
    const run = deserializeRow('runs', row)

    return {
      id: run.id,
      sourceId: run.sourceId,
      name: run.name,
      type: run.type,
      version: run.version,
      status: run.status ?? 'success',
      trigger: run.trigger ?? 'manual',
      scheduleId: run.scheduleId ?? null,
      error: run.error ?? null,
      score: run.score,
      grade: run.grade,
      gradeLabel: run.gradeLabel,
      counts: run.counts ?? { high: 0, medium: 0, low: 0, info: 0 },
      summary: run.summary,
      finishedAt: run.finishedAt,
      durationMs: run.durationMs,
      demo: run.demo,
      logCount: run.logs?.length ?? 0,
    }
  })
}

/**
 * 取一条完整结果
 * @param {string} id ID
 * @returns {Promise<object|undefined>} 结果
 */
export async function getRun(id) {
  const row = await qGet(`${selectAll('runs')} WHERE ${qi(dialect(), 'id')} = ?`, [id])

  return row ? deserializeRow('runs', row) : undefined
}

/**
 * 删除一条历史
 * @param {string} id ID
 * @returns {Promise<boolean>} 是否删除
 */
export async function removeRun(id) {
  const existed = await getRun(id)

  await qRun(`DELETE FROM ${qTable(dialect(), 'runs')} WHERE ${qi(dialect(), 'id')} = ?`, [id])

  return Boolean(existed)
}

/**
 * 最近一次巡检（同一数据源）
 * @param {string} sourceId 数据源
 * @returns {Promise<object|undefined>} 结果
 */
export async function latestRun(sourceId) {
  const d = dialect()
  const row = await qGet(`${selectAll('runs')} WHERE ${qi(d, 'sourceId')} = ? ORDER BY ${qi(d, 'finishedAt')} DESC LIMIT 1`, [sourceId])

  return row ? deserializeRow('runs', row) : undefined
}

/* ------------------------------------------------------------------ *
 * 规则覆盖
 * ------------------------------------------------------------------ */

/**
 * 全部规则维护项
 * @returns {Promise<Record<string, {enabled?: boolean, severity?: string}>>} 覆盖项
 */
export async function getRuleOverrides() {
  const rows = await qAll(selectAll('rules'))
  const out = {}

  for (const row of rows) {
    const record = deserializeRow('rules', row)
    const override = {}

    if (record.enabled === 0) override.enabled = false
    if (record.severity) override.severity = record.severity
    if (Object.keys(override).length) out[record.ruleId] = override
  }

  return out
}

/**
 * 保存一条规则维护项
 * @param {string} ruleId 规则 ID
 * @param {{enabled?: boolean, severity?: string}} override 归一后的覆盖项
 * @returns {Promise<void>} 完成
 */
export async function setRuleOverride(ruleId, override) {
  await upsert('rules', {
    ruleId,
    enabled: override?.enabled === false ? 0 : null,
    severity: override?.severity ?? null,
  })
}

/**
 * 删除一条规则维护项
 * @param {string} ruleId 规则 ID
 * @returns {Promise<void>} 完成
 */
export async function deleteRuleOverride(ruleId) {
  await qRun(`DELETE FROM ${qTable(dialect(), 'rules')} WHERE ${qi(dialect(), 'ruleId')} = ?`, [ruleId])
}

/**
 * 清空全部规则维护项
 * @returns {Promise<void>} 完成
 */
export async function clearRuleOverrides() {
  await qRun(`DELETE FROM ${qTable(dialect(), 'rules')}`)
}

/* ------------------------------------------------------------------ *
 * 模板与设置
 * ------------------------------------------------------------------ */

/**
 * 自定义模板表
 * @returns {Promise<Record<string, string>>} 模板
 */
export async function getTemplates() {
  const rows = await qAll(selectAll('templates'))
  const out = {}

  for (const row of rows) {
    const record = deserializeRow('templates', row)

    if (record.format != null) out[record.format] = record.body ?? ''
  }

  return out
}

/**
 * 保存单格式模板
 * @param {string} format 格式
 * @param {string} body 模板内容
 * @returns {Promise<void>} 完成
 */
export async function saveTemplateRow(format, body) {
  await upsert('templates', { format, body })
}

/**
 * 删除单格式模板
 * @param {string} format 格式
 * @returns {Promise<void>} 完成
 */
export async function deleteTemplateRow(format) {
  await qRun(`DELETE FROM ${qTable(dialect(), 'templates')} WHERE ${qi(dialect(), 'format')} = ?`, [format])
}

/**
 * 清空全部自定义模板（切换整套预设时用）
 * @returns {Promise<void>} 完成
 */
export async function clearTemplates() {
  await qRun(`DELETE FROM ${qTable(dialect(), 'templates')}`)
}

/**
 * 读一项设置
 * @param {string} key 键
 * @returns {Promise<string|undefined>} 值
 */
export async function getSetting(key) {
  const d = dialect()
  const row = await qGet(`SELECT ${qi(d, 'value')} FROM ${qTable(d, 'settings')} WHERE ${qi(d, 'key')} = ?`, [key])

  return row?.value == null ? undefined : String(row.value)
}

/**
 * 写一项设置
 * @param {string} key 键
 * @param {string} value 值
 * @returns {Promise<void>} 完成
 */
export async function setSetting(key, value) {
  await upsert('settings', { key, value: value == null ? null : String(value) })
}

/* ------------------------------------------------------------------ *
 * 定时计划（行级存取，业务逻辑在 lib/schedule.js）
 * ------------------------------------------------------------------ */

/**
 * 全部计划行
 * @returns {Promise<Array<object>>} 计划
 */
export async function listScheduleRows() {
  const rows = await qAll(`${selectAll('schedules')} ORDER BY ${qi(dialect(), 'createdAt')} DESC`)

  return rows.map((row) => deserializeRow('schedules', row))
}

/**
 * 按 ID 取计划行
 * @param {string} id ID
 * @returns {Promise<object|undefined>} 计划
 */
export async function getScheduleRow(id) {
  const row = await qGet(`${selectAll('schedules')} WHERE ${qi(dialect(), 'id')} = ?`, [id])

  return row ? deserializeRow('schedules', row) : undefined
}

/**
 * 新增或更新计划行
 * @param {object} schedule 计划
 * @returns {Promise<void>} 完成
 */
export async function upsertScheduleRow(schedule) {
  await upsert('schedules', schedule)
}

/**
 * 删除计划行
 * @param {string} id ID
 * @returns {Promise<boolean>} 是否删除
 */
export async function removeScheduleRow(id) {
  const existed = await getScheduleRow(id)

  await qRun(`DELETE FROM ${qTable(dialect(), 'schedules')} WHERE ${qi(dialect(), 'id')} = ?`, [id])

  return Boolean(existed)
}

/**
 * 局部更新一条计划的运行状态（单行 update，避免整行覆盖）
 * @param {string} id ID
 * @param {object} patch 要更新的字段
 * @returns {Promise<void>} 完成
 */
export async function updateScheduleRunState(id, patch) {
  const built = updateSql(dialect(), 'schedules', { ...patch, id })

  if (!built) return

  await qRun(built.sql, built.params)
}

/* ------------------------------------------------------------------ *
 * 兼容：整状态只读重建（调试 / 自检用；写入一律走上面的细粒度函数）
 * ------------------------------------------------------------------ */

/**
 * 从各表拼回一份完整状态对象（只读）
 * @returns {Promise<object>} 状态
 */
export async function readState() {
  const [sourceRows, runRows, scheduleRows] = await Promise.all([
    qAll(`${selectAll('sources')} ORDER BY ${qi(dialect(), 'createdAt')} DESC`),
    qAll(`${selectAll('runs')} ORDER BY ${qi(dialect(), 'finishedAt')} DESC`),
    qAll(`${selectAll('schedules')} ORDER BY ${qi(dialect(), 'createdAt')} DESC`),
  ])

  return {
    version: 1,
    sources: sourceRows.map((row) => deserializeRow('sources', row)),
    runs: runRows.map((row) => deserializeRow('runs', row)),
    rules: await getRuleOverrides(),
    templates: await getTemplates(),
    schedules: scheduleRows.map((row) => deserializeRow('schedules', row)),
    templatePreset: await getSetting('templatePreset'),
  }
}
