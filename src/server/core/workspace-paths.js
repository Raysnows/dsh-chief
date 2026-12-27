import fs from 'node:fs'
import path from 'node:path'

export function pathKey(value) {
  const resolved = path.resolve(value)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

export function isInternalProfileCwd(value) {
  if (!value || typeof value !== 'string') return false
  const profile = pathKey(path.join(process.env.DSH_HOME || '.dsh', 'profiles'))
  const internal = raw => {
    const key = pathKey(raw)
    return key === profile || key.startsWith(profile + path.sep) || /[\\/]\.dsh[\\/]profiles(?:$|[\\/])/i.test(key)
  }
  if (internal(value.trim()) || /(?:^|[\\/])\.dsh[\\/]profiles(?:$|[\\/])/i.test(value.trim())) return true
  if (!path.isAbsolute(value)) return false
  try { return internal(fs.realpathSync(value.trim())) } catch { return false }
}

export const workspaceIdOf = w => String(w?.workspaceId || w?.id || '').trim()

function resolveWorkspaceDirs(reg, w) {
  const out = []
  const seen = new Set()
  const pushDir = (raw) => {
    if (typeof raw !== 'string') return
    const clean = raw.trim()
    if (!clean) return
    const key = process.platform === 'win32' ? path.resolve(clean).toLowerCase() : path.resolve(clean)
    if (seen.has(key)) return
    seen.add(key)
    out.push(clean)
  }
  if (!w || typeof w !== 'object') return out
  const envId = typeof w.defaultEnvironmentId === 'string' ? w.defaultEnvironmentId.trim() : ''
  if (envId && reg && reg.environments) {
    try {
      if (typeof reg.environments.mainDirectory === 'function') {
        pushDir(reg.environments.mainDirectory(envId))
      }
    } catch {}
    try {
      const env = typeof reg.environments.get === 'function' ? reg.environments.get(envId) : null
      const resources = env && Array.isArray(env.resources) ? env.resources : []
      for (const r of resources) {
        if (r && r.kind === 'dir') pushDir(r.path)
      }
    } catch {}
  }
  const inlineResources = w.environment && Array.isArray(w.environment.resources) ? w.environment.resources : []
  for (const r of inlineResources) {
    if (r && r.kind === 'dir') pushDir(r.path)
  }
  pushDir(w.path)
  pushDir(w.cwd)
  return out
}

// A mixed workspace cannot be selected by ID safely: the host chooses its own default root.
export function workspaceInfo(reg, row) {
  const dirs = resolveWorkspaceDirs(reg, row)
  let env = row?.environment
  try { if (row?.defaultEnvironmentId) env = reg?.environments?.get?.(row.defaultEnvironmentId) || env } catch {}
  const remote = [row, env, ...(Array.isArray(env?.resources) ? env.resources : [])].some(item =>
    item?.remote === true || item?.kind === 'ssh' || (item?.hostId && item.hostId !== 'local'))
  return { row, id: workspaceIdOf(row), dirs, internal: dirs.some(isInternalProfileCwd), remote }
}
