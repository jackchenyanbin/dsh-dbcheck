/**
 * 一次性迁移脚本：把存量明文密码批量转成 AES-256-GCM 密文。
 *
 * 覆盖两处敏感落盘点：
 *   ① 数据源表 sources.password —— 一次扫描全部三种后端（sqlite / mysql / postgres）；
 *   ② store.json 里存储后端的连接密码（mysql.password / pg.password）。
 *
 * 三后端扫描规则：当前生效后端用其已解析的连接配置（含密码）直接迁移；其余后端仅在
 * 通过环境变量（DSH_DBCHECK_MYSQL_* / DSH_DBCHECK_PG_*）配置了连接信息时才尝试连接，
 * 未配置 / 无 SQLite 库文件 / 连接失败的后端跳过并给出原因，互不影响。
 *
 * 幂等：已是密文（v1: 前缀）的值自动跳过，可重复运行；只改密码，不动其它字段。
 *
 * 用法：
 *   node scripts/migrate-secrets.mjs             扫描三后端 + 迁移 store.json
 *   node scripts/migrate-secrets.mjs --dry-run   只报告待迁移数量，不改写任何数据
 *
 * 环境变量（与插件一致）：
 *   DSH_DBCHECK_DIR    数据目录（决定读哪个 store.json / secret.key / state.db）
 *   DSH_DBCHECK_STORE  当前生效后端 sqlite | mysql | postgres
 *   DSH_DBCHECK_MYSQL_* / DSH_DBCHECK_PG_*  非当前后端的连接信息（配置后才会被扫描）
 */

const dryRun = process.argv.includes('--dry-run')

// store / config / crypto 都在模块加载时读环境变量，目标由调用方（shell 或 npm script）
// 通过 DSH_DBCHECK_DIR / DSH_DBCHECK_STORE / DSH_DBCHECK_MYSQL_* / DSH_DBCHECK_PG_* 指定。
const store = await import('../lib/store.js')
const config = await import('../lib/store/config.js')

console.log(`凭据迁移${dryRun ? '（dry-run：只报告，不改写）' : ''}`)

const status = store.storeStatus()

console.log(`  当前生效后端：${status.driver} @ ${status.location}`)
console.log(`  密钥来源：${status.keySource}（env > secret.key > 自动生成）`)
console.log('  扫描全部三种后端的 sources 表：')

// ① 三后端里的数据源明文密码
const reports = await store.migrateAllBackends({ dryRun })

for (const report of reports) {
  if (report.ok) {
    console.log(`    [${report.driver}] ${report.location}：共 ${report.total} 个数据源，${dryRun ? '待迁移' : '已迁移'}明文密码 ${report.migrated} 个`)
  } else {
    console.log(`    [${report.driver}] 跳过：${report.skipped}`)
  }
}

// ② store.json 里的后端连接密码
const persisted = config.migratePersistedSecrets({ dryRun })

if (!persisted.exists) console.log('  store.json：不存在，跳过')
else if (persisted.migrated) console.log(`  store.json：${dryRun ? '待迁移' : '已迁移'}后端连接密码为密文`)
else console.log('  store.json：无需迁移（已是密文或无密码）')

console.log(dryRun
  ? '完成（dry-run：未改写任何数据）。确认无误后去掉 --dry-run 执行迁移。'
  : '完成。请务必备份密钥（DSH_DBCHECK_SECRET_KEY 或数据目录下的 secret.key），丢失将无法解密。')
