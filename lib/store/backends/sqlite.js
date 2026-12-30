/**
 * SQLite 存储后端：用 Node 内置 node:sqlite（DatabaseSync，同步 API），
 * 方法用 async 包裹以对齐统一的异步驱动接口。不引第三方依赖。
 *
 * 需要 Node 22.5+；缺失时明确报错，提示改用 mysql / postgres 后端。
 */
import { mkdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { ddl, indexes } from '../schema.js'

const require = createRequire(import.meta.url)

/**
 * 加载 node:sqlite
 * @returns {object} 模块
 */
function loadDriver() {
  try {
    return require('node:sqlite')
  } catch {
    throw new Error('当前运行时没有 node:sqlite（需要 Node 22.5+），无法使用 SQLite 存储后端；可设置 DSH_DBCHECK_STORE=mysql|postgres 改用外部数据库')
  }
}

/**
 * 创建 SQLite 后端
 * @param {{sqlite: {file: string}}} config 配置
 * @returns {object} 驱动
 */
export function createSqliteBackend(config) {
  const file = config.sqlite.file
  let db = null

  return {
    dialect: 'sqlite',
    file,

    async init() {
      mkdirSync(path.dirname(file), { recursive: true })

      const { DatabaseSync } = loadDriver()

      db = new DatabaseSync(file)
      // WAL 提升并发读写；外键开启便于级联清理
      db.exec('PRAGMA journal_mode = WAL')
      db.exec('PRAGMA foreign_keys = ON')

      for (const sql of ddl('sqlite')) db.exec(sql)
      for (const sql of indexes('sqlite')) {
        try {
          db.exec(sql)
        } catch {
          // 索引已存在，忽略
        }
      }
    },

    async all(sql, params = []) {
      return db.prepare(sql).all(...params)
    },

    async get(sql, params = []) {
      return db.prepare(sql).get(...params)
    },

    async run(sql, params = []) {
      db.prepare(sql).run(...params)
    },

    async close() {
      try {
        db?.close()
      } catch {
        // 忽略关闭异常
      }

      db = null
    },
  }
}

export default { createSqliteBackend }
