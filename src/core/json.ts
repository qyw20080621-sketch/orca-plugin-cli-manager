import type { HostErrorCode, JsonValue } from 'orca/worker'

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

/** Error carrying an Orca HostErrorCode so panels receive structured errors. */
export class PluginActionError extends Error {
  readonly code: HostErrorCode

  constructor(code: HostErrorCode, message: string) {
    super(message)
    this.name = 'PluginActionError'
    this.code = code
  }
}

/** Rejects objects containing prototype-pollution keys anywhere in the tree. */
export function assertNoForbiddenKeys(value: unknown, pathLabel = 'input'): void {
  if (value === null || typeof value !== 'object') {
    return
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      assertNoForbiddenKeys(value[i], `${pathLabel}[${i}]`)
    }
    return
  }
  const proto = Object.getPrototypeOf(value)
  if (proto !== null && proto !== Object.prototype) {
    throw new PluginActionError('invalid_params', `${pathLabel} must be a plain object`)
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_KEYS.has(key)) {
      throw new PluginActionError('invalid_params', `Forbidden key "${key}" in ${pathLabel}`)
    }
    assertNoForbiddenKeys((value as Record<string, unknown>)[key], `${pathLabel}.${key}`)
  }
}

/** Converts any value into strict JSON with zero `undefined` properties or non-finite numbers. */
export function toStrictJson<T>(value: T): T {
  const converted = convertJsonValue(value)
  return converted as T
}

function convertJsonValue(value: unknown): JsonValue {
  if (value === null || value === undefined) {
    return null
  }
  if (typeof value === 'boolean' || typeof value === 'string') {
    return value
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null
  }
  if (Array.isArray(value)) {
    return value.map((item) => convertJsonValue(item))
  }
  if (typeof value === 'object') {
    const out: Record<string, JsonValue> = {}
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_KEYS.has(key) || val === undefined) {
        continue
      }
      out[key] = convertJsonValue(val)
    }
    return out
  }
  return String(value)
}

export function normalizeVersionString(raw: string | null | undefined): string | null {
  if (!raw) return null
  const trimmed = raw.trim()
  const match = trimmed.match(/(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/)
  if (match) return match[1]
  const cleaned = trimmed.replace(/^v/i, '')
  return cleaned.length > 0 ? cleaned : null
}

/** Compares two semver strings: returns -1 if a < b, 0 if equal, 1 if a > b. */
export function compareVersions(aRaw: string | null, bRaw: string | null): number {
  const aNorm = normalizeVersionString(aRaw)
  const bNorm = normalizeVersionString(bRaw)
  if (!aNorm && !bNorm) return 0
  if (!aNorm) return -1
  if (!bNorm) return 1

  const [aCore, aPre] = aNorm.split('-', 2)
  const [bCore, bPre] = bNorm.split('-', 2)
  const aParts = aCore.split('.').map((n) => Number.parseInt(n, 10) || 0)
  const bParts = bCore.split('.').map((n) => Number.parseInt(n, 10) || 0)
  const maxLen = Math.max(aParts.length, bParts.length)

  for (let i = 0; i < maxLen; i += 1) {
    const av = aParts[i] ?? 0
    const bv = bParts[i] ?? 0
    if (av !== bv) return av < bv ? -1 : 1
  }

  if (!aPre && bPre) return 1
  if (aPre && !bPre) return -1
  if (aPre && bPre && aPre !== bPre) {
    return aPre < bPre ? -1 : 1
  }
  return 0
}
