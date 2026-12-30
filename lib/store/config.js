/**
 * 存储后端配置：从环境变量决定用 SQLite / MySQL / PostgreSQL。
 *
 * 环境变量在模块加载时读取（与旧的 DSH_DBCHECK_DIR 时序约束一致），
 * 因此必须在 import index.js 之前设置好，否则后端选择与目录隔离失效。
 *
 *   DSH_DBCHECK_STORE       sqlite（默认）| mysql | postgres
 *   DSH_DBCHECK_DIR         SQLite 库文件所在目录（默认 ~/.dsh/dsh-dbcheck）
 *   DSH_DBCHECK_MYSQL_URL   mysql://user:pass@host:port/database
 *   DSH_DBCHECK_MYSQL_HOST/PORT/USER/PASSWORD/DATABASE  离散配置（URL 优先）
 *   DSH_DBCHECK_PG_URL      postgres://user:pass@host:port/database
 *   DSH_DBCHECK_PG_HOST/PORT/USER/PASSWORD/DATABASE     离散配置（URL 优先）
 *
 * 连接信息不能存在「被存的库」里（引导问题），故一律走环境变量。
 */
import { homedir } from 'node:os'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { decryptSecret, encryptSecret, isEncrypted } from './crypto.js'

/** 数据目录（SQLite 库文件落这里） */
const DATA_DIR = process.env.DSH_DBCHECK_DIR || path.join(homedir(), '.dsh', 'dsh-dbcheck')

/**
 * 运行时切换后的存储选择落这里（连接信息不能存进「被存的库」，故独立成文件）。
 * 存在时优先于环境变量，保证设置页切换后重启仍生效。
 */
const STORE_FILE = path.join(DATA_DIR, 'store.json')

/**
 * 从连接串解析出离散连接参数
 * @param {string} url 连接串
 * @param {number} defaultPort 默认端口
 * @returns {{host: string, port: number, user: string, password: string, database: string}} 连接参数
 */
function fromUrl(url, defaultPort) {
  const parsed = new URL(url)

  return {
    host: parsed.hostname,
    port: parsed.port ? Number(parsed.port) : defaultPort,
    user: decodeURIComponent(parsed.username),
    password: decodeURIComponent(parsed.password),
    database: parsed.pathname.replace(/^\/+/, ''),
  }
}

/**
 * MySQL 连接参数
 * @returns {{host: string, port: number, user: string, password: string, database: string}} 连接参数
 */
function mysqlConfig() {
  if (process.env.DSH_DBCHECK_MYSQL_URL) return fromUrl(process.env.DSH_DBCHECK_MYSQL_URL, 3306)

  return {
    host: process.env.DSH_DBCHECK_MYSQL_HOST || '127.0.0.1',
    port: Number(process.env.DSH_DBCHECK_MYSQL_PORT || 3306),
    user: process.env.DSH_DBCHECK_MYSQL_USER || 'root',
    password: process.env.DSH_DBCHECK_MYSQL_PASSWORD || '',
    database: process.env.DSH_DBCHECK_MYSQL_DATABASE || 'dsh_dbcheck',
  }
}

/**
 * PostgreSQL 连接参数
 * @returns {{host: string, port: number, user: string, password: string, database: string}} 连接参数
 */
function pgConfig() {
  if (process.env.DSH_DBCHECK_PG_URL) return fromUrl(process.env.DSH_DBCHECK_PG_URL, 5432)

  return {
    host: process.env.DSH_DBCHECK_PG_HOST || '127.0.0.1',
    port: Number(process.env.DSH_DBCHECK_PG_PORT || 5432),
    user: process.env.DSH_DBCHECK_PG_USER || 'postgres',
    password: process.env.DSH_DBCHECK_PG_PASSWORD || '',
    database: process.env.DSH_DBCHECK_PG_DATABASE || 'dsh_dbcheck',
  }
}

/**
 * 归一后端名
 * @param {string} value 原始值
 * @returns {'sqlite'|'mysql'|'postgres'} 后端名
 */
function normalizeDriver(value) {
  const driver = String(value ?? '').trim().toLowerCase()

  if (driver === 'mysql') return 'mysql'
  if (driver === 'postgres' || driver === 'postgresql' || driver === 'pg') return 'postgres'

  return 'sqlite'
}

/**
 * 从环境变量推导一份存储配置
 * @returns {{driver: 'sqlite'|'mysql'|'postgres', sqlite?: {file: string}, mysql?: object, pg?: object}} 配置
 */
function envConfig() {
  const driver = normalizeDriver(process.env.DSH_DBCHECK_STORE)

  if (driver === 'mysql') return { driver, mysql: mysqlConfig() }
  if (driver === 'postgres') return { driver, pg: pgConfig() }

  return { driver: 'sqlite', sqlite: { file: path.join(DATA_DIR, 'state.db') } }
}

/**
 * 用离散连接参数造一份存储配置（设置页切换用）
 * @param {'sqlite'|'mysql'|'postgres'} driver 后端
 * @param {{host?: string, port?: number|string, user?: string, password?: string, database?: string}=} conn 连接参数
 * @returns {{driver: 'sqlite'|'mysql'|'postgres', sqlite?: {file: string}, mysql?: object, pg?: object}} 配置
 */
export function buildStoreConfig(driver, conn = {}) {
  const kind = normalizeDriver(driver)

  if (kind === 'mysql') {
    const base = mysqlConfig()

    return {
      driver: 'mysql',
      mysql: {
        host: String(conn.host ?? base.host).trim() || base.host,
        port: Number(conn.port ?? base.port) || base.port,
        user: String(conn.user ?? base.user).trim() || base.user,
        password: conn.password === undefined || conn.password === null ? base.password : String(conn.password),
        database: String(conn.database ?? base.database).trim() || base.database,
      },
    }
  }

  if (kind === 'postgres') {
    const base = pgConfig()

    return {
      driver: 'postgres',
      pg: {
        host: String(conn.host ?? base.host).trim() || base.host,
        port: Number(conn.port ?? base.port) || base.port,
        user: String(conn.user ?? base.user).trim() || base.user,
        password: conn.password === undefined || conn.password === null ? base.password : String(conn.password),
        database: String(conn.database ?? base.database).trim() || base.database,
      },
    }
  }

  return { driver: 'sqlite', sqlite: { file: path.join(DATA_DIR, 'state.db') } }
}

/**
 * 校验一份持久化配置是否可用
 * @param {unknown} value 待校验值
 * @returns {boolean} 是否合法
 */
function isValidConfig(value) {
  if (!value || typeof value !== 'object') return false
  if (value.driver === 'mysql') return Boolean(value.mysql && typeof value.mysql === 'object')
  if (value.driver === 'postgres') return Boolean(value.pg && typeof value.pg === 'object')

  return value.driver === 'sqlite'
}

/**
 * 落盘前加密存储后端的连接密码（sqlite 无密码，原样返回）
 * @param {object} config 配置
 * @returns {object} 密码已加密的配置副本
 */
function encryptConfigSecrets(config) {
  if (config?.driver === 'mysql' && config.mysql?.password) {
    return { ...config, mysql: { ...config.mysql, password: encryptSecret(config.mysql.password) } }
  }

  if (config?.driver === 'postgres' && config.pg?.password) {
    return { ...config, pg: { ...config.pg, password: encryptSecret(config.pg.password) } }
  }

  return config
}

/**
 * 读回后解密存储后端的连接密码（存量明文原样透传）
 * @param {object} config 配置
 * @returns {object} 密码已解密的配置副本
 */
function decryptConfigSecrets(config) {
  if (config?.driver === 'mysql' && config.mysql?.password) {
    return { ...config, mysql: { ...config.mysql, password: decryptSecret(config.mysql.password) } }
  }

  if (config?.driver === 'postgres' && config.pg?.password) {
    return { ...config, pg: { ...config.pg, password: decryptSecret(config.pg.password) } }
  }

  return config
}

/**
 * 读取运行时持久化的存储选择
 * @returns {{driver: string}|null} 配置；不存在或损坏返回 null
 */
export function readPersistedStore() {
  try {
    const parsed = JSON.parse(readFileSync(STORE_FILE, 'utf8'))

    return isValidConfig(parsed) ? decryptConfigSecrets(parsed) : null
  } catch {
    return null
  }
}

/**
 * 运行时重新解析存储配置：优先读磁盘上的 store.json，其次回退当前环境变量。
 * 供 /api/store/reload 在不重启进程的情况下重新拾取外部改动（手改 store.json 或换 env）。
 * @returns {{driver: 'sqlite'|'mysql'|'postgres', sqlite?: {file: string}, mysql?: object, pg?: object}} 配置
 */
export function resolveStoreConfig() {
  return readPersistedStore() ?? envConfig()
}

/**
 * 把当前存储选择写入 store.json（连接密码加密后落盘，仅落在本机私有数据目录）
 * @param {object} config 配置
 * @returns {void}
 */
export function persistStoreConfig(config) {
  mkdirSync(DATA_DIR, { recursive: true })
  writeFileSync(STORE_FILE, `${JSON.stringify(encryptConfigSecrets(config), null, 2)}\n`, 'utf8')
}

/**
 * 一次性迁移：把 store.json 里存储后端的明文连接密码就地加密为密文。
 * 只读原始文件判定（不经 readPersistedStore 的解密），已是密文或无密码则跳过，可安全重复运行。
 * @param {{dryRun?: boolean}=} options dryRun=true 时只报告、不改写
 * @returns {{exists: boolean, migrated: boolean}} 迁移结果
 */
export function migratePersistedSecrets({ dryRun = false } = {}) {
  let parsed

  try {
    parsed = JSON.parse(readFileSync(STORE_FILE, 'utf8'))
  } catch {
    return { exists: false, migrated: false }
  }

  if (!isValidConfig(parsed)) return { exists: true, migrated: false }

  const section = parsed.driver === 'mysql' ? parsed.mysql : parsed.driver === 'postgres' ? parsed.pg : null

  if (!section?.password || isEncrypted(section.password)) return { exists: true, migrated: false }

  if (!dryRun) writeFileSync(STORE_FILE, `${JSON.stringify(encryptConfigSecrets(parsed), null, 2)}\n`, 'utf8')

  return { exists: true, migrated: true }
}

/** 当前生效的存储配置（持久化选择优先，其次环境变量；模块加载时定格保证 env 时序） */
const CONFIG = readPersistedStore() ?? envConfig()

/**
 * 当前存储配置
 * @returns {{driver: 'sqlite'|'mysql'|'postgres', sqlite?: {file: string}, mysql?: object, pg?: object}} 配置
 */
export function storeConfig() {
  return CONFIG
}

/**
 * 数据目录（仅 SQLite 后端有意义）
 * @returns {string} 目录
 */
export function dataDir() {
  return DATA_DIR
}

/**
 * 给设置页展示的存储位置描述
 * @returns {string} 位置
 */
export function describeLocation() {
  return describeStoreConfig(CONFIG)
}

/**
 * 描述任意一份存储配置的位置（不含密码）
 * @param {{driver: string, sqlite?: {file: string}, mysql?: object, pg?: object}} config 配置
 * @returns {string} 位置
 */
export function describeStoreConfig(config) {
  if (config?.driver === 'mysql') {
    const { user, host, port, database } = config.mysql

    return `mysql://${user}@${host}:${port}/${database}`
  }

  if (config?.driver === 'postgres') {
    const { user, host, port, database } = config.pg

    return `postgres://${user}@${host}:${port}/${database}`
  }

  return config?.sqlite?.file ?? path.join(DATA_DIR, 'state.db')
}
