/**
 * 报告模板配置：内置多套风格预设，settings.templatePreset 记录当前套件，
 * templates 表只存用户改过的单格式覆盖。全部接口异步（存储在关系型后端）。
 */
import { clearTemplates, deleteTemplateRow, getSetting, getTemplates, saveTemplateRow, setSetting } from './store.js'
import { DEFAULT_PRESET_KEY, LEGACY_PRESET_KEYS, PRESET_MAP, REPORT_FORMATS, TEMPLATE_PRESETS } from './report.js'

/** 允许保存的格式 */
const ALLOWED = new Set(REPORT_FORMATS.map((format) => format.key))

/**
 * 当前生效的预设 key
 * @returns {Promise<string>} 预设 key
 */
export async function currentPreset() {
  const key = await getSetting('templatePreset')
  const mapped = LEGACY_PRESET_KEYS[key] ?? key

  return PRESET_MAP[mapped] ? mapped : DEFAULT_PRESET_KEY
}

/**
 * 预设清单（不含模板正文，给 UI 展示）
 * @returns {Promise<Array<object>>} 清单
 */
export async function presetList() {
  const active = await currentPreset()

  return TEMPLATE_PRESETS.map(({ key, label, desc, scene, tone, recommended }) => ({
    key, label, desc, scene, tone, recommended: Boolean(recommended), active: key === active,
  }))
}

/**
 * 某个格式当前生效的模板
 * @param {string} format 格式
 * @returns {Promise<string>} 模板
 */
export async function templateFor(format) {
  const custom = (await getTemplates())[format]

  if (typeof custom === 'string' && custom.trim()) return custom

  return PRESET_MAP[await currentPreset()].templates[format] ?? ''
}

/**
 * 模板清单（含默认值与是否自定义）
 * @returns {Promise<Array<object>>} 清单
 */
export async function templateList() {
  const custom = await getTemplates()
  const preset = PRESET_MAP[await currentPreset()]
  const out = []

  for (const format of REPORT_FORMATS) {
    out.push({
      ...format,
      body: await templateFor(format.key),
      defaultBody: preset.templates[format.key] ?? '',
      customized: typeof custom[format.key] === 'string' && Boolean(custom[format.key].trim()),
    })
  }

  return out
}

/**
 * 切换整套预设（清掉单格式覆盖，保证整组风格一致）
 * @param {string} key 预设 key
 * @returns {Promise<object>} 切换结果
 */
export async function selectPreset(key) {
  const next = LEGACY_PRESET_KEYS[key] ?? key

  if (!PRESET_MAP[next]) throw new Error('不支持的模板风格')

  await setSetting('templatePreset', next)
  await clearTemplates()

  return { preset: next, templates: await templateList(), presets: await presetList() }
}

/**
 * 保存单格式模板
 * @param {string} format 格式
 * @param {string} body 模板内容
 * @returns {Promise<object>} 保存后的模板
 */
export async function saveTemplate(format, body) {
  if (!ALLOWED.has(format)) throw new Error('不支持的模板格式')
  if (typeof body !== 'string' || !body.trim()) throw new Error('模板内容不能为空')
  if (!/\{\{\s*content\s*\}\}/.test(body)) throw new Error('模板必须保留 {{content}} 占位，否则报告正文不会出现')
  if (body.length > 200_000) throw new Error('模板太长（上限 200KB）')

  await saveTemplateRow(format, body)

  return (await templateList()).find((item) => item.key === format)
}

/**
 * 恢复当前预设的单格式模板
 * @param {string} format 格式
 * @returns {Promise<object>} 恢复后的模板
 */
export async function resetTemplate(format) {
  if (!ALLOWED.has(format)) throw new Error('不支持的模板格式')

  await deleteTemplateRow(format)

  return (await templateList()).find((item) => item.key === format)
}
