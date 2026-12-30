/**
 * 存储后端自检：默认对 SQLite 后端跑一遍数据源 / 历史 / 规则 / 模板 / 设置 / 计划的
 * 增删改查、并发 upsert 与整状态重建，断言持久化与查询正确。
 *
 * 若设置了 DSH_DBCHECK_STORE=mysql|postgres 及对应连接环境变量，则改测该后端；
 * 连接不可用时明确失败（CI 无外部服务时应保持默认 sqlite）。
 *
 * 用法：node scripts/store-smoke.mjs
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

// 状态隔离：store 在模块加载时读环境变量，必须先于 import 设置
if (!process.env.DSH_DBCHECK_STORE || process.env.DSH_DBCHECK_STORE === 'sqlite') {
  process.env.DSH_DBCHECK_STORE = 'sqlite'
  process.env.DSH_DBCHECK_DIR = mkdtempSync(join(tmpdir(), 'dsh-dbcheck-store-'))
}

const store = await import('../lib/store.js')

let failed = 0

/**
 * 断言
 * @param {boolean} condition 条件
 * @param {string} message 说明
 */
function ok(condition, message) {
  if (condition) {
    console.log(`  ✓ ${message}`)
    return
  }

  failed += 1
  console.error(`  ✗ ${message}`)
}

console.log(`存储后端：${store.storeDriver()}`)

console.log('数据源')
{
  const saved = await store.upsertSource({ name: '订单中心', type: 'mysql', host: '10.0.0.1', port: 3306, user: 'root', password: 'secret', database: 'orders' }, 'src_fixed1')

  ok(saved.id === 'src_fixed1' && saved.passwordSet === true && saved.password === undefined, '新增数据源脱敏且带 passwordSet')

  const full = await store.getSource('src_fixed1')

  ok(full.password === 'secret' && full.port === 3306, 'getSource 返回含密码与数字端口')

  // 编辑时密码留空应沿用旧值
  const edited = await store.upsertSource({ id: 'src_fixed1', name: '订单中心 · 生产', type: 'mysql', host: '10.0.0.1', port: '', password: '' }, 'src_ignored')

  ok(edited.name === '订单中心 · 生产' && edited.passwordSet === true, '编辑保留旧密码')
  ok((await store.getSource('src_fixed1')).port === '', '空端口存为空串')

  await store.upsertSource({ name: '报表库', type: 'sqlite', file: '/tmp/report.db' }, 'src_fixed2')

  const list = await store.listSources()

  ok(list.length === 2, '数据源列表 2 条')
  ok((await store.findSource('订单'))?.id === 'src_fixed1', 'findSource 按名称命中')
  ok((await store.findSource('10.0.0.1'))?.id === 'src_fixed1', 'findSource 按 host 命中')
}

console.log('凭据加密')
{
  const crypto = await import('../lib/store/crypto.js')
  const cipher = crypto.encryptSecret('p@ssw0rd-中文')

  ok(cipher.startsWith('v1:') && cipher !== 'p@ssw0rd-中文', '密文带 v1 前缀且不同于明文')
  ok(crypto.isEncrypted(cipher) && !crypto.isEncrypted('legacy-plain'), 'isEncrypted 只认密文')
  ok(crypto.decryptSecret(cipher) === 'p@ssw0rd-中文', '密文可还原为原始密码')
  ok(crypto.encryptSecret(cipher) === cipher, '已加密值不会被二次加密')
  ok(crypto.decryptSecret('legacy-plain') === 'legacy-plain', '存量明文原样返回（向后兼容）')
  ok(crypto.encryptSecret('') === '' && crypto.decryptSecret(undefined) === undefined, '空值直接透传')

  let tamperThrew = false

  try {
    crypto.decryptSecret(`${cipher.slice(0, -4)}AAAA`)
  } catch {
    tamperThrew = true
  }

  ok(tamperThrew, '密文被篡改时解密抛错')

  // 落库确实是密文：getSource 还原明文，但直查库列应为 v1: 且不含明文
  await store.upsertSource({ name: '加密源', type: 'mysql', host: '10.9.9.9', port: 3306, user: 'u', password: 'topsecret', database: 'd' }, 'src_enc1')

  ok((await store.getSource('src_enc1')).password === 'topsecret', 'getSource 返回解密后的明文密码')
  ok((await store.listSources()).every((item) => !('password' in item)), '数据源列表脱敏不含 password 键')

  if (store.storeDriver() === 'sqlite') {
    try {
      const { DatabaseSync } = await import('node:sqlite')
      const raw = new DatabaseSync(join(process.env.DSH_DBCHECK_DIR, 'state.db'), { readOnly: true })
      const row = raw.prepare('SELECT password FROM sources WHERE id = ?').get('src_enc1')

      raw.close()

      ok(typeof row?.password === 'string' && row.password.startsWith('v1:') && !row.password.includes('topsecret'), '落库的 password 列是密文而非明文')
    } catch (error) {
      ok(false, `落库密文直查失败：${error.message}`)
    }
  }

  // store.json 里的存储后端连接密码同样加密落盘、读回还原
  const config = await import('../lib/store/config.js')

  config.persistStoreConfig({ driver: 'mysql', mysql: { host: 'h', port: 3306, user: 'u', password: 'storepass', database: 'd' } })

  const rawJson = readFileSync(join(process.env.DSH_DBCHECK_DIR, 'store.json'), 'utf8')

  ok(rawJson.includes('v1:') && !rawJson.includes('storepass'), 'store.json 落盘的连接密码是密文')
  ok(config.readPersistedStore()?.mysql?.password === 'storepass', 'readPersistedStore 还原存储后端密码')

  // 一次性迁移：把存量明文密码就地转密文（sqlite 直插一条明文行模拟历史数据）
  if (store.storeDriver() === 'sqlite') {
    const { DatabaseSync } = await import('node:sqlite')
    const dbPath = join(process.env.DSH_DBCHECK_DIR, 'state.db')
    const writer = new DatabaseSync(dbPath)

    writer.prepare('INSERT INTO sources (id, name, type, host, port, user, database, file, diskPath, ssl, note, password, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run('src_legacy', '存量源', 'mysql', '10.7.7.7', '3306', 'u', 'd', '', '', 0, '', 'legacy-plain', Date.now(), Date.now())
    writer.close()

    const dry = await store.migrateSourceSecrets({ dryRun: true })

    ok(dry.migrated >= 1, 'migrateSourceSecrets dry-run 统计到待迁移明文')
    ok((await store.getSource('src_legacy')).password === 'legacy-plain', 'dry-run 不改写，明文仍在')

    const done = await store.migrateSourceSecrets()

    ok(done.migrated >= 1, 'migrateSourceSecrets 执行报告已迁移数量')

    const after = new DatabaseSync(dbPath, { readOnly: true })
    const col = after.prepare('SELECT password FROM sources WHERE id = ?').get('src_legacy')

    after.close()

    ok(typeof col?.password === 'string' && col.password.startsWith('v1:') && !col.password.includes('legacy-plain'), '迁移后库列变为密文')
    ok((await store.getSource('src_legacy')).password === 'legacy-plain', '迁移后 getSource 仍还原原始明文')
    ok((await store.migrateSourceSecrets()).migrated === 0, '迁移幂等：重跑不再迁移')

    await store.removeSource('src_legacy')
  }

  // store.json 迁移：先写明文再迁移（覆盖 dry-run / 执行 / 幂等 / 还原）
  const storeFile = join(process.env.DSH_DBCHECK_DIR, 'store.json')

  writeFileSync(storeFile, `${JSON.stringify({ driver: 'mysql', mysql: { host: 'h', port: 3306, user: 'u', password: 'plainstore', database: 'd' } }, null, 2)}\n`, 'utf8')

  ok(config.migratePersistedSecrets({ dryRun: true }).migrated === true, 'migratePersistedSecrets dry-run 报告待迁移')
  ok(readFileSync(storeFile, 'utf8').includes('plainstore'), 'store.json dry-run 不改写')
  ok(config.migratePersistedSecrets().migrated === true, 'migratePersistedSecrets 执行迁移')

  const migratedJson = readFileSync(storeFile, 'utf8')

  ok(migratedJson.includes('v1:') && !migratedJson.includes('plainstore'), 'store.json 迁移后为密文')
  ok(config.readPersistedStore()?.mysql?.password === 'plainstore', 'store.json 迁移后读回还原')
  ok(config.migratePersistedSecrets().migrated === false, 'store.json 迁移幂等：已是密文跳过')

  // secretsStatus + migrateAllBackends：明文计数 → 全量扫描三后端迁移 → 计数归零（sqlite）
  if (store.storeDriver() === 'sqlite') {
    const { DatabaseSync } = await import('node:sqlite')
    const dbPath = join(process.env.DSH_DBCHECK_DIR, 'state.db')
    const writer = new DatabaseSync(dbPath)

    writer.prepare('INSERT INTO sources (id, name, type, host, port, user, database, file, diskPath, ssl, note, password, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run('src_plain2', '明文源', 'mysql', '10.6.6.6', '3306', 'u', 'd', '', '', 0, '', 'plain-pass', Date.now(), Date.now())
    writer.close()

    const before = await store.secretsStatus()

    ok(before && before.plaintext === 1 && before.encrypted === 2, 'secretsStatus 统计出 1 个明文、2 个已加密')

    const all = await store.migrateAllBackends()
    const sqliteReport = all.find((item) => item.driver === 'sqlite')

    ok(Array.isArray(all) && all.length === 3, 'migrateAllBackends 返回三后端报告')
    ok(sqliteReport?.ok === true && sqliteReport.migrated === 1, 'migrateAllBackends 迁移当前 sqlite 后端的明文')
    ok(all.filter((item) => item.driver !== 'sqlite' && item.ok === false && item.skipped).length === 2, '未配置的 mysql/pg 跳过而非尝试连接')

    const after = await store.secretsStatus()

    ok(after && after.plaintext === 0 && after.encrypted === 3, 'migrateAllBackends 后 secretsStatus 明文归零')
    ok((await store.getSource('src_plain2')).password === 'plain-pass', 'migrateAllBackends 后 getSource 仍还原明文')

    await store.removeSource('src_plain2')
  }
}

console.log('巡检历史')
{
  const run = await store.addRun({
    id: 'run_1',
    sourceId: 'src_fixed1',
    name: '订单中心',
    type: 'mysql',
    host: '10.0.0.1',
    port: 3306,
    database: 'orders',
    version: 'MySQL 8.0.34',
    startedAt: Date.now() - 1200,
    finishedAt: Date.now(),
    durationMs: 1200,
    score: 87,
    grade: 'low',
    gradeLabel: '良好',
    counts: { high: 1, medium: 2, low: 3, info: 4 },
    dimensions: [{ key: 'performance', label: '性能', score: 90, counts: { high: 0, medium: 0, low: 0, info: 0 } }],
    findings: [{ ruleId: 'MYSQL-BUF-01', title: '缓冲池偏小', severity: 'high', detail: 'd', evidence: 'e'.repeat(2000), fixSql: 'SELECT 1'.repeat(600) }],
    metrics: [{ label: 'QPS', value: 120 }],
    sections: [{ title: '容量', rows: [{ name: '数据', value: '1GB' }] }],
    warnings: ['提示一'],
    logs: Array.from({ length: 120 }, (_, index) => ({ at: index, level: 'info', message: `第 ${index} 条` })),
    summary: '订单中心 健康评分 87 分（良好）',
    demo: false,
  })

  ok(run.status === 'success', 'addRun 标记 success')
  ok(run.logs.length === 80, '日志裁剪到最近 80 条')
  ok(run.findings[0].fixSql.length <= 2000 && run.findings[0].evidence.length <= 1200, '风险项字段截断')

  const fetched = await store.getRun('run_1')

  ok(fetched.score === 87 && fetched.counts.high === 1, 'getRun 数值与 JSON 往返')
  ok(fetched.port === 3306 && fetched.host === '10.0.0.1', 'getRun 保留 host/port（报告依赖）')
  ok(Array.isArray(fetched.findings) && fetched.findings[0].ruleId === 'MYSQL-BUF-01', 'getRun findings 数组往返')
  ok(Array.isArray(fetched.sections) && fetched.sections[0].title === '容量', 'getRun sections 数组往返')

  await store.addRun({ id: 'run_2', sourceId: 'src_fixed1', name: '订单中心', type: 'mysql', finishedAt: Date.now() + 1000, score: 91, grade: 'healthy', gradeLabel: '健康', counts: { high: 0, medium: 0, low: 0, info: 0 }, dimensions: [], findings: [], metrics: [], sections: [], warnings: [], logs: [], summary: 's', demo: false, startedAt: Date.now() })
  await store.addFailedRun({ id: 'run_3', sourceId: 'src_fixed2', name: '报表库', type: 'sqlite', startedAt: Date.now(), finishedAt: Date.now(), error: '连接超时', trigger: 'schedule', scheduleId: 'sch_x' })

  const all = await store.listRuns()

  ok(all.length === 3, '历史列表 3 条')
  ok(all[0].id === 'run_2', '历史按完成时间倒序')
  ok(all.every((item) => item.findings === undefined && item.sections === undefined), '历史摘要不含大字段')

  const bySource = await store.listRuns('src_fixed1')

  ok(bySource.length === 2 && bySource.every((item) => item.sourceId === 'src_fixed1'), '按数据源过滤历史')

  const failedRun = await store.getRun('run_3')

  ok(failedRun.status === 'failed' && failedRun.error === '连接超时' && failedRun.trigger === 'schedule', '失败记录保留现场')
  ok((await store.latestRun('src_fixed1')).id === 'run_2', 'latestRun 取最近一次')

  ok(await store.removeRun('run_3'), 'removeRun 返回已删除')
  ok(!(await store.removeRun('run_3')), 'removeRun 重复删除返回 false')
}

console.log('规则覆盖')
{
  await store.setRuleOverride('MYSQL-BUF-01', { severity: 'high' })
  await store.setRuleOverride('MYSQL-PK-01', { enabled: false })

  let overrides = await store.getRuleOverrides()

  ok(overrides['MYSQL-BUF-01'].severity === 'high' && overrides['MYSQL-BUF-01'].enabled === undefined, '只改等级不带 enabled')
  ok(overrides['MYSQL-PK-01'].enabled === false, '停用规则 enabled=false')

  await store.setRuleOverride('MYSQL-BUF-01', { severity: 'low' })
  overrides = await store.getRuleOverrides()

  ok(overrides['MYSQL-BUF-01'].severity === 'low', '覆盖项可更新')

  await store.deleteRuleOverride('MYSQL-PK-01')
  overrides = await store.getRuleOverrides()

  ok(overrides['MYSQL-PK-01'] === undefined && overrides['MYSQL-BUF-01'].severity === 'low', '删除单条覆盖项')

  await store.clearRuleOverrides()

  ok(Object.keys(await store.getRuleOverrides()).length === 0, '清空全部覆盖项')
}

console.log('模板与设置')
{
  await store.saveTemplateRow('markdown', '# {{content}}')
  await store.saveTemplateRow('html', '<div>{{content}}</div>')

  let templates = await store.getTemplates()

  ok(templates.markdown === '# {{content}}' && Object.keys(templates).length === 2, '模板保存与读取')

  await store.deleteTemplateRow('markdown')
  templates = await store.getTemplates()

  ok(templates.markdown === undefined && templates.html !== undefined, '删除单格式模板')

  await store.setSetting('templatePreset', 'enterprise')

  ok((await store.getSetting('templatePreset')) === 'enterprise', '设置项读写')
  ok((await store.getSetting('nope')) === undefined, '缺失设置返回 undefined')

  await store.clearTemplates()

  ok(Object.keys(await store.getTemplates()).length === 0, '清空模板')
}

console.log('定时计划')
{
  const schedule = {
    id: 'sch_1', name: '每天巡检', sourceId: 'src_fixed1', enabled: true, mode: 'daily', time: '09:00',
    weekdays: [1, 3, 5], intervalMinutes: 60, at: null, persist: true, catchUp: false, note: '',
    createdAt: Date.now(), updatedAt: Date.now(), nextRunAt: Date.now() + 3_600_000, lastRunAt: null,
    lastRunId: null, lastStatus: null, lastScore: null, lastError: null, runCount: 0,
  }

  await store.upsertScheduleRow(schedule)

  const row = await store.getScheduleRow('sch_1')

  ok(row.mode === 'daily' && Array.isArray(row.weekdays) && row.weekdays.join() === '1,3,5', '计划 JSON 列往返')
  ok(row.enabled === true && row.persist === true && row.catchUp === false, '计划布尔列往返')
  ok(typeof row.nextRunAt === 'number' && row.nextRunAt > Date.now(), '计划时间戳为数字')

  await store.updateScheduleRunState('sch_1', { lastStatus: 'success', lastScore: 88, runCount: 1, lastRunAt: Date.now() })

  const updated = await store.getScheduleRow('sch_1')

  ok(updated.lastStatus === 'success' && updated.lastScore === 88 && updated.runCount === 1, '局部更新运行状态')
  ok(updated.name === '每天巡检' && updated.weekdays.join() === '1,3,5', '局部更新不动其它列')

  ok((await store.listScheduleRows()).length === 1, '计划列表 1 条')
  ok(await store.removeScheduleRow('sch_1'), '删除计划')
  ok((await store.listScheduleRows()).length === 0, '计划已清空')
}

console.log('级联与并发')
{
  // src_fixed1 仍有 run_1 / run_2 两条历史，删除数据源应级联清掉
  ok(await store.removeSource('src_fixed1'), '删除数据源')
  ok((await store.listRuns('src_fixed1')).length === 0, '删除数据源级联清历史')
  ok((await store.getSource('src_fixed1')) === undefined, '数据源已删除')

  // 并发 upsert：同一主键并行写，最后应只剩一行
  await store.upsertSource({ name: '并发基准', type: 'mysql', host: 'h', port: 1, user: 'u', password: 'p', database: 'd' }, 'src_concurrent')
  await Promise.all(Array.from({ length: 20 }, (_, index) => store.upsertSource({ id: 'src_concurrent', name: `并发 ${index}`, type: 'mysql', host: 'h', port: 1, user: 'u', password: 'p', database: 'd' }, 'src_ignored')))
  const concurrent = await store.listSources()

  ok(concurrent.filter((item) => item.id === 'src_concurrent').length === 1, '并发 upsert 只保留一行')
}

console.log('整状态重建')
{
  const state = await store.readState()

  ok(state.version === 1 && Array.isArray(state.sources) && Array.isArray(state.runs), 'readState 结构完整')
  ok(state.templatePreset === 'enterprise', 'readState 带模板预设')
}

console.log('存储状态与运行时切换')
{
  await store.initStore()

  const status = store.storeStatus()

  ok(status.driver === store.storeDriver() && status.driver === 'sqlite', 'storeStatus 驱动与 storeDriver 一致')
  ok(typeof status.location === 'string' && status.location.endsWith('state.db'), 'storeStatus 位置指向 SQLite 库文件')
  ok(status.initialized === true, 'initStore 后标记为已初始化')
  ok(!('password' in status) && !('password' in (status.conn ?? {})), 'storeStatus 不含密码字段')

  // 造一条数据，切换后应留在原库、不出现在新库
  await store.upsertSource({ name: '切换前', type: 'mysql', host: 'h', port: 1, user: 'u', password: 'p', database: 'd' }, 'src_before_switch')

  const altFile = join(process.env.DSH_DBCHECK_DIR, 'alt-state.db')
  const result = await store.switchStoreBackend({ driver: 'sqlite', sqlite: { file: altFile } })

  ok(result.driver === 'sqlite' && result.needsRestart === true, 'switchStoreBackend 返回新后端与重启提示')
  ok(store.dataDir() === altFile, '切换后位置指向新库文件')
  ok((await store.listSources()).length === 0, '新库为空（数据不自动迁移）')

  await store.upsertSource({ name: '切换后', type: 'mysql', host: 'h', port: 1, user: 'u', password: 'p', database: 'd' }, 'src_after_switch')

  ok((await store.listSources()).some((item) => item.id === 'src_after_switch'), '新库可正常写入')

  // 失败自动回退：目标库路径不可创建（父路径是普通文件）
  const blocker = join(process.env.DSH_DBCHECK_DIR, 'blocker')

  writeFileSync(blocker, 'x')

  const badConfig = { driver: 'sqlite', sqlite: { file: join(blocker, 'state.db') } }
  let threw = false

  try {
    await store.switchStoreBackend(badConfig)
  } catch {
    threw = true
  }

  ok(threw, '切换到不可用后端会抛错')
  ok(store.dataDir() === altFile, '失败后仍停留在原后端（自动回退）')
  ok((await store.listSources()).some((item) => item.id === 'src_after_switch'), '回退后原存储数据仍可用')

  // testStoreBackend 只验证不改动现网
  let testThrew = false

  try {
    await store.testStoreBackend(badConfig)
  } catch {
    testThrew = true
  }

  ok(testThrew, 'testStoreBackend 对不可用后端抛错')

  await store.testStoreBackend({ driver: 'sqlite', sqlite: { file: join(process.env.DSH_DBCHECK_DIR, 'probe.db') } })

  ok(store.dataDir() === altFile, 'testStoreBackend 不改变现网后端')

  // reloadStoreBackend：重新读取磁盘 store.json 并热替换，不回写
  const storeFile = join(process.env.DSH_DBCHECK_DIR, 'store.json')
  const reloadFile = join(process.env.DSH_DBCHECK_DIR, 'reload-state.db')

  writeFileSync(storeFile, JSON.stringify({ driver: 'sqlite', sqlite: { file: reloadFile } }))

  const reloaded = await store.reloadStoreBackend()

  ok(reloaded.driver === 'sqlite' && reloaded.needsRestart === false, 'reloadStoreBackend 返回新后端且不需重启')
  ok(reloaded.changed === true && store.dataDir() === reloadFile, '重载后位置指向磁盘配置的新库')

  await store.upsertSource({ name: '重载后', type: 'mysql', host: 'h', port: 1, user: 'u', password: 'p', database: 'd' }, 'src_after_reload')

  ok((await store.listSources()).some((item) => item.id === 'src_after_reload'), '重载后新库可正常写入')

  // 重载失败自动回退：磁盘配置指向不可用库（父路径是普通文件）
  writeFileSync(storeFile, JSON.stringify({ driver: 'sqlite', sqlite: { file: join(blocker, 'state.db') } }))

  let reloadThrew = false

  try {
    await store.reloadStoreBackend()
  } catch {
    reloadThrew = true
  }

  ok(reloadThrew, '重载到不可用后端会抛错')
  ok(store.dataDir() === reloadFile, '重载失败后仍停留在原后端（自动回退）')
}

await store.closeStore()

if (process.env.DSH_DBCHECK_DIR?.includes('dsh-dbcheck-store-')) {
  rmSync(process.env.DSH_DBCHECK_DIR, { recursive: true, force: true })
}

if (failed) {
  console.error(`\n${failed} 项存储自检未通过`)
  process.exit(1)
}

console.log('\n存储自检全部通过')
