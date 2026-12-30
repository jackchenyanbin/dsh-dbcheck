/**
 * 凭据加密：用 AES-256-GCM 对「数据源连接密码」与「存储后端连接密码」做可逆加密。
 *
 * 巡检时服务端仍要还原真实密码去连库，所以必须是可逆加密而非单向哈希。
 * 安全边界在于「密文与密钥分离」：密文落库 / 落 store.json，密钥另有来源，
 * 单独拷走数据库文件、备份或误提交进 Git 都拿不到明文。
 *
 * 密钥分层解析（优先级从高到低，首次自动生成兜底）：
 *   1. 环境变量 DSH_DBCHECK_SECRET_KEY —— 64 位 hex（32 字节）、32 字节 base64，或任意口令（scrypt 派生）；
 *   2. 数据目录下 secret.key 文件（base64 的 32 字节，权限 0600）；
 *   3. 首次运行 crypto.randomBytes(32) 自动生成并写入 secret.key。
 *
 * 密文格式：v1:<keyId>:<base64(iv)>:<base64(authTag)>:<base64(ciphertext)>（以 : 分隔，共 5 段）。
 * 对无 v1: 前缀的存量明文原样返回，实现向后兼容与惰性迁移。
 *
 * 本模块刻意不 import config.js：config.js 会反向 import 本模块，若在模块加载期
 * 形成环、又访问本模块的 let 绑定会触发 TDZ；密钥目录按同一 env 规则独立冻结即可。
 */
import { randomBytes, createCipheriv, createDecipheriv, scryptSync } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

/** 密文版本前缀，便于将来换算法 */
const PREFIX = 'v1'

/** 当前密钥标识，便于轮换与多密钥共存 */
const KEY_ID = 'k1'

/** GCM 推荐的 96 位随机 IV */
const IV_LEN = 12

/** AES-256 密钥长度（字节） */
const KEY_LEN = 32

/** 密钥目录：与 config.js 的 DATA_DIR 同一套 env 规则，模块加载时冻结保证时序一致 */
const KEY_DIR = process.env.DSH_DBCHECK_DIR || path.join(homedir(), '.dsh', 'dsh-dbcheck')

/** 缓存已解析的主密钥，避免每次加解密都读文件 */
let cachedKey = null

/** 主密钥来源（env / file / generated），供启动日志与设置页展示 */
let cachedSource = ''

/**
 * 密钥文件路径
 * @returns {string} 路径
 */
function keyFilePath() {
  return path.join(KEY_DIR, 'secret.key')
}

/**
 * 把环境变量里的密钥素材归一成 32 字节：hex / base64 直接用，其它当口令走 scrypt 派生
 * @param {string} raw 原始素材
 * @returns {Buffer} 32 字节密钥
 */
function normalizeKeyMaterial(raw) {
  const text = String(raw).trim()

  if (/^[0-9a-fA-F]{64}$/.test(text)) return Buffer.from(text, 'hex')

  const decoded = Buffer.from(text, 'base64')

  if (decoded.length === KEY_LEN) return decoded

  return scryptSync(text, 'dsh-dbcheck-secret', KEY_LEN)
}

/**
 * 解析并缓存主密钥：env → secret.key 文件 → 首次自动生成
 * @returns {Buffer} 32 字节密钥
 */
function loadKey() {
  if (cachedKey) return cachedKey

  const fromEnv = process.env.DSH_DBCHECK_SECRET_KEY

  if (fromEnv && String(fromEnv).trim()) {
    cachedKey = normalizeKeyMaterial(fromEnv)
    cachedSource = 'env'

    return cachedKey
  }

  const file = keyFilePath()

  try {
    if (existsSync(file)) {
      const decoded = Buffer.from(readFileSync(file, 'utf8').trim(), 'base64')

      if (decoded.length === KEY_LEN) {
        cachedKey = decoded
        cachedSource = 'file'

        return cachedKey
      }
    }
  } catch {
    // 读不到就落到自动生成分支
  }

  const generated = randomBytes(KEY_LEN)

  try {
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, generated.toString('base64'), { encoding: 'utf8', mode: 0o600 })

    try {
      chmodSync(file, 0o600)
    } catch {
      // Windows 等不支持 POSIX 权限时忽略，文件本身已落在私有数据目录
    }
  } catch {
    // 写不进文件也先在内存里用：不阻断当前流程，但重启后无法解密（应保证数据目录可写）
  }

  cachedKey = generated
  cachedSource = 'generated'

  return cachedKey
}

/**
 * 判断一个值是否已是本模块产出的密文
 * @param {unknown} value 值
 * @returns {boolean} 是否密文
 */
export function isEncrypted(value) {
  return typeof value === 'string' && value.startsWith(`${PREFIX}:`)
}

/**
 * 加密一段明文密码；空值透传，已是密文则不二次加密
 * @param {string} plain 明文
 * @returns {string} 密文（或原样返回的空值 / 已加密值）
 */
export function encryptSecret(plain) {
  if (plain === undefined || plain === null || plain === '') return plain

  const text = String(plain)

  if (isEncrypted(text)) return text

  const iv = randomBytes(IV_LEN)
  const cipher = createCipheriv('aes-256-gcm', loadKey(), iv)
  const encrypted = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()])

  return [PREFIX, KEY_ID, iv.toString('base64'), cipher.getAuthTag().toString('base64'), encrypted.toString('base64')].join(':')
}

/**
 * 解密密文；无 v1: 前缀的存量明文原样返回（向后兼容）
 * @param {string} value 密文或明文
 * @returns {string} 明文
 */
export function decryptSecret(value) {
  if (value === undefined || value === null || value === '') return value

  const text = String(value)

  if (!isEncrypted(text)) return text

  const parts = text.split(':')

  if (parts.length !== 5) return text

  const [, , ivPart, tagPart, dataPart] = parts

  try {
    const decipher = createDecipheriv('aes-256-gcm', loadKey(), Buffer.from(ivPart, 'base64'))

    decipher.setAuthTag(Buffer.from(tagPart, 'base64'))

    return Buffer.concat([decipher.update(Buffer.from(dataPart, 'base64')), decipher.final()]).toString('utf8')
  } catch {
    // 密钥不匹配或密文被篡改：明确报错，好过拿密文当密码去连库
    throw new Error('密码解密失败：密钥不匹配或密文已损坏（若更换过密钥或数据目录，请检查 DSH_DBCHECK_SECRET_KEY / secret.key）')
  }
}

/**
 * 主密钥来源，供启动日志与设置页展示（不含密钥本身）
 * @returns {'env'|'file'|'generated'} 来源
 */
export function keySource() {
  loadKey()

  return cachedSource
}
