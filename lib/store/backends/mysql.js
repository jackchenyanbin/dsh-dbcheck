/**
 * MySQL 存储后端：用已在依赖里的 mysql2/promise 连接池。
 * 首次初始化时确保目标库存在（CREATE DATABASE IF NOT EXISTS），再建表建索引。
 * 占位符沿用 ?（mysql2 原生支持）。
 */
import { createRequire } from 'node:module'
import { ddl, indexes } from '../schema.js'

const require = createRequire(import.meta.url)

/**
 * 加载 mysql2/promise
 * @returns {object} 模块
 */
function loadDriver() {
  try {
    return require('mysql2/promise')
  } catch {
    throw new Error('没有安装 mysql2，无法使用 MySQL 存储后端')
  }
}

/**
 * 创建 MySQL 后端
 * @param {{mysql: {host: string, port: number, user: string, password: string, database: string}}} config 配置
 * @returns {object} 驱动
 */
export function createMysqlBackend(config) {
  const { host, port, user, password, database } = config.mysql
  let pool = null

  return {
    dialect: 'mysql',

    async init() {
      const mysql = loadDriver()

      // 先连到服务器（不指定库）确保目标库存在，便于全新开始
      const boot = await mysql.createConnection({ host, port, user, password })

      try {
        await boot.query(`CREATE DATABASE IF NOT EXISTS \`${String(database).replace(/`/g, '``')}\` CHARACTER SET utf8mb4`)
      } finally {
        await boot.end()
      }

      pool = mysql.createPool({ host, port, user, password, database, waitForConnections: true, connectionLimit: 5, charset: 'utf8mb4' })

      for (const sql of ddl('mysql')) await pool.query(sql)

      for (const sql of indexes('mysql')) {
        try {
          await pool.query(sql)
        } catch (error) {
          // mysql 不支持 CREATE INDEX IF NOT EXISTS：重复建索引报错时忽略
          if (error?.code !== 'ER_DUP_KEYNAME') throw error
        }
      }
    },

    async all(sql, params = []) {
      const [rows] = await pool.query(sql, params)

      return rows
    },

    async get(sql, params = []) {
      const [rows] = await pool.query(sql, params)

      return rows[0]
    },

    async run(sql, params = []) {
      await pool.query(sql, params)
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

export default { createMysqlBackend }
