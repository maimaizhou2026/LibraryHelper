import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

/**
 * 历史访问用户数（UV）去重与持久化引擎
 * 支持「Upstash Redis (Vercel KV) HyperLogLog + 本地/临时文件原子持久化」双模存储
 * 通过 L1(本地UUID) + L2(设备硬件指纹) + L3(读者证脱敏Hash) 别名归并，实现同设备/同用户唯一计数
 */

const VISITOR_STATS_FILE = path.resolve(process.cwd(), '.visitor-stats.json')
const FALLBACK_VISITOR_STATS_FILE = path.join(os.tmpdir(), 'library-helper-visitor-stats.json')
const MAX_VISITOR_ALIAS_ENTRIES = 12000
const REDIS_HLL_KEY = 'lh:visitors:uv:v1'

export interface VisitorStatsState {
  totalUniqueVisitors: number
  updatedAt: string
  aliases: Record<string, string>
}

export interface VisitorCheckInInput {
  visitorId?: string
  deviceFp?: string
  readerHash?: string
  clientIp?: string
}

export interface VisitorCheckInResult {
  uniqueVisitors: number
  isNewVisitor: boolean
  storageMode: 'redis+local' | 'local'
  updatedAt: string
}

let memoryStatsState: VisitorStatsState | null = null
let loadingStatsPromise: Promise<VisitorStatsState> | null = null
let statsFileMtimeMs = 0
let statsWriteChain: Promise<void> = Promise.resolve()

function createSafeAliasMap(raw?: Record<string, any>): Record<string, string> {
  const map: Record<string, string> = Object.create(null)
  if (raw && typeof raw === 'object') {
    for (const [k, v] of Object.entries(raw)) {
      if (
        k &&
        k !== '__proto__' &&
        k !== 'constructor' &&
        k !== 'prototype' &&
        typeof v === 'string' &&
        /^[a-z]+:[a-f0-9]{16,64}$/i.test(k) &&
        /^[a-f0-9]{16,64}$/i.test(v)
      ) {
        map[k.toLowerCase()] = v.toLowerCase()
      }
    }
  }
  return map
}

/**
 * 将前端传入的标识归一化为安全的定长 Hex 摘要（杜绝任何明文或非法字符落盘）
 */
export function normalizeVisitorHex(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  const trimmed = raw.trim().toLowerCase()
  if (!trimmed) return ''
  if (/^[a-f0-9]{16,64}$/.test(trimmed)) {
    return trimmed.slice(0, 32)
  }
  return crypto.createHash('sha256').update(`lh-uv-norm::${trimmed}`).digest('hex').slice(0, 32)
}

/**
 * 提取客户端网段前缀用于同网段设备指纹去重（仅参与单向 Hash，严禁落盘明文 IP）
 */
function extractSubnetScope(rawIp: unknown): string {
  const ip = String(rawIp || '').trim().toLowerCase()
  if (!ip || ip === '127.0.0.1' || ip === '::1' || ip === 'localhost') {
    return 'loopback'
  }
  const ipv4Match = ip.match(/(\d{1,3}\.\d{1,3}\.\d{1,3})\.\d{1,3}/)
  if (ipv4Match) {
    return `v4:${ipv4Match[1]}`
  }
  if (ip.includes(':')) {
    const parts = ip.split(':').filter(Boolean).slice(0, 3)
    return `v6:${parts.join(':')}`
  }
  return 'net'
}

function parseStatsJson(rawText: string): VisitorStatsState {
  const parsed = JSON.parse(rawText)
  const aliases = createSafeAliasMap(parsed?.aliases)
  const distinctCanonicals = new Set(Object.values(aliases)).size
  const savedCount = Math.max(0, Math.floor(Number(parsed?.totalUniqueVisitors) || 0))
  return {
    totalUniqueVisitors: Math.max(savedCount, distinctCanonicals),
    updatedAt: typeof parsed?.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
    aliases,
  }
}

async function loadVisitorStatsState(): Promise<VisitorStatsState> {
  if (loadingStatsPromise) {
    return loadingStatsPromise
  }
  loadingStatsPromise = (async () => {
    try {
      const st = await fs.stat(VISITOR_STATS_FILE)
      if (memoryStatsState && st.mtimeMs === statsFileMtimeMs) {
        return memoryStatsState
      }
      const txt = await fs.readFile(VISITOR_STATS_FILE, 'utf8')
      memoryStatsState = parseStatsJson(txt)
      statsFileMtimeMs = st.mtimeMs
      return memoryStatsState
    } catch {
      if (memoryStatsState) return memoryStatsState
    }

    try {
      const fallbackTxt = await fs.readFile(FALLBACK_VISITOR_STATS_FILE, 'utf8')
      memoryStatsState = parseStatsJson(fallbackTxt)
    } catch {
      memoryStatsState = {
        totalUniqueVisitors: 0,
        updatedAt: new Date().toISOString(),
        aliases: createSafeAliasMap(),
      }
    }
    return memoryStatsState
  })()

  try {
    return await loadingStatsPromise
  } finally {
    loadingStatsPromise = null
  }
}

async function saveVisitorStatsState(state: VisitorStatsState): Promise<void> {
  memoryStatsState = state
  const serialized = JSON.stringify(
    {
      totalUniqueVisitors: state.totalUniqueVisitors,
      updatedAt: state.updatedAt,
      aliases: state.aliases,
    },
    null,
    2
  )
  statsWriteChain = statsWriteChain.then(async () => {
    const writeAtomically = async (targetPath: string) => {
      const tmpPath = `${targetPath}.${process.pid}.tmp`
      await fs.writeFile(tmpPath, serialized, 'utf8')
      await fs.rename(tmpPath, targetPath)
    }
    try {
      await writeAtomically(VISITOR_STATS_FILE)
      const st = await fs.stat(VISITOR_STATS_FILE).catch(() => null)
      if (st) statsFileMtimeMs = st.mtimeMs
    } catch {
      try {
        await writeAtomically(FALLBACK_VISITOR_STATS_FILE)
      } catch {
        // ignore write failure in strictly read-only environments
      }
    }
  })
  return statsWriteChain
}

function getUpstashRedisConfig(): { url: string; token: string } | null {
  const url = String(
    process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL || ''
  ).trim()
  const token = String(
    process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN || ''
  ).trim()
  if (!url || !token || !/^https?:\/\//i.test(url)) return null
  return { url: url.replace(/\/+$/, ''), token }
}

async function syncWithUpstashRedis(
  canonicalId: string | null
): Promise<{ count: number; added: boolean } | null> {
  const cfg = getUpstashRedisConfig()
  if (!cfg) return null
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 2500)
  try {
    const commands = canonicalId
      ? [
          ['PFADD', REDIS_HLL_KEY, canonicalId],
          ['PFCOUNT', REDIS_HLL_KEY],
        ]
      : [['PFCOUNT', REDIS_HLL_KEY]]
    const resp = await globalThis.fetch(`${cfg.url}/pipeline`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cfg.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(commands),
      signal: controller.signal,
    })
    if (!resp.ok) return null
    const data: any = await resp.json()
    if (!Array.isArray(data)) return null
    if (canonicalId && data.length >= 2) {
      const added = Number(data[0]?.result) === 1
      const count = Math.max(0, Number(data[1]?.result) || 0)
      return { count, added }
    }
    const count = Math.max(0, Number(data[0]?.result) || 0)
    return { count, added: false }
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

function ensureAliasCapacity(aliases: Record<string, string>): void {
  const keys = Object.keys(aliases)
  if (keys.length >= MAX_VISITOR_ALIAS_ENTRIES) {
    const evictCount = Math.max(1, keys.length - MAX_VISITOR_ALIAS_ENTRIES + 200)
    for (let i = 0; i < evictCount; i++) {
      delete aliases[keys[i]]
    }
  }
}

/**
 * 记录一次访客访问并返回去重后的历史累计访问用户数（UV）
 * - 结合「L1 本地 UUID + L2 同网段硬件指纹 (netFp) + L3 读者证脱敏 Hash」三级归并去重
 * - 避免不同网络下同型号 iPhone 硬件指纹碰撞，同时保留同网段同设备无痕模式去重能力
 */
export async function recordVisitorAndGetStats(
  input: VisitorCheckInInput
): Promise<VisitorCheckInResult> {
  const state = await loadVisitorStatsState()
  const vid = normalizeVisitorHex(input.visitorId)
  const fp = normalizeVisitorHex(input.deviceFp)
  const reader = normalizeVisitorHex(input.readerHash)
  const subnetScope = extractSubnetScope(input.clientIp)
  const netFp = fp ? normalizeVisitorHex(`netfp::${subnetScope}::${fp}`) : ''

  const candidateKeys: string[] = []
  if (reader) candidateKeys.push(`reader:${reader}`)
  if (vid) candidateKeys.push(`vid:${vid}`)
  if (netFp) candidateKeys.push(`fp:${netFp}`)

  let canonicalId = ''
  for (const key of candidateKeys) {
    const existing = state.aliases[key]
    if (existing) {
      canonicalId = existing
      break
    }
  }

  let isNewLocal = false
  let aliasChanged = false

  if (candidateKeys.length > 0) {
    if (!canonicalId) {
      canonicalId = vid || netFp || reader
      isNewLocal = true
      state.totalUniqueVisitors += 1
    }

    ensureAliasCapacity(state.aliases)
    for (const key of candidateKeys) {
      if (state.aliases[key] !== canonicalId) {
        state.aliases[key] = canonicalId
        aliasChanged = true
      }
    }
  }

  const distinctCanonicals = new Set(Object.values(state.aliases)).size
  if (distinctCanonicals > state.totalUniqueVisitors) {
    state.totalUniqueVisitors = distinctCanonicals
  }

  const redisRes = await syncWithUpstashRedis(canonicalId || null)
  let isNewVisitor = isNewLocal
  let storageMode: 'redis+local' | 'local' = 'local'

  if (redisRes) {
    storageMode = 'redis+local'
    if (redisRes.count > state.totalUniqueVisitors) {
      state.totalUniqueVisitors = redisRes.count
      aliasChanged = true
    }
    isNewVisitor = isNewLocal || redisRes.added
  }

  if (isNewLocal || aliasChanged) {
    state.updatedAt = new Date().toISOString()
    await saveVisitorStatsState(state)
  }

  return {
    uniqueVisitors:
      candidateKeys.length > 0 ? Math.max(1, state.totalUniqueVisitors) : state.totalUniqueVisitors,
    isNewVisitor,
    storageMode,
    updatedAt: state.updatedAt,
  }
}
