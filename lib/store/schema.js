/**
 * 存储 schema：表结构定义 + 三种后端方言的 DDL / upsert SQL 生成 + 通用行序列化。
 *
 * 设计要点：
 *   - 嵌套数组（findings / dimensions / logs / counts 等）以 JSON 文本列存储，三后端通用；
 *   - 可查询、可索引的字段拆成真实列（score / sourceId / finishedAt / status 等）；
 *   - 所有标识符一律加引号，规避 user / database / key / at 等保留字；
 *   - 占位符统一用 ?，PostgreSQL 后端在执行前改写为 $1..$n；
 *   - 时间戳用 64 位整数列（毫秒），评分用浮点列，布尔用 0/1 整数列。
 */

/** 列类型 → 各方言的物理类型 */
const TYPES = {
  sqlite: { id: 'TEXT', text: 'TEXT', longtext: 'TEXT', int: 'INTEGER', num: 'REAL', bool: 'INTEGER', json: 'TEXT', port: 'TEXT' },
  mysql: { id: 'VARCHAR(191)', text: 'TEXT', longtext: 'LONGTEXT', int: 'BIGINT', num: 'DOUBLE', bool: 'TINYINT', json: 'LONGTEXT', port: 'VARCHAR(16)' },
  postgres: { id: 'TEXT', text: 'TEXT', longtext: 'TEXT', int: 'BIGINT', num: 'DOUBLE PRECISION', bool: 'INTEGER', json: 'TEXT', port: 'TEXT' },
}

/**
 * 表定义。columns 顺序即 upsert 参数顺序；pk 为主键列。
 * kind：id（短标识/可索引）| text（短文本）| longtext（长文本）| int（64 位整数）
 *      | num（浮点）| bool（0/1）| json（JSON 文本）| port（'' 或数字）
 */
export const TABLES = {
  sources: {
    pk: ['id'],
    columns: [
      { name: 'id', kind: 'id' },
      { name: 'name', kind: 'text' },
      { name: 'type', kind: 'id' },
      { name: 'host', kind: 'text' },
      { name: 'port', kind: 'port' },
      { name: 'user', kind: 'text' },
      { name: 'database', kind: 'text' },
      { name: 'file', kind: 'longtext' },
      { name: 'diskPath', kind: 'longtext' },
      { name: 'ssl', kind: 'bool' },
      { name: 'note', kind: 'text' },
      { name: 'password', kind: 'text' },
      { name: 'createdAt', kind: 'int' },
      { name: 'updatedAt', kind: 'int' },
    ],
  },
  runs: {
    pk: ['id'],
    columns: [
      { name: 'id', kind: 'id' },
      { name: 'sourceId', kind: 'id' },
      { name: 'status', kind: 'id' },
      { name: 'trigger', kind: 'id' },
      { name: 'scheduleId', kind: 'id' },
      { name: 'name', kind: 'text' },
      { name: 'type', kind: 'id' },
      { name: 'host', kind: 'text' },
      { name: 'port', kind: 'port' },
      { name: 'database', kind: 'text' },
      { name: 'version', kind: 'text' },
      { name: 'demo', kind: 'bool' },
      { name: 'score', kind: 'num' },
      { name: 'grade', kind: 'id' },
      { name: 'gradeLabel', kind: 'text' },
      { name: 'error', kind: 'longtext' },
      { name: 'summary', kind: 'longtext' },
      { name: 'startedAt', kind: 'int' },
      { name: 'finishedAt', kind: 'int' },
      { name: 'durationMs', kind: 'int' },
      { name: 'counts', kind: 'json' },
      { name: 'dimensions', kind: 'json' },
      { name: 'metrics', kind: 'json' },
      { name: 'sections', kind: 'json' },
      { name: 'findings', kind: 'json' },
      { name: 'logs', kind: 'json' },
      { name: 'warnings', kind: 'json' },
    ],
  },
  rules: {
    pk: ['ruleId'],
    columns: [
      { name: 'ruleId', kind: 'id' },
      { name: 'enabled', kind: 'int' },
      { name: 'severity', kind: 'text' },
    ],
  },
  templates: {
    pk: ['format'],
    columns: [
      { name: 'format', kind: 'id' },
      { name: 'body', kind: 'longtext' },
    ],
  },
  settings: {
    pk: ['key'],
    columns: [
      { name: 'key', kind: 'id' },
      { name: 'value', kind: 'text' },
    ],
  },
  schedules: {
    pk: ['id'],
    columns: [
      { name: 'id', kind: 'id' },
      { name: 'name', kind: 'text' },
      { name: 'sourceId', kind: 'id' },
      { name: 'enabled', kind: 'bool' },
      { name: 'mode', kind: 'id' },
      { name: 'time', kind: 'text' },
      { name: 'weekdays', kind: 'json' },
      { name: 'intervalMinutes', kind: 'int' },
      { name: 'at', kind: 'int' },
      { name: 'persist', kind: 'bool' },
      { name: 'catchUp', kind: 'bool' },
      { name: 'note', kind: 'text' },
      { name: 'createdAt', kind: 'int' },
      { name: 'updatedAt', kind: 'int' },
      { name: 'nextRunAt', kind: 'int' },
      { name: 'lastRunAt', kind: 'int' },
      { name: 'lastRunId', kind: 'id' },
      { name: 'lastStatus', kind: 'id' },
      { name: 'lastScore', kind: 'num' },
      { name: 'lastError', kind: 'longtext' },
      { name: 'runCount', kind: 'int' },
    ],
  },
}

/** 二级索引（表 → 列） */
const INDEXES = {
  runs: [['sourceId'], ['finishedAt']],
  schedules: [['sourceId'], ['nextRunAt']],
}

/**
 * 引用标识符
 * @param {string} dialect 方言
 * @param {string} name 名称
 * @returns {string} 带引号的标识符
 */
export function qi(dialect, name) {
  if (dialect === 'mysql') return `\`${String(name).replace(/`/g, '``')}\``

  return `"${String(name).replace(/"/g, '""')}"`
}

/**
 * 引用表名
 * @param {string} dialect 方言
 * @param {string} table 表名
 * @returns {string} 带引号的表名
 */
export function qTable(dialect, table) {
  return qi(dialect, table)
}

/**
 * 取表定义
 * @param {string} table 表名
 * @returns {object} 定义
 */
export function tableDef(table) {
  const def = TABLES[table]

  if (!def) throw new Error(`未知的表：${table}`)

  return def
}

/**
 * 列名（带引号）逗号串
 * @param {string} dialect 方言
 * @param {string} table 表名
 * @returns {string} 列串
 */
export function columnList(dialect, table) {
  return tableDef(table).columns.map((column) => qi(dialect, column.name)).join(', ')
}

/**
 * 安全解析 JSON 列
 * @param {unknown} value 原始值
 * @returns {unknown} 解析结果
 */
function parseJson(value) {
  if (value == null) return null

  if (typeof value === 'object') return value

  try {
    return JSON.parse(String(value))
  } catch {
    return null
  }
}

/**
 * 序列化单个值
 * @param {string} kind 列类型
 * @param {unknown} value JS 值
 * @returns {unknown} 入库值
 */
export function serializeValue(kind, value) {
  switch (kind) {
    case 'bool':
      return value ? 1 : 0
    case 'int':
    case 'num':
      return value == null || value === '' ? null : Number(value)
    case 'json':
      return value == null ? null : JSON.stringify(value)
    case 'port':
      return value == null || value === '' ? '' : String(value)
    default:
      return value == null ? null : String(value)
  }
}

/**
 * 反序列化单个值
 * @param {string} kind 列类型
 * @param {unknown} value 入库值
 * @returns {unknown} JS 值
 */
function deserializeValue(kind, value) {
  switch (kind) {
    case 'bool':
      return value == null ? false : Boolean(Number(value))
    case 'int':
    case 'num':
      return value == null ? null : Number(value)
    case 'json':
      return parseJson(value)
    case 'port':
      return value == null || value === '' ? '' : Number(value)
    default:
      return value == null ? null : String(value)
  }
}

/**
 * 把对象序列化成 upsert 参数（顺序 = 列定义顺序）
 * @param {string} table 表名
 * @param {object} obj 对象
 * @returns {Array<unknown>} 参数
 */
export function serializeRow(table, obj) {
  return tableDef(table).columns.map((column) => serializeValue(column.kind, obj?.[column.name]))
}

/**
 * 把数据库行反序列化成对象
 * @param {string} table 表名
 * @param {object} row 数据库行
 * @returns {object} 对象
 */
export function deserializeRow(table, row) {
  const out = {}

  for (const column of tableDef(table).columns) {
    out[column.name] = deserializeValue(column.kind, row?.[column.name])
  }

  return out
}

/**
 * 建表 DDL
 * @param {string} dialect 方言
 * @returns {Array<string>} 语句列表
 */
export function ddl(dialect) {
  const statements = []

  for (const [table, def] of Object.entries(TABLES)) {
    const lines = def.columns.map((column) => `  ${qi(dialect, column.name)} ${TYPES[dialect][column.kind]}`)

    lines.push(`  PRIMARY KEY (${def.pk.map((name) => qi(dialect, name)).join(', ')})`)

    const suffix = dialect === 'mysql' ? ' ENGINE=InnoDB DEFAULT CHARSET=utf8mb4' : ''

    statements.push(`CREATE TABLE IF NOT EXISTS ${qTable(dialect, table)} (\n${lines.join(',\n')}\n)${suffix}`)
  }

  return statements
}

/**
 * 建索引 DDL（mysql 不支持 IF NOT EXISTS，由后端容忍「已存在」错误）
 * @param {string} dialect 方言
 * @returns {Array<string>} 语句列表
 */
export function indexes(dialect) {
  const statements = []
  const guard = dialect === 'mysql' ? '' : 'IF NOT EXISTS '

  for (const [table, list] of Object.entries(INDEXES)) {
    for (const cols of list) {
      const name = `idx_${table}_${cols.join('_')}`

      statements.push(`CREATE INDEX ${guard}${qi(dialect, name)} ON ${qTable(dialect, table)} (${cols.map((column) => qi(dialect, column)).join(', ')})`)
    }
  }

  return statements
}

/**
 * upsert SQL（占位符统一 ?）
 * @param {string} dialect 方言
 * @param {string} table 表名
 * @returns {string} SQL
 */
export function upsertSql(dialect, table) {
  const def = tableDef(table)
  const cols = def.columns.map((column) => qi(dialect, column.name))
  const placeholders = def.columns.map(() => '?').join(', ')
  const pk = new Set(def.pk)
  const updates = def.columns.filter((column) => !pk.has(column.name))

  const head = `INSERT INTO ${qTable(dialect, table)} (${cols.join(', ')}) VALUES (${placeholders})`

  if (!updates.length) return head

  if (dialect === 'mysql') {
    return `${head} ON DUPLICATE KEY UPDATE ${updates.map((column) => `${qi(dialect, column.name)}=VALUES(${qi(dialect, column.name)})`).join(', ')}`
  }

  return `${head} ON CONFLICT (${def.pk.map((name) => qi(dialect, name)).join(', ')}) DO UPDATE SET ${updates.map((column) => `${qi(dialect, column.name)}=excluded.${qi(dialect, column.name)}`).join(', ')}`
}

/**
 * 表各列的类型映射
 * @param {string} table 表名
 * @returns {Record<string, string>} 列名 → kind
 */
export function columnKinds(table) {
  return Object.fromEntries(tableDef(table).columns.map((column) => [column.name, column.kind]))
}

/**
 * 局部更新 SQL（只更新 patch 里出现的列），用于单行状态推进
 * @param {string} dialect 方言
 * @param {string} table 表名
 * @param {object} patch 要更新的字段（须含主键）
 * @param {string=} pk 主键列名
 * @returns {{sql: string, params: Array<unknown>}|null} SQL 与参数；无可更新列时返回 null
 */
export function updateSql(dialect, table, patch, pk = 'id') {
  const kinds = columnKinds(table)
  const keys = Object.keys(patch ?? {}).filter((key) => key in kinds && key !== pk)

  if (!keys.length) return null

  const sets = keys.map((key) => `${qi(dialect, key)} = ?`).join(', ')
  const params = keys.map((key) => serializeValue(kinds[key], patch[key]))

  return { sql: `UPDATE ${qTable(dialect, table)} SET ${sets} WHERE ${qi(dialect, pk)} = ?`, params: [...params, patch[pk]] }
}
