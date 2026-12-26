import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { runInNewContext } from 'node:vm'
import { fileURLToPath } from 'node:url'

const PKG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function makeTempBoardDir(prefix) {
  const dir = fs.mkdtempSync(path.join(PKG, 'tests', `.tmp-${prefix}-`))
  return dir
}

test('DSH 0.4.0-rc.1: subagent-telemetry resolves Workspace v3 environments, multi-folder & legacy path', async () => {
  const { createSubagentTelemetry } = await import('../src/server/board/subagent-telemetry.js')
  const tmpDir = makeTempBoardDir('dsh04-ws')
  try {
    const mainDir = process.platform === 'win32' ? 'D:\\Projects\\Alpha' : '/projects/alpha'
    const extraDir = process.platform === 'win32' ? 'D:\\Projects\\Alpha-Shared' : '/projects/alpha-shared'
    const profileDir = process.platform === 'win32'
      ? 'C:\\Users\\demo\\.dsh\\profiles\\desktop'
      : '/home/demo/.dsh/profiles/desktop'
    const legacyDir = process.platform === 'win32' ? 'D:\\Projects\\Legacy' : '/projects/legacy'

    const envs = new Map([
      ['env-profile', { environmentId: 'env-profile', resources: [{ kind: 'dir', path: profileDir }] }],
      ['env-alpha', {
        environmentId: 'env-alpha',
        resources: [
          { kind: 'dir', path: mainDir },
          { kind: 'dir', path: extraDir },
        ],
      }],
    ])

    const v3Rows = [
      { id: 'ws-profile', defaultEnvironmentId: 'env-profile', sessionIds: [], updatedAt: 200 },
      { id: 'ws-alpha', defaultEnvironmentId: 'env-alpha', sessionIds: ['sess-bound'], updatedAt: 100 },
    ]

    const sessionCwdMap = new Map([
      ['sess-main', mainDir],
      ['sess-extra', extraDir],
    ])

    const v3Runtime = {
      get(name) {
        if (name === 'workspaceRegistry') {
          return {
            list: () => v3Rows,
            environments: {
              mainDirectory: (id) => envs.get(id)?.resources?.find(r => r.kind === 'dir')?.path || '',
              get: (id) => envs.get(id) || null,
            },
            resolveByPath: (dir) => {
              const target = dir.toLowerCase()
              for (const w of v3Rows) {
                const md = envs.get(w.defaultEnvironmentId)?.resources?.[0]?.path || ''
                if (md.toLowerCase() === target) return w
              }
              return undefined
            },
          }
        }
        if (name === 'agents') {
          return {
            get: (sid) => sessionCwdMap.has(sid) ? { session: { header: { cwd: sessionCwdMap.get(sid) } } } : null,
          }
        }
        return null
      },
    }

    const telemetry = createSubagentTelemetry({
      hostState: { activeRuntime: v3Runtime, subagentRootMap: new Map() },
      boardFile: () => path.join(tmpDir, 'board.json'),
      boardFileFor: (id) => path.join(tmpDir, 'boards', `${id}.json`),
      boardForSession: () => ({ sessions: {} }),
      loadBoard: () => ({ sessions: {} }),
      resolveRootSessionId: (s) => s,
      sessionOf: () => null,
    })

    // sessionIds match
    assert.equal(telemetry.resolveWorkspaceIdForSession(v3Runtime, 'sess-bound'), 'ws-alpha')
    assert.equal(telemetry.getSessionCwd(v3Runtime, 'sess-bound'), mainDir)

    // resolveByPath match on main directory
    assert.equal(telemetry.resolveWorkspaceIdForSession(v3Runtime, 'sess-main'), 'ws-alpha')

    // multi-folder secondary directory match (resolveByPath returns undefined, falls back to resources scan)
    assert.equal(telemetry.resolveWorkspaceIdForSession(v3Runtime, 'sess-extra'), 'ws-alpha')

    // fallback ignores newer .dsh/profiles internal workspace
    assert.equal(telemetry.getSessionCwd(v3Runtime, 'sess-unknown'), mainDir)

    // legacy DSH 0.2/0.3 Workspace.path compatibility
    const legacyRuntime = {
      get(name) {
        if (name === 'workspaceRegistry') {
          return {
            list: () => [{ id: 'ws-legacy', path: legacyDir, sessionIds: ['sess-leg'], updatedAt: 50 }],
          }
        }
        return null
      },
    }
    assert.equal(telemetry.getSessionCwd(legacyRuntime, 'sess-leg'), legacyDir)
    assert.equal(telemetry.resolveWorkspaceIdForSession(legacyRuntime, 'sess-leg'), 'ws-legacy')
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('DSH 0.4.0-rc.1: create_simple_session uses Workspace v3 environments and skips .dsh/profiles', async () => {
  const prevDshHome = process.env.DSH_HOME
  const tmpHome = makeTempBoardDir('dsh04-home')
  process.env.DSH_HOME = tmpHome
  try {
    const { handleChiefAsk } = await import('../src/server/core/api-handlers-chief.js')
    const projectDir = process.platform === 'win32' ? 'D:\\Work\\DemoApp' : '/work/demo-app'
    const profileDir = process.platform === 'win32'
      ? 'C:\\Users\\demo\\.dsh\\profiles\\desktop'
      : '/home/demo/.dsh/profiles/desktop'
    const envs = new Map([
      ['env-p', { resources: [{ kind: 'dir', path: profileDir }] }],
      ['env-d', { resources: [{ kind: 'dir', path: projectDir }] }],
    ])
    const calls = []
    let failFirstCreate = true
    const runtime = {
      get(name) {
        if (name === 'workspaceRegistry') {
          return {
            list: () => [
              { id: 'ws-internal', defaultEnvironmentId: 'env-p', active: true },
              { id: 'ws-real', defaultEnvironmentId: 'env-d', active: false },
            ],
            environments: {
              mainDirectory: (id) => envs.get(id)?.resources?.[0]?.path || '',
              get: (id) => envs.get(id) || null,
            },
          }
        }
        if (name === 'sessionController') {
          return {
            async create(opts) {
              calls.push(opts)
              if (failFirstCreate) {
                failFirstCreate = false
                throw new Error('simulated workspaceId failure')
              }
              return { sessionId: 'sess-new-04' }
            },
          }
        }
        return null
      },
    }

    let statusCode = 0
    let payload = null
    const ctx = {
      runtime,
      boardFileFor: () => '',
      boardForSession: () => ({ sessions: {} }),
      makeChiefDeps: () => ({}),
      readBody: async () => ({ session: '', quickAction: 'create_simple_session' }),
      sendJson: (_res, code, body) => { statusCode = code; payload = body },
      markSessionActivated: () => {},
      requirePost: () => true,
    }
    await handleChiefAsk(ctx, { headers: {} }, {})
    assert.equal(statusCode, 200)
    assert.equal(payload?.ok, true)
    assert.equal(payload?.sessionId, 'sess-new-04')
    assert.deepEqual(calls, [{ workspaceId: 'ws-real' }, { cwd: projectDir }])
  } finally {
    if (prevDshHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevDshHome
    fs.rmSync(tmpHome, { recursive: true, force: true })
  }
})

test('DSH 0.4.0-rc.1: host-jobs-monitor handles job/detached & hides attached foreground commands', async () => {
  const { createHostJobsMonitor } = await import('../src/server/extensions/host-jobs-monitor.js')
  const settled = []
  const events = []
  const monitor = createHostJobsMonitor({
    resolveRootSessionId: (s) => s,
    isSessionActive: () => true,
    onJobSettled: (rec) => settled.push(rec),
    onJobEvent: (type, rec) => events.push({ type, status: rec.status, jobId: rec.jobId }),
  })

  // Foreground attached command is silently ignored across its lifecycle
  const fgReg = monitor.handleJobEvent('job/registered', {
    job: { id: 'fg-1', owner: 'root-a', attached: true, status: 'running', label: 'echo hi' },
  })
  assert.equal(fgReg.ignored, true)
  assert.equal(fgReg.reason, 'attached_foreground')
  const fgSettled = monitor.handleJobEvent('job/settled', {
    job: { id: 'fg-1', owner: 'root-a', attached: true, status: 'completed', exitCode: 0 },
  })
  assert.equal(fgSettled.ignored, true)
  assert.equal(monitor.listJobs('root-a').length, 0)
  assert.equal(settled.length, 0)

  // Promoted via job/detached (attached: false) -> tracked as running -> settled fires callback
  const det = monitor.handleJobEvent('job/detached', {
    job: { id: 'bg-1', owner: 'root-a', attached: false, status: 'running', label: 'npm test' },
  })
  assert.equal(det.ok, true)
  assert.equal(det.job.status, 'running')
  assert.equal(monitor.hasActiveJobs('root-a'), true)

  // stopping must not regress back to running on late detached event
  monitor.handleJobEvent('job/stopping', {
    job: { id: 'bg-1', owner: 'root-a', attached: false, status: 'stopping' },
  })
  const lateDet = monitor.handleJobEvent('job/detached', {
    job: { id: 'bg-1', owner: 'root-a', attached: false, status: 'running' },
  })
  assert.equal(lateDet.ignored, true)
  assert.equal(monitor.listJobs('root-a')[0].status, 'stopping')

  // Settled fires notification once
  monitor.handleJobEvent('job/settled', {
    job: { id: 'bg-1', owner: 'root-a', attached: false, status: 'completed', exitCode: 0 },
  })
  assert.equal(settled.length, 1)
  assert.equal(settled[0].jobId, 'bg-1')
  assert.equal(monitor.hasActiveJobs('root-a'), false)
  assert.equal(events.some(e => e.type === 'job/detached' && e.jobId === 'bg-1'), true)

  // Defensive listJobs filter skips attached: true rows returned by hostJobsService.list
  let subscriber = null
  monitor.attachToContext({
    inject(deps, cb) {
      assert.deepEqual(deps, ['jobs'])
      cb({
        jobs: {
          list: () => [
            { id: 'fg-list', owner: 'root-b', attached: true, status: 'running' },
            { id: 'bg-list', owner: 'root-b', attached: false, status: 'running' },
          ],
          events: { subscribe: (_opts, fn) => { subscriber = fn; return () => {} } },
        },
        effect: () => {},
      })
    },
  })
  const rowsB = monitor.listJobs('root-b')
  assert.deepEqual(rowsB.map(r => r.jobId), ['bg-list'])
  assert.equal(typeof subscriber, 'function')
  subscriber({ type: 'detached', job: { id: 'bg-sub', owner: 'root-b', attached: false, status: 'running' } })
  assert.equal(monitor.listJobs('root-b').some(r => r.jobId === 'bg-sub'), false, 'sync removes jobs absent from host list')
})

test('DSH 0.4.0-rc.1: waiting-center maps job/detached to running', async () => {
  const { createWaitingCenter } = await import('../src/server/board/waiting-center.js')
  const wc = createWaitingCenter({ bypassSessionCheck: true, memoryOnly: true })
  wc.recordDelegationStarted('s04', { delegationId: 'd04', jobId: 'j04', jobApplicable: true })
  wc.recordEvent('s04', { type: 'job/detached', delegationId: 'd04', jobId: 'j04', status: 'running' })
  const view = wc.getViewSummary('s04', { autoReconcile: false })
  assert.equal(view.items.length, 1)
  assert.equal(view.items[0].overallStatus, 'waiting')
})

test('DSH 0.4.0-rc.1: Cordis 4.3 colon service keys preferred with legacy dot fallback', () => {
  const storeSrc = fs.readFileSync(path.join(PKG, 'src/client/store.js'), 'utf8')
  const cmpSrc = fs.readFileSync(path.join(PKG, 'src/client/v3/compaction-divider.js'), 'utf8')
  const diySrc = fs.readFileSync(path.join(PKG, 'src/client/v3/diy-workshop.js'), 'utf8')
  const chiefApiSrc = fs.readFileSync(path.join(PKG, 'src/client/api/chief.js'), 'utf8')

  assert.ok(storeSrc.includes("ctx.inject(['remote:pluginManager']"), 'store.js must inject remote:pluginManager')
  assert.ok(storeSrc.includes("ctx.inject(['remote']"), 'store.js must keep remote fallback for DSH 0.3.x')
  assert.equal(storeSrc.includes("ctx.inject(['remote.pluginManager']"), false, 'store.js must not inject deprecated dot key')
  assert.ok(cmpSrc.includes("cuiCmpGetService(ctx, 'remote:session')"), 'compaction-divider.js must prefer remote:session')
  assert.ok(diySrc.includes("ctx.get('remote:pluginManager')"), 'diy-workshop.js must prefer remote:pluginManager')
  assert.ok(chiefApiSrc.includes('snap.items'), 'client chief.js must support WorkspaceBaseline.items')
})

test('R2 polish: waiting-center aliveRef/reqGenRef & build-client prop/Unicode division safety', () => {
  const wcClient = fs.readFileSync(path.join(PKG, 'src/client/v3/waiting-center.js'), 'utf8')
  assert.ok(wcClient.includes('aliveRef = React.useRef(true)'))
  assert.ok(wcClient.includes('reqGenRef = React.useRef(0)'))
  assert.ok(wcClient.indexOf('aliveRef = React.useRef(true)') < wcClient.indexOf('return null'), 'hooks must run before early return')

  const source = fs.readFileSync(path.join(PKG, 'scripts/build-client.mjs'), 'utf8')
  const start = source.indexOf('function compactModuleBody(')
  const end = source.indexOf('for (const modPath of topoOrder)', start)
  assert.ok(start >= 0 && end > start)
  const compact = runInNewContext(source.slice(start, end) + ';compactModuleBody', {}, { timeout: 1000 })

  const probes = [
    "const obj = { return: 8 }; const x = obj.return / 2; const s = `a  \n  b`; x + ':' + s",
    "const obj = { return: 10 }; const x = obj?.return / 2; const s = `c  \n  d`; x + ':' + s",
    "const obj = { typeof: 6 }; const x = obj.typeof / 2; const s = `e  \n  f`; x + ':' + s",
    "const π = 6; const x = π / 2; const s = `g  \n  h`; x + ':' + s",
  ]
  for (const probe of probes) {
    const run = code => runInNewContext(code, {}, { timeout: 1000 })
    assert.equal(run(compact(probe)), run(probe), probe)
  }
})
