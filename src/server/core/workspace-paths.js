import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export function pathKey(value) {
  const resolved = path.resolve(value)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

export function pathWithin(root, target) {
  const r = pathKey(root)
  const t = pathKey(target)
  if (t === r) return true
  const prefix = r.endsWith(path.sep) ? r : r + path.sep
  return t.startsWith(prefix)
}

export function isInternalProfileCwd(value) {
  if (!value || typeof value !== 'string') return false
  const trimmed = value.trim()
  if (!trimmed) return false
  const profileBase = path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'profiles')
  const profileKeys = [pathKey(profileBase)]
  try {
    const realProfile = pathKey(fs.realpathSync(profileBase))
    if (!profileKeys.includes(realProfile)) profileKeys.push(realProfile)
  } catch {}
  const internal = raw => {
    const key = pathKey(raw)
    if (/[\\/]\.dsh[\\/]profiles(?:$|[\\/])/i.test(key)) return true
    return profileKeys.some(p => {
      const prefix = p.endsWith(path.sep) ? p : p + path.sep
      return key === p || key.startsWith(prefix)
    })
  }
  if (internal(trimmed) || /(?:^|[\\/])\.dsh[\\/]profiles(?:$|[\\/])/i.test(trimmed)) return true
  if (!path.isAbsolute(trimmed)) return false
  try { return internal(fs.realpathSync(trimmed)) } catch { return false }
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
