/**
 * 访客唯一标识与设备指纹生成引擎（替代 Web 环境不可获取的硬件 MAC 地址）
 * 采用「L1 本地持久化 UUID + L2 硬件渲染设备指纹 + L3 读者证脱敏哈希」三级复合标识
 * 全程仅输出定长不可逆 Hex 摘要，严格遵循 Zero-PII 隐私保护规范
 */

const VISITOR_UUID_STORAGE_KEY = 'lh_visitor_uuid_v1'
const DEVICE_FP_STORAGE_KEY = 'lh_device_fp_v1'
const VISITOR_COOKIE_NAME = 'lh_vid'
const HASH_SALT = 'LibraryHelper::VisitorUV::v1'

let cachedDeviceFp = ''

export interface CompositeVisitorIdentity {
  visitorId: string
  deviceFp: string
  readerHash: string
}

/**
 * 确定性 128-bit (32位 Hex) 多通道雪崩哈希函数
 * 兼容 HTTPS、局域网 HTTP 非安全上下文与 Node.js 测试环境
 */
export function hashVisitorToken(rawInput: string): string {
  const text = `${HASH_SALT}::${String(rawInput || '')}`
  const seeds = [0x811c9dc5, 0x9e3779b9, 0x85ebca6b, 0xc2b2ae35]
  const primes = [0x01000193, 0x165667b1, 0x27d4eb2d, 0x045d9f3b]

  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    for (let lane = 0; lane < 4; lane++) {
      let h = seeds[lane] ^ (code + lane * 0x9e37)
      h = Math.imul(h, primes[lane])
      h ^= h >>> 15
      h = Math.imul(h, 0x2c1b3c6d ^ (lane * 0x1111))
      h ^= h >>> 13
      seeds[lane] = h >>> 0
    }
  }

  return seeds.map((n) => (n >>> 0).toString(16).padStart(8, '0')).join('')
}

export function isValidVisitorHexToken(val: unknown): val is string {
  return typeof val === 'string' && /^[a-f0-9]{16,64}$/i.test(val.trim())
}

function readCookieValue(name: string): string {
  if (typeof document === 'undefined' || !document.cookie) return ''
  const parts = document.cookie.split(';')
  for (const part of parts) {
    const [k, v] = part.trim().split('=')
    if (k === name && v) {
      try {
        return decodeURIComponent(v.trim())
      } catch {
        return v.trim()
      }
    }
  }
  return ''
}

function writeCookieValue(name: string, value: string): void {
  if (typeof document === 'undefined') return
  try {
    const maxAge = 365 * 24 * 60 * 60
    document.cookie = `${name}=${encodeURIComponent(value)}; path=/; max-age=${maxAge}; SameSite=Lax`
  } catch {
    // ignore cookie error
  }
}

function generateRandomHex32(): string {
  if (typeof globalThis.crypto !== 'undefined' && typeof globalThis.crypto.getRandomValues === 'function') {
    const bytes = new Uint8Array(16)
    globalThis.crypto.getRandomValues(bytes)
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
  }
  const randSeed = `${Date.now()}::${Math.random()}::${Math.random()}`
  return hashVisitorToken(randSeed)
}

/**
 * L1: 获取或生成本地持久化匿名访客 UUID（localStorage + Cookie 双重备份互愈）
 */
export function getOrCreatePersistentVisitorUuid(): string {
  try {
    const fromLs = typeof localStorage !== 'undefined' ? localStorage.getItem(VISITOR_UUID_STORAGE_KEY) || '' : ''
    const fromCookie = readCookieValue(VISITOR_COOKIE_NAME)
    const existing = [fromLs.trim().toLowerCase(), fromCookie.trim().toLowerCase()].find((v) =>
      isValidVisitorHexToken(v)
    )
    if (existing) {
      if (typeof localStorage !== 'undefined' && fromLs !== existing) {
        localStorage.setItem(VISITOR_UUID_STORAGE_KEY, existing)
      }
      if (fromCookie !== existing) {
        writeCookieValue(VISITOR_COOKIE_NAME, existing)
      }
      return existing
    }

    const created = generateRandomHex32()
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(VISITOR_UUID_STORAGE_KEY, created)
    }
    writeCookieValue(VISITOR_COOKIE_NAME, created)
    return created
  } catch {
    return generateRandomHex32()
  }
}

function extractWebglHardwareSignature(): string {
  if (typeof document === 'undefined') return 'no-dom'
  try {
    const canvas = document.createElement('canvas')
    const gl =
      (canvas.getContext('webgl') as WebGLRenderingContext | null) ||
      (canvas.getContext('experimental-webgl') as WebGLRenderingContext | null)
    if (!gl) return 'no-webgl'
    const dbg = gl.getExtension('WEBGL_debug_renderer_info')
    const vendor = dbg ? String(gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) || '') : String(gl.getParameter(gl.VENDOR) || '')
    const renderer = dbg
      ? String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) || '')
      : String(gl.getParameter(gl.RENDERER) || '')
    try {
      gl.getExtension('WEBGL_lose_context')?.loseContext()
    } catch {
      // ignore context release error
    }
    return `${vendor}::${renderer}`
  } catch {
    return 'webgl-err'
  }
}

function extractCanvasRenderSignature(): string {
  if (typeof document === 'undefined') return 'no-canvas'
  try {
    const canvas = document.createElement('canvas')
    canvas.width = 180
    canvas.height = 40
    const ctx = canvas.getContext('2d')
    if (!ctx) return 'no-2d'
    ctx.textBaseline = 'alphabetic'
    ctx.fillStyle = '#0f766e'
    ctx.fillRect(8, 4, 80, 22)
    ctx.fillStyle = '#f8fafc'
    ctx.font = '14px sans-serif'
    ctx.fillText('LibraryHelper-UV-浙杭', 4, 20)
    ctx.strokeStyle = '#f59e0b'
    ctx.beginPath()
    ctx.arc(140, 20, 12, 0, Math.PI * 1.65)
    ctx.stroke()
    return canvas.toDataURL().slice(-96)
  } catch {
    return 'canvas-err'
  }
}

/**
 * L2: 计算设备硬件与浏览器图形特征指纹（同设备跨正常/无痕窗口保持一致）
 * 结果缓存在内存中，杜绝重复计算阻塞 UI 主线程
 */
export function computeDeviceFingerprint(): string {
  if (cachedDeviceFp && isValidVisitorHexToken(cachedDeviceFp)) {
    return cachedDeviceFp
  }
  try {
    if (typeof localStorage !== 'undefined') {
      const saved = (localStorage.getItem(DEVICE_FP_STORAGE_KEY) || '').trim().toLowerCase()
      if (isValidVisitorHexToken(saved)) {
        cachedDeviceFp = saved
        return saved
      }
    }
  } catch {
    // ignore storage read error
  }

  const nav: any = typeof navigator !== 'undefined' ? navigator : {}
  const scr: any = typeof screen !== 'undefined' ? screen : {}
  const rawScreenW = Number(scr.width || 0)
  const rawScreenH = Number(scr.height || 0)
  // 旋转无关的物理分辨率归一化（长边 x 短边）
  const normScreen = `${Math.max(rawScreenW, rawScreenH)}x${Math.min(rawScreenW, rawScreenH)}`
  const dpr = typeof window !== 'undefined' ? Number(window.devicePixelRatio || 1).toFixed(2) : '1.00'
  const tz =
    typeof Intl !== 'undefined' ? String(Intl.DateTimeFormat().resolvedOptions().timeZone || '') : 'Asia/Shanghai'

  const traits = [
    `platform:${String(nav.platform || '')}`,
    `cores:${Number(nav.hardwareConcurrency || 0)}`,
    `mem:${Number(nav.deviceMemory || 0)}`,
    `touch:${Number(nav.maxTouchPoints || 0)}`,
    `screen:${normScreen}x${Number(scr.colorDepth || 24)}@${dpr}`,
    `lang:${String(nav.language || '')}`,
    `tz:${tz}`,
    `gpu:${extractWebglHardwareSignature()}`,
    `canvas:${extractCanvasRenderSignature()}`,
  ].join('|')

  const fpHash = hashVisitorToken(`device-fp::${traits}`)
  cachedDeviceFp = fpHash
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(DEVICE_FP_STORAGE_KEY, fpHash)
    }
  } catch {
    // ignore storage write error
  }
  return fpHash
}

/**
 * L3: 若用户已在本地登录过浙图或杭图读者证，提取单向脱敏读者哈希（跨设备同人去重）
 */
export function computeReaderAccountHash(explicitAccount?: string): string {
  const direct = String(explicitAccount || '')
    .trim()
    .toUpperCase()
  if (direct.length >= 4) {
    return hashVisitorToken(`reader-account::${direct}`)
  }
  if (typeof localStorage === 'undefined') return ''
  const keys = ['lh_zjlib_cred', 'lh_hzlib_cred', 'lh_cred_zjlib', 'lh_cred_hzlib']
  for (const key of keys) {
    try {
      const raw = localStorage.getItem(key)
      if (!raw) continue
      const parsed = JSON.parse(raw)
      const account = String(parsed?.account || '')
        .trim()
        .toUpperCase()
      if (account.length >= 4) {
        return hashVisitorToken(`reader-account::${account}`)
      }
    } catch {
      // ignore malformed JSON
    }
  }
  return ''
}

/**
 * 获取前端三级复合访客唯一标识
 */
export function getCompositeVisitorIdentity(explicitAccount?: string): CompositeVisitorIdentity {
  return {
    visitorId: getOrCreatePersistentVisitorUuid(),
    deviceFp: computeDeviceFingerprint(),
    readerHash: computeReaderAccountHash(explicitAccount),
  }
}
