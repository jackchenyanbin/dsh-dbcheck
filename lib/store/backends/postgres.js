/**
 * PostgreSQL 存储后端：用已在依赖里的 pg 连接池。
 * 首次初始化时确保目标库存在（连到 postgres 库检查 pg_database），再建表建索引。
 * 门面统一用 ? 占位，这里在执行前改写为 $1..$n。
 */
import { createRequire } from 'node:module'
import { ddl, indexes } from '../schema.js'

const require = createRequire(import.meta.url)

/**
 * 加载 pg
 * @returns {object} 模块
 */
function loadDriver() {
  try {
    return require('pg')
  } catch {
    throw new Error('没有安装 pg，无法使用 PostgreSQL 存储后端')
  }
}

/**
 * 把 ? 占位改写为 $1..$n（本项目 SQL 无字面量 ?，直接顺序替换安全）
 * @param {string} sql SQL
 * @returns {string} 改写后的 SQL
 */
function toPgSql(sql) {
  let index = 0

  return String(sql).replace(/\?/g, () => `$${(index += 1)}`)
}

/**
 * 创建 PostgreSQL 后端
 * @param {{pg: {host: string, port: number, user: string, password: string, database: string}}} config 配置
 * @returns {object} 驱动
 */
export function createPostgresBackend(config) {
  const { host, port, user, password, database } = config.pg
  let pool = null

  return {
    dialect: 'postgres',

    async init() {
      const { Client, Pool } = loadDriver()

      // 先连到默认的 postgres 库，确保目标库存在，便于全新开始
      const boot = new Client({ host, port, user, password, database: 'postgres' })

      await boot.connect()

      try {
        const found = await boot.query('SELECT 1 FROM pg_database WHERE datname = $1', [database])

        if (found.rowCount === 0) await boot.query(`CREATE DATABASE "${String(database).replace(/"/g, '""')}"`)
      } finally {
        await boot.end()
      }

      pool = new Pool({ host, port, user, password, database, max: 5 })

      for (const sql of ddl('postgres')) await pool.query(sql)

      for (const sql of indexes('postgres')) {
        try {
          await pool.query(sql)
        } catch {
          // 索引已存在，忽略
        }
      }
    },

    async all(sql, params = []) {
      const result = await pool.query(toPgSql(sql), params)

      return result.rows
    },

    async get(sql, params = []) {
      const result = await pool.query(toPgSql(sql), params)

      return result.rows[0]
    },

    async run(sql, params = []) {
      await pool.query(toPgSql(sql), params)
    },

    async close() {
      try {
        await pool?.end()
      } catch {
        // 忽略关闭异常
      }

      pool = null
    },
  }
}

export default { createPostgresBackend }
