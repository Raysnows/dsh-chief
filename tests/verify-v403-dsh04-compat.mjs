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
      { id: 'ws-profile', defaultEnvironmentId: 'env-profile', sessionIds: ['sess-profile'], updatedAt: 200 },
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

    // Directory hints must never serve as a session binding.
    assert.equal(telemetry.getSessionCwd(v3Runtime, 'sess-unknown'), '')

    assert.equal(telemetry.resolveWorkspaceIdForSession(v3Runtime, 'sess-unknown'), '')
    assert.equal(telemetry.resolveWorkspaceIdForSession(v3Runtime, 'sess-profile'), '')
    assert.notEqual(telemetry.getSessionCwd(v3Runtime, 'sess-profile'), profileDir)

    const { resolveSessionWorkspaceCwd, persistChiefImagesToWorkspace } = await import('../src/server/core/state-media.js')
    const unbound = { getSessionCwd: sid => telemetry.getSessionCwd(v3Runtime, sid) }
    assert.equal(resolveSessionWorkspaceCwd(unbound, 'sess-unknown'), '')
    const prevHome = process.env.DSH_HOME
    const prevChiefDir = process.env.DSH_CHIEF_DATA_DIR
    try {
      process.env.DSH_HOME = tmpDir
      delete process.env.DSH_CHIEF_DATA_DIR
      const uploads = ['sess-unknown', 'sess-other'].map(sid =>
        persistChiefImagesToWorkspace(unbound, sid, [{ mediaType: 'image/png', data: 'YQ==' }])[0].path)
      assert.ok(uploads.every(p => p.startsWith(path.join(tmpDir, 'chief', 'uploads') + path.sep)))
      assert.notEqual(path.dirname(uploads[0]), path.dirname(uploads[1]))
      assert.equal(resolveSessionWorkspaceCwd(unbound, 'sess-other'), '')
      // Verify DSH_CHIEF_DATA_DIR override & rootId bucketing
      const customDataDir = path.join(tmpDir, 'custom-chief-data')
      process.env.DSH_CHIEF_DATA_DIR = customDataDir
      const rootResolver = {
        getSessionCwd: () => '',
        resolveRootSessionId: s => s.startsWith('child-') ? 'root-shared' : s,
      }
      const p1 = persistChiefImagesToWorkspace(rootResolver, 'child-1', [{ mediaType: 'image/png', data: 'YQ==' }])[0].path
      const p2 = persistChiefImagesToWorkspace(rootResolver, 'child-2', [{ mediaType: 'image/png', data: 'YQ==' }])[0].path
      assert.ok(p1.startsWith(path.join(customDataDir, 'uploads') + path.sep))
      assert.equal(path.dirname(p1), path.dirname(p2))
    } finally {
      if (prevHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prevHome
      if (prevChiefDir === undefined) delete process.env.DSH_CHIEF_DATA_DIR
      else process.env.DSH_CHIEF_DATA_DIR = prevChiefDir
    }
    const alias = path.join(mainDir, 'alias')
    sessionCwdMap.set('alias', alias)
    const reg = v3Runtime.get('workspaceRegistry')
    const override = id => ({ get: name => name === 'workspaceRegistry'
      ? { ...reg, resolveByPath: () => id } : v3Runtime.get(name) })
    for (const id of ['ws-profile', 'deleted']) {
      assert.equal(telemetry.resolveWorkspaceIdForSession(override(id), 'alias'), '')
    }
    const mixed = path.join(mainDir, 'mixed')
    const mixedSub = path.join(mixed, 'src')
    v3Rows.push({ id: 'mixed', environment: { resources: [{ kind: 'dir', path: profileDir }, { kind: 'dir', path: mixed }] }, sessionIds: ['mixed-bound'] })
    sessionCwdMap.set('mixed-cwd', mixed)
    sessionCwdMap.set('mixed-sub', mixedSub)
    for (const sid of ['mixed-bound', 'mixed-cwd', 'mixed-sub']) {
      assert.equal(telemetry.resolveWorkspaceIdForSession(v3Runtime, sid), '')
      assert.equal(telemetry.getSessionCwd(v3Runtime, sid), '')
    }
    const mainSub = path.join(mainDir, 'sub')
    sessionCwdMap.set('sess-main-sub', mainSub)
    v3Rows.push({ id: 'remote', path: mainDir, hostId: 'ssh', sessionIds: [] })
    for (const sid of ['sess-main', 'sess-main-sub']) {
      assert.equal(telemetry.resolveWorkspaceIdForSession(v3Runtime, sid), '')
      assert.equal(telemetry.getSessionCwd(v3Runtime, sid), '')
    }
    assert.equal(telemetry.resolveWorkspaceIdForSession(override('ws-alpha'), 'sess-main-sub'), '')
    assert.equal(telemetry.getSessionCwd(override('ws-alpha'), 'sess-main-sub'), '')
    assert.equal(telemetry.resolveWorkspaceIdForSession(v3Runtime, 'sess-bound'), 'ws-alpha')

    // isInternalProfileCwd must resolve symlink/junction DSH_HOME and trimmed leading whitespace
    const { isInternalProfileCwd } = await import('../src/server/core/workspace-paths.js')
    const realHome = path.join(tmpDir, 'real-home')
    const realProfile = path.join(realHome, 'profiles', 'desktop')
    const linkHome = path.join(tmpDir, 'link-home')
    fs.mkdirSync(realProfile, { recursive: true })
    fs.symlinkSync(realHome, linkHome, process.platform === 'win32' ? 'junction' : 'dir')
    const prevDshHomeSym = process.env.DSH_HOME
    try {
      process.env.DSH_HOME = linkHome
      assert.equal(isInternalProfileCwd(realProfile), true)
      process.env.DSH_HOME = realHome
      assert.equal(isInternalProfileCwd(' ' + path.join(linkHome, 'profiles', 'desktop')), true)
    } finally {
      if (prevDshHomeSym === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prevDshHomeSym
    }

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
            get: id => id === 'hidden' ? { id, defaultEnvironmentId: 'env-p' } : null,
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
    calls.length = 0
    ctx.readBody = async () => ({ quickAction: 'create_simple_session', workspaceId: 'ws-internal' })
    await handleChiefAsk(ctx, { headers: {} }, {})
    assert.equal(statusCode, 400)
    assert.equal(calls.length, 0)
    for (const input of [{ workspaceId: 'hidden' }, { cwd: profileDir }, { cwd: profileDir, workspaceId: 'ws-real' }]) {
      ctx.readBody = async () => ({ quickAction: 'create_simple_session', ...input })
      await handleChiefAsk(ctx, { headers: {} }, {})
      assert.equal(statusCode, 400)
      assert.equal(payload.code, 'INTERNAL_WORKSPACE')
      assert.equal(calls.length, 0)
    }
    failFirstCreate = true
    ctx.readBody = async () => ({ quickAction: 'create_simple_session', workspaceId: 'deleted' })
    await handleChiefAsk(ctx, { headers: {} }, {})
    assert.equal(statusCode, 200)
    assert.deepEqual(calls, [{ workspaceId: 'deleted' }, {}])
    assert.equal(payload.workspaceId, undefined)
    assert.equal(payload.cwd, undefined)

    // list() returns stale clean row while get() returns internal row -> must reject 400
    calls.length = 0
    const staleListCtx = {
      ...ctx,
      runtime: {
        get(name) {
          if (name === 'workspaceRegistry') {
            return {
              list: () => [{ id: 'ws-stale', defaultEnvironmentId: 'env-d' }],
              get: id => id === 'ws-stale' ? { id, defaultEnvironmentId: 'env-p' } : null,
              environments: {
                mainDirectory: id => envs.get(id)?.resources?.[0]?.path || '',
                get: id => envs.get(id) || null,
              },
            }
          }
          return runtime.get(name)
        },
      },
      readBody: async () => ({ quickAction: 'create_simple_session', workspaceId: 'ws-stale' }),
    }
    await handleChiefAsk(staleListCtx, { headers: {} }, {})
    assert.equal(statusCode, 400)
    assert.equal(payload.code, 'INTERNAL_WORKSPACE')
    assert.equal(calls.length, 0)

    // Registry non-empty with only internal workspaces + empty request -> must reject 400 instead of create({})
    const onlyInternalCtx = {
      ...ctx,
      runtime: {
        get(name) {
          if (name === 'workspaceRegistry') {
            return {
              list: () => [{ id: 'ws-only-internal', defaultEnvironmentId: 'env-p', active: true }],
              environments: {
                mainDirectory: id => envs.get(id)?.resources?.[0]?.path || '',
                get: id => envs.get(id) || null,
              },
            }
          }
          return runtime.get(name)
        },
      },
      readBody: async () => ({ quickAction: 'create_simple_session' }),
    }
    await handleChiefAsk(onlyInternalCtx, { headers: {} }, {})
    assert.equal(statusCode, 400)
    assert.equal(payload.code, 'INTERNAL_WORKSPACE')
    assert.equal(calls.length, 0)

    // Multi-root workspace: explicit valid secondary cwd must survive workspaceId fallback
    const secondaryDir = process.platform === 'win32' ? 'D:\\Work\\DemoApp-Shared' : '/work/demo-app-shared'
    calls.length = 0
    failFirstCreate = true
    const multiCtx = {
      ...ctx,
      runtime: {
        get(name) {
          if (name === 'workspaceRegistry') {
            return {
              list: () => [{
                id: 'ws-multi',
                environment: { resources: [{ kind: 'dir', path: projectDir }, { kind: 'dir', path: secondaryDir }] },
              }],
            }
          }
          return runtime.get(name)
        },
      },
      readBody: async () => ({ quickAction: 'create_simple_session', workspaceId: 'ws-multi', cwd: secondaryDir }),
    }
    await handleChiefAsk(multiCtx, { headers: {} }, {})
    assert.equal(statusCode, 200)
    assert.deepEqual(calls, [{ workspaceId: 'ws-multi' }, { cwd: secondaryDir }])
    assert.equal(payload.cwd, secondaryDir)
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
  monitor.handleJobEvent('job/detached', { job: { id: 'bg-1', owner: 'root-a', attached: false } })
  assert.equal(events.filter(e => e.type === 'job/detached').length, 1)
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
  monitor.handleJobEvent('job/progress', { job: { id: 'bg-1', owner: 'root-a', status: 'running' } })
  assert.equal(monitor.listJobs('root-a')[0].status, 'settled')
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

test('DSH 0.4.0-rc.1: conversation-scroll-marks contract & canvas anti-flicker hardening', () => {
  const panelSrc = fs.readFileSync(path.join(PKG, 'src/client/components/Panel.js'), 'utf8')
  const baseCss = fs.readFileSync(path.join(PKG, 'src/client/styles/base.js'), 'utf8')
  const homeSrc = fs.readFileSync(path.join(PKG, 'src/client/simple/home.js'), 'utf8')
  const ambientSrc = fs.readFileSync(path.join(PKG, 'src/client/v3/styles/ambient.js'), 'utf8')
  const waveSrc = fs.readFileSync(path.join(PKG, 'src/client/v3/wave-field.js'), 'utf8')
  const shellSrc = fs.readFileSync(path.join(PKG, 'src/client/v3/shell.js'), 'utf8')

  // Imperative DSH 0.4.0 scroll marks + view-area marks + cleanup
  assert.ok(panelSrc.includes("scroller.setAttribute('data-conversation-overscroll', 'none')"))
  assert.ok(panelSrc.includes("scroller.setAttribute('data-conversation-scroll-anchor', 'none')"))
  assert.ok(panelSrc.includes("scroller.setAttribute('data-dnb-chief-conv-active', '1')"))
  assert.ok(panelSrc.includes("content.setAttribute('data-dnb-chief-conv-active', '1')"))
  assert.ok(panelSrc.includes("node.setAttribute('data-dnb-chief-view-area', '1')"))
  assert.ok(panelSrc.includes("area.removeAttribute('data-dnb-chief-view-area')"))
  assert.ok(panelSrc.includes("scroller.removeAttribute('data-dnb-chief-conv-active')"))
  assert.ok(panelSrc.includes("content.removeAttribute('data-dnb-chief-conv-active')"))
  assert.ok(panelSrc.includes("'data-composer-overlay'"), 'Panel.js must set DSH 0.4.0-rc.1 data-composer-overlay')
  const storeSrc = fs.readFileSync(path.join(PKG, 'src/client/store.js'), 'utf8')
  assert.ok(storeSrc.includes('[data-dockkit-host]'), 'store.js must exclude DSH 0.4.0-rc.1 [data-dockkit-host]')

  // Dual-channel CSS hides composer seat and width handles, keeps non-glass opaque
  assert.ok(baseCss.includes('[data-width-handle]'))
  assert.ok(baseCss.includes('[data-composer-seat]'))
  assert.ok(baseCss.includes('data-dnb-chief-conv-active="1"'))
  assert.ok(baseCss.includes('data-dnb-chief-view-area="1"'))
  assert.equal(baseCss.includes('.dnb-page:has(.dnb-panel.cui-v3-host:not([data-dnb-skin="custom"]))'), false)
  assert.equal(baseCss.includes('height: calc(var(--dsh-conversation-viewport-height, 100%) - var(--dsh-composer-height, 0px))'), false)

  // Anti-flicker canvas hardening (Chromium 149 / Skia Graphite >2048px tile corruption guard)
  assert.ok(homeSrc.includes('badStreak >= 2'))
  assert.ok(ambientSrc.includes('transition: opacity 260ms ease'))
  assert.equal(ambientSrc.includes('mask-image'), false, 'ambient.js must not trigger full-screen CSS mask-image compositor pass')
  assert.ok(waveSrc.includes('Math.abs(w - width) <= 1 && Math.abs(hgt - height) <= 1'))
  assert.ok(waveSrc.includes('resizeRafId = requestAnimationFrame'))
  const dimMatch = waveSrc.match(/const MAX_CANVAS_BACKING_DIM\s*=\s*(\d+)/)
  assert.ok(dimMatch && Number(dimMatch[1]) < 2048, 'MAX_CANVAS_BACKING_DIM must be strictly below 2048px')
  assert.ok(waveSrc.includes('willReadFrequently: true'), 'wave-field.js canvases must use willReadFrequently: true')
  assert.ok(waveSrc.includes("ctx.globalCompositeOperation = 'destination-out'"), 'wave-field.js must apply top fade via destination-out')
  assert.ok(shellSrc.includes("ensureHeadStyleTag('dnb-chief-simple-style'"), 'shell.js must hoist simpleStyle into <head>')
  assert.equal(shellSrc.includes("h('style', null, simpleStyle)"), false, 'shell.js must not emit inline <style> inside .c4-root')
})

test('DSH 0.4.0-rc.1: real Chromium layout, stacking & hit-test gate for ConversationChiefView', async (t) => {
  const os = await import('node:os')
  const { spawn } = await import('node:child_process')
  const browserCandidates = [
    process.env.CHROME_PATH,
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  ].filter(Boolean)
  const browserPath = browserCandidates.find(p => fs.existsSync(p))
  if (!browserPath) {
    t.skip('No local Chromium/Edge binary found')
    return
  }

  const { expandLightThemeSelectors } = await import('../src/client/styles/theme.js')
  const { CSS_BASE } = await import('../src/client/styles/base.js')
  const { CSS_CUI_V3 } = await import('../src/client/v3/styles.js')

  const host04Css = `
    html, body { margin: 0; padding: 0; height: 100%; overflow: hidden; }
    .dsh-root { display: flex; flex-direction: column; height: 100vh; width: 100vw; }
    .dsh-header { height: 76px; flex: none; background: #14161b; }
    .dsh-body {
      position: relative; display: flex; flex: 1; flex-direction: column; min-height: 0;
      --dsh-chat-content-width: 760px;
      --dsh-chat-end-inset: 348px;
      --dsh-composer-height: 152px;
      --dsh-conversation-viewport-height: 644px;
    }
    .dsh-scroll {
      display: flex; flex: 1; flex-direction: column; min-height: 0;
      margin-right: 2px; padding-inline-end: var(--dsh-chat-end-inset);
      overflow-y: auto; scrollbar-gutter: stable;
    }
    .dsh-view-area { display: flex; flex: 1 0 auto; flex-direction: column; min-height: auto; }
    .dsh-composer-seat {
      display: flex; flex: none; flex-direction: column;
      position: sticky; bottom: 0; margin-top: auto; z-index: 9;
      will-change: transform; height: 152px; background: #1b1d24;
    }
    .dsh-width-handle { position: absolute; top: 0; bottom: 0; z-index: 0; width: 10px; }
    .dsh-width-handle[data-side="left"] { left: 200px; }
    .dsh-width-handle[data-side="right"] { right: 200px; }
  `

  const chiefCss = [
    '@layer dsh-base, dsh-v3;',
    '@layer dsh-base {\n' + expandLightThemeSelectors(CSS_BASE) + '\n}',
    '@layer dsh-v3 {\n' + expandLightThemeSelectors(CSS_CUI_V3) + '\n}',
  ].join('\n')

  const html = `<!doctype html><html data-ds-theme-source="dark"><head><meta charset="utf-8">
    <style>${host04Css}</style>
    <style>${chiefCss}</style>
  </head><body>
    <div class="dsh-root" data-phase="active">
      <div class="dsh-header"></div>
      <div class="dsh-body" data-conversation-content="" data-dnb-chief-conv-active="1">
        <div class="dsh-scroll" data-conversation-scroll="" data-dnb-chief-conv-active="1" data-conversation-overscroll="none" data-conversation-scroll-anchor="none">
          <aside id="unrelated" style="position:absolute;height:17px"></aside>
          <div data-slot-factory-children="conversation.content:views" style="display:contents">
            <div data-slot="conversation.session" style="display:contents">
              <div data-slot-item="" style="display:contents">
                <div class="dsh-view-area" data-dnb-chief-view-area="1">
                  <div data-slot="conversation.view" style="display:contents">
                    <div data-slot-item="" style="display:contents">
                      <div class="dnb-page dnb-conv-page" data-conversation-composer-overlay="" data-dnb-conv-view="1">
                        <div class="dnb-panel dnb-main cui-v3-host" data-dnb-skin="starlight" data-cui-theme="prism" data-cui-host-glass="0">
                          <div class="cui-root" style="height:3000px">Chief content</div>
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
          <div class="dsh-composer-seat" data-composer-seat="">HOST COMPOSER</div>
        </div>
        <div class="dsh-width-handle" data-width-handle="left" data-side="left"></div>
        <div class="dsh-width-handle" data-width-handle="right" data-side="right"></div>
      </div>
    </div>
  </body></html>`

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chief-dsh04-geo-'))
  const proc = spawn(browserPath, [
    '--headless=new', '--no-sandbox', '--disable-dev-shm-usage',
    '--remote-debugging-port=0', '--disable-gpu', '--no-first-run',
    '--no-default-browser-check', '--disable-extensions',
    `--user-data-dir=${tmpDir}`, 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] })

  let ws = null
  try {
    const port = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('DevTools timeout')), 12000)
      let buf = ''
      proc.stderr.on('data', chunk => {
        buf += chunk.toString()
        const m = buf.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//)
        if (m) { clearTimeout(timer); resolve(Number(m[1])) }
      })
      proc.once('exit', code => { clearTimeout(timer); reject(new Error(`Browser exit ${code}`)) })
    })
    const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
    const pageTarget = targets.find(x => x.type === 'page')
    ws = new WebSocket(pageTarget.webSocketDebuggerUrl)
    await new Promise((res, rej) => {
      ws.addEventListener('open', res, { once: true })
      ws.addEventListener('error', rej, { once: true })
    })
    let seq = 0
    const pending = new Map()
    ws.addEventListener('message', ev => {
      const msg = JSON.parse(String(ev.data))
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject, timer } = pending.get(msg.id)
        clearTimeout(timer)
        pending.delete(msg.id)
        if (msg.error) reject(new Error(msg.error.message))
        else resolve(msg.result)
      }
    })
    const send = (method, params = {}) => new Promise((resolve, reject) => {
      const id = ++seq
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`CDP timeout ${method}`)) }, 10000)
      pending.set(id, { resolve, reject, timer })
      ws.send(JSON.stringify({ id, method, params }))
    })
    await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 720, deviceScaleFactor: 1, mobile: false })
    await send('Page.enable')
    await send('Page.navigate', { url: 'data:text/html;charset=utf-8,' + encodeURIComponent(html) })
    await new Promise(r => setTimeout(r, 250))

    const evalJs = async (expression) => {
      const res = await send('Runtime.evaluate', { expression, returnByValue: true })
      if (res.exceptionDetails) throw new Error(res.exceptionDetails.text)
      return res.result.value
    }

    const active = await evalJs(`(() => {
      const body = document.querySelector('[data-conversation-content]');
      const scroll = document.querySelector('[data-conversation-scroll]');
      const viewArea = document.querySelector('.dsh-view-area');
      const convPage = document.querySelector('.dnb-conv-page');
      const panel = document.querySelector('.dnb-panel');
      const composer = document.querySelector('[data-composer-seat]');
      const leftH = document.querySelector('[data-width-handle="left"]');
      const rightH = document.querySelector('[data-width-handle="right"]');
      const hitLeft = document.elementsFromPoint(205, 300).map(e => e.className || e.tagName);
      const hitBottom = document.elementsFromPoint(640, 680).map(e => e.className || e.tagName);
      const slotFactory = document.querySelector('[data-slot-factory-children]');
      const cs = el => getComputedStyle(el);
      const opaqueBg = cs(convPage).backgroundColor;
      const rootBg = cs(panel).backgroundColor;
      return {
        bodyH: body.getBoundingClientRect().height,
        scrollPadEnd: cs(scroll).paddingInlineEnd,
        scrollMarginRight: cs(scroll).marginRight,
        scrollOverflowY: cs(scroll).overflowY,
        slotFactoryDisplay: cs(slotFactory).display,
        siblingH: document.querySelector("#unrelated").getBoundingClientRect().height,
        viewAreaH: viewArea.getBoundingClientRect().height,
        viewAreaMinH: cs(viewArea).minHeight,
        viewAreaFlexShrink: cs(viewArea).flexShrink,
        viewAreaOverflow: cs(viewArea).overflow,
        viewAreaMarked: viewArea.getAttribute('data-dnb-chief-view-area'),
        slotItemDisplays: Array.from(document.querySelectorAll('[data-slot-item]')).map(e => cs(e).display),
        convPageZ: cs(convPage).zIndex,
        convPageIso: cs(convPage).isolation,
        convPageH: convPage.getBoundingClientRect().height,
        opaqueBg,
        rootBg,
        composerDisplay: cs(composer).display,
        leftHDisplay: cs(leftH).display,
        rightHDisplay: cs(rightH).display,
        hitLeft,
        hitBottom,
      };
    })()`)

    assert.equal(active.composerDisplay, 'none', 'host composer seat must be hidden')
    assert.equal(active.leftHDisplay, 'none', 'left width handle must be hidden')
    assert.equal(active.rightHDisplay, 'none', 'right width handle must be hidden')
    assert.equal(active.slotFactoryDisplay, 'contents', 'slot-factory anchor must keep display:contents')
    assert.equal(active.scrollPadEnd, '0px', 'host end reserve padding must be cleared')
    assert.equal(active.scrollMarginRight, '0px', 'host scroll margin-right must be cleared')
    assert.equal(active.siblingH, 17)
    assert.equal(active.viewAreaH, active.bodyH, 'viewArea must match viewport height, not 3000px content')
    assert.equal(active.viewAreaMinH, '0px')
    assert.equal(active.viewAreaFlexShrink, '1')
    assert.equal(active.viewAreaOverflow, 'hidden')
    assert.equal(active.viewAreaMarked, '1')
    assert.deepEqual(active.slotItemDisplays, ['contents', 'contents'], 'slot-item anchors must keep display:contents')
    assert.equal(active.convPageZ, '2')
    assert.equal(active.convPageIso, 'isolate')
    assert.equal(active.convPageH, active.bodyH)
    assert.ok(!/^rgba\([^,]+,[^,]+,[^,]+,\s*0\)/.test(active.opaqueBg) && active.opaqueBg !== 'transparent', `convPage non-glass bg must be opaque, got ${active.opaqueBg}`)
    assert.ok(!active.hitLeft.some(c => String(c).includes('width-handle')), 'left handle must not intercept hits')
    assert.ok(!active.hitBottom.some(c => String(c).includes('composer-seat')), 'composer seat must not intercept hits')

    // Host glass opt-in turns convPage transparent cleanly
    const glassBg = await evalJs(`(() => {
      document.querySelector('.dnb-panel').setAttribute('data-cui-host-glass', '1');
      return getComputedStyle(document.querySelector('.dnb-conv-page')).backgroundColor;
    })()`)
    assert.equal(glassBg, 'rgba(0, 0, 0, 0)', 'convPage must be transparent when hostGlass=1')

    const legacy = await evalJs(`(() => {
      const wrap = document.querySelector('.dsh-view-area')
      const page = wrap.querySelector('.dnb-conv-page')
      wrap.removeAttribute('data-dnb-chief-view-area')
      wrap.parentElement.removeAttribute('data-dnb-chief-conv-active')
      wrap.replaceChildren(page)
      return [getComputedStyle(wrap).minHeight, getComputedStyle(wrap).overflow, document.querySelector('#unrelated').offsetHeight]
    })()`)
    assert.deepEqual(legacy, ['0px', 'hidden', 17])

    // Switching back to Chat (removing Chief view & marks) restores host composer and width handles
    const restored = await evalJs(`(() => {
      const body = document.querySelector('[data-conversation-content]');
      const scroll = document.querySelector('[data-conversation-scroll]');
      const viewArea = document.querySelector('.dsh-view-area');
      body.removeAttribute('data-dnb-chief-conv-active');
      scroll.removeAttribute('data-dnb-chief-conv-active');
      viewArea.removeAttribute('data-dnb-chief-view-area');
      document.querySelector('.dnb-conv-page').remove();
      return {
        composerDisplay: getComputedStyle(document.querySelector('[data-composer-seat]')).display,
        leftHDisplay: getComputedStyle(document.querySelector('[data-width-handle="left"]')).display,
        rightHDisplay: getComputedStyle(document.querySelector('[data-width-handle="right"]')).display,
        scrollPadEnd: getComputedStyle(scroll).paddingInlineEnd,
        viewAreaMarked: viewArea.getAttribute('data-dnb-chief-view-area'),
      };
    })()`)
    assert.equal(restored.composerDisplay, 'flex')
    assert.equal(restored.leftHDisplay, 'block')
    assert.equal(restored.rightHDisplay, 'block')
    assert.equal(restored.scrollPadEnd, '348px')
    assert.equal(restored.viewAreaMarked, null)
  } finally {
    if (ws) { try { ws.close() } catch {} }
    try { proc.kill() } catch {}
    await new Promise(r => setTimeout(r, 250))
    try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch {}
  }
})

test('DSH 0.4.0-rc.1: syncHostSessionTitleFromProgress handles resolveAgent().agent.session and sc.rename fallback', async () => {
  const prevDshHome = process.env.DSH_HOME
  const tmpHome = makeTempBoardDir('dsh04-title')
  process.env.DSH_HOME = tmpHome
  try {
    const { syncHostSessionTitleFromProgress } = await import('../src/server/core/chief-view.js')

    // Case 1: sc.resolveAgent returns DSH 0.4.0-rc.1 shape { agent: { session } }
    const fakeSession = { id: 'session-resolve-agent-test', header: { id: 'session-resolve-agent-test', cwd: tmpHome } }
    const renameCalls = []
    const rtResolve = {
      get(name) {
        if (name === 'sessions') return { get: () => null }
        if (name === 'agents') return { get: () => null }
        if (name === 'sessionController') {
          return {
            resolveAgent: async () => ({ agent: { session: fakeSession } }),
          }
        }
        if (name === 'sessionTitle') {
          return {
            get: () => ({ title: 'session-resolve-agent-test' }),
            rename: (sessionArg, titleArg) => {
              renameCalls.push({ sessionArg, titleArg })
              return { title: titleArg }
            },
          }
        }
        return null
      },
    }
    const ok1 = await syncHostSessionTitleFromProgress(
      { runtime: rtResolve },
      'session-resolve-agent-test',
      {
        narrativeText: '- 《浣熊漫游号》单文件成品已交付',
        onlyIfUnnamed: true,
      },
    )
    assert.equal(ok1, true)
    assert.equal(renameCalls.length, 1)
    assert.equal(renameCalls[0].sessionArg, fakeSession, 'must pass live Session object, not raw string')
    assert.ok(String(renameCalls[0].titleArg).length > 0)

    // Case 2: no live Session object, falls back to sc.rename({ sessionId, title }) when !onlyIfUnnamed
    const scRenameCalls = []
    const rtFallback = {
      get(name) {
        if (name === 'sessions') return { get: () => null }
        if (name === 'agents') return { get: () => null }
        if (name === 'sessionController') {
          return {
            resolveAgent: async () => null,
            rename: async (req) => { scRenameCalls.push(req); return { title: req.title } },
          }
        }
        if (name === 'sessionTitle') {
          return {
            get: () => null,
            rename: () => { throw new Error('must not be called without live Session') },
          }
        }
        return null
      },
    }
    const ok2 = await syncHostSessionTitleFromProgress(
      { runtime: rtFallback },
      'session-cold-fallback-test',
      {
        narrativeText: '- 冷会话标题同步验证',
        onlyIfUnnamed: false,
      },
    )
    assert.equal(ok2, true)
    assert.equal(scRenameCalls.length, 1)
    assert.equal(scRenameCalls[0].sessionId, 'session-cold-fallback-test')
    assert.ok(String(scRenameCalls[0].title).length > 0)
  } finally {
    if (prevDshHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevDshHome
    fs.rmSync(tmpHome, { recursive: true, force: true })
  }
})

test('DSH 0.4.0-rc.1: mission rename passes live Session object to sessionTitle.rename and falls back to sc.rename', async () => {
  const prevDshHome = process.env.DSH_HOME
  const tmpHome = makeTempBoardDir('dsh04-mission-title')
  process.env.DSH_HOME = tmpHome
  try {
    const { createMissionStore } = await import('../src/server/board/mission-store.js')
    const store = createMissionStore({
      resolveRootSessionId: (s) => s,
      getSessionCwd: () => tmpHome,
      resolveWorkspaceIdForSession: () => 'ws-test',
      boardFile: () => path.join(tmpHome, 'board.json'),
      loadBoard: () => ({ objective: '', tasks: [], notes: [] }),
      saveBoard: () => {},
      withBoardLock: (_f, fn) => fn(),
      boardFileFor: (id) => path.join(tmpHome, 'boards', `${id}.json`),
    })
    const created = store.createStandbyMission(null, { title: '初始任务线', cwd: tmpHome, workspaceId: 'ws-test' })
    assert.ok(created && created.id)
    const mId = created.id

    // Bind a session using live session object
    const fakeSession = { id: 'session-mission-live', header: { id: 'session-mission-live', cwd: tmpHome } }
    const titleCalls = []
    const rtLive = {
      get(name) {
        if (name === 'sessions') return { get: (id) => id === 'session-mission-live' ? fakeSession : null }
        if (name === 'agents') return { get: () => null }
        if (name === 'sessionTitle') {
          return {
            rename: (sessionArg, titleArg) => {
              assert.equal(typeof sessionArg, 'object', 'sessionTitle.rename must receive Session object, never raw string')
              titleCalls.push({ sessionArg, titleArg })
            },
          }
        }
        return null
      },
    }
    const bound = store.bindSessionToMission(rtLive, { missionId: mId, sessionId: 'session-mission-live' })
    assert.equal(bound.ok, true)
    await new Promise(r => setTimeout(r, 40))
    assert.equal(titleCalls.length, 1)
    assert.equal(titleCalls[0].sessionArg, fakeSession)
    assert.equal(titleCalls[0].titleArg, '初始任务线 · #1')

    // Rename mission with cold session -> falls back to sessionController.rename({ sessionId, title })
    const scRenameCalls = []
    const rtCold = {
      get(name) {
        if (name === 'sessions') return { get: () => null }
        if (name === 'agents') return { get: () => null }
        if (name === 'sessionController') {
          return {
            rename: async (req) => { scRenameCalls.push(req); return { title: req.title } },
          }
        }
        if (name === 'sessionTitle') {
          return {
            rename: () => { throw new Error('must not be called with raw sessionId string') },
          }
        }
        return null
      },
    }
    const renamed = store.renameMission(mId, '新版任务线', rtCold)
    assert.equal(renamed.ok, true)
    await new Promise(r => setTimeout(r, 40))
    assert.equal(scRenameCalls.length, 1)
    assert.deepEqual(scRenameCalls[0], { sessionId: 'session-mission-live', title: '新版任务线 · #1' })
  } finally {
    if (prevDshHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevDshHome
    fs.rmSync(tmpHome, { recursive: true, force: true })
  }
})

test('Cordis: removing the preferred manager restores a still mounted legacy manager', () => {
  const src = fs.readFileSync(path.join(PKG, 'src/client/store.js'), 'utf8')
  const runtimeRefs = {}
  const bridge = runInNewContext(src.slice(src.indexOf('function bridgeOptionalHostPluginFaces'), src.indexOf('export function saveCustomSkin')) + ';bridgeOptionalHostPluginFaces', { runtimeRefs })
  const injectors = {}
  bridge({ inject: ([name], fn) => { injectors[name] = fn } })
  const primary = { installBundle() {} }
  const legacy = { installBundle() {} }
  let stopPrimary, stopLegacy
  injectors['remote:pluginManager']({ get: () => primary, effect: fn => { stopPrimary = fn() } })
  injectors.remote({ remote: { pluginManager: legacy }, effect: fn => { stopLegacy = fn() } })
  assert.equal(runtimeRefs.pluginManager, primary)
  stopPrimary()
  assert.equal(runtimeRefs.pluginManager, legacy)
  stopLegacy()
  assert.equal(runtimeRefs.pluginManager, null)
})

test('style mounts preserve order and identity across every lazy mount order', () => {
  const src = fs.readFileSync(path.join(PKG, 'src/client/styles/theme.js'), 'utf8')
  const ids = ['dnb-chief-base-style', 'dnb-chief-v3-style', 'dnb-chief-simple-style', 'dnb-custom-skin-style']
  const permutations = xs => xs.length ? xs.flatMap(x => permutations(xs.filter(y => y !== x)).map(ys => [x, ...ys])) : [[]]
  for (const order of permutations(ids)) {
    const nodes = []
    const head = {
      appendChild(node) { node.parentNode = head; nodes.push(node) },
      insertBefore(node, anchor) { node.parentNode = head; nodes.splice(nodes.indexOf(anchor), 0, node) },
    }
    const document = { head, getElementById: id => nodes.find(n => n.id === id), createElement: () => ({ setAttribute() {} }) }
    const start = src.indexOf('function ensureHeadStyleTag(')
    const ensure = runInNewContext(src.slice(start, src.indexOf('\n}', start) + 2) + ';ensureHeadStyleTag', { document })
    for (const id of order) assert.ok(ensure(id, 'data-test', id, 'first'))
    const before = nodes.slice()
    for (const id of order.reverse()) assert.ok(ensure(id, 'data-test', id, 'updated'))
    assert.deepEqual(nodes.map(n => n.id), ids)
    assert.ok(nodes.every((n, i) => n === before[i] && n.textContent === 'updated'))
  }
})

test('Cordis isolates primary and legacy sources, including cleanup of an old registration', () => {
  const src = fs.readFileSync(path.join(PKG, 'src/client/store.js'), 'utf8')
  for (const shim of [null, { installBundle() {} }]) {
    const runtimeRefs = {}
    const bridge = runInNewContext(src.slice(src.indexOf('function bridgeOptionalHostPluginFaces'), src.indexOf('export function saveCustomSkin')) + ';bridgeOptionalHostPluginFaces', { runtimeRefs })
    const injectors = {}
    bridge({ inject: ([name], fn) => { injectors[name] = fn } })
    const primary = { installBundle() {} }
    const ctx = { remote: { pluginManager: shim }, get: k => k === 'remote:pluginManager' ? primary : shim }
    const bind = key => {
      let stop
      injectors[key]({ ...ctx, effect: fn => { stop = fn() } })
      return stop
    }
    const stopPrimary = bind('remote:pluginManager')
    bind('remote')
    assert.equal(runtimeRefs.pluginManager, primary)
    const stopReplacement = bind('remote:pluginManager')
    stopPrimary()
    assert.equal(runtimeRefs.pluginManager, primary)
    stopReplacement()
    assert.equal(runtimeRefs.pluginManager, shim)
  }
})

test('job snapshot can establish a reused id and terminal events notify both consumers exactly once', async () => {
  const { createHostJobsMonitor } = await import('../src/server/extensions/host-jobs-monitor.js')
  for (const withCallback of [true, false]) {
    let settled = 0
    const events = []
    const monitor = createHostJobsMonitor({
      resolveRootSessionId: s => s, isSessionActive: () => true,
      onJobSettled: withCallback ? () => settled++ : null,
      onJobEvent: type => events.push(type),
    })
    const job = { id: 'reuse', owner: 'root', status: 'running' }
    monitor.attachToContext({ inject: (_, cb) => cb({ jobs: { list: () => [job], events: { subscribe: () => () => {} } }, effect() {} }) })
    const fire = t => monitor.handleJobEvent('job/' + t, { job })
    fire('detached')
    fire('removed')
    assert.equal(fire('progress').ignored, true)
    assert.equal(monitor.listJobs('root')[0].status, 'running')
    job.status = 'completed'
    assert.equal(monitor.listJobs('root')[0].status, 'settled')
    fire('settled')
    fire('settled')
    assert.equal(settled, withCallback ? 1 : 0)
    assert.equal(events.filter(t => t === 'job/settled').length, 1)
  }
})

test('silent DPR change during redraw updates the sole active resolution listener before sleep', () => {
  const src = fs.readFileSync(path.join(PKG, 'src/client/v3/wave-field.js'), 'utf8')
  const queries = []
  const window = { devicePixelRatio: 1, matchMedia(media) {
    const q = { media, addEventListener(_, fn) { this.fn = fn }, removeEventListener(_, fn) { if (this.fn === fn) this.fn = null } }
    queries.push(q)
    return q
  } }
  const block = (start, end) => src.slice(src.indexOf(start), src.indexOf(end, src.indexOf(start)))
  const sync = block('let observedDpr =', '      const nextDpr') + '}'
  const listen = block('let resolutionQuery =', '    const mutObs')
  const frame = block('const drawFrame =', '      if (width <= 0') + '}'
  const api = runInNewContext(sync + '\n' + listen + '\n' + frame + ';syncSize(); ({drawFrame})', {
    window, stage: { clientWidth: 100, clientHeight: 100 }, disposed: false, scheduleResize() {},
  })
  window.devicePixelRatio = 2
  api.drawFrame()
  assert.equal(queries.at(-1).media, '(resolution: 2dppx)')
  assert.equal(queries.filter(q => q.fn).length, 1)
  window.devicePixelRatio = 1.5
  queries.at(-1).fn()
  assert.equal(queries.at(-1).media, '(resolution: 1.5dppx)')
  assert.equal(queries.filter(q => q.fn).length, 1)
})

test('DSH 0.4.0-rc.1: async resolveByPath never leaks unhandledRejection and resolveBySession works synchronously', async () => {
  const { createSubagentTelemetry } = await import('../src/server/board/subagent-telemetry.js')
  const tmpDir = makeTempBoardDir('dsh04-async-rbp')
  const rejections = []
  const onReject = (reason) => rejections.push(reason)
  process.on('unhandledRejection', onReject)
  try {
    const mainDir = path.join(tmpDir, 'alpha')
    const subDir = path.join(mainDir, 'sub')
    const ghostDir = path.join(tmpDir, 'deleted-ghost')
    fs.mkdirSync(subDir, { recursive: true })
    const wsAlpha = { id: 'ws-alpha', path: mainDir, sessionIds: [] }
    const rt = {
      get(name) {
        if (name === 'workspaceRegistry') {
          return {
            list: () => [wsAlpha],
            resolveBySession: (sid) => sid === 'sess-by-method' ? wsAlpha : undefined,
            resolveByPath: async (dir) => {
              if (dir === ghostDir) throw new Error('ENOENT: ghost dir')
              return wsAlpha
            },
          }
        }
        if (name === 'agents') {
          return {
            get: (sid) => {
              if (sid === 'sess-sub') return { session: { header: { cwd: subDir } } }
              if (sid === 'sess-ghost') return { session: { header: { cwd: ghostDir } } }
              return null
            },
          }
        }
        return null
      },
    }
    const telemetry = createSubagentTelemetry({
      hostState: { activeRuntime: rt, subagentRootMap: new Map() },
      boardFile: () => path.join(tmpDir, 'board.json'),
      boardFileFor: (id) => path.join(tmpDir, 'boards', `${id}.json`),
      boardForSession: () => ({ sessions: {} }),
      loadBoard: () => ({ sessions: {} }),
      resolveRootSessionId: (s) => s,
      sessionOf: () => null,
    })

    // Sync resolveBySession works even when sessionIds array is empty
    assert.equal(telemetry.resolveWorkspaceIdForSession(rt, 'sess-by-method'), 'ws-alpha')
    assert.equal(telemetry.getSessionCwd(rt, 'sess-by-method'), mainDir)

    // Async resolveByPath returning a resolved Promise preserves enclosing workspaceId for valid subdirs
    assert.equal(telemetry.resolveWorkspaceIdForSession(rt, 'sess-sub'), 'ws-alpha')
    assert.equal(telemetry.getSessionCwd(rt, 'sess-sub'), subDir)

    // Async resolveByPath returning a rejected Promise must not trigger unhandledRejection
    assert.equal(telemetry.resolveWorkspaceIdForSession(rt, 'sess-ghost'), '')
    assert.equal(telemetry.getSessionCwd(rt, 'sess-ghost'), ghostDir)
    await new Promise(r => setTimeout(r, 30))
    assert.equal(rejections.length, 0, 'async resolveByPath rejection must be caught')
  } finally {
    process.off('unhandledRejection', onReject)
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('DSH 0.4.0-rc.1: client pickPreferredHostWorkspaceId reads WorkspaceBaseline.items.workspaceId and skips internal dirs', () => {
  const src = fs.readFileSync(path.join(PKG, 'src/client/api/chief.js'), 'utf8')
  const start = src.indexOf('function pickPreferredHostWorkspaceId()')
  const end = src.indexOf('export async function ensureSimpleSession(')
  assert.ok(start >= 0 && end > start)
  const makePicker = (snap) => runInNewContext(src.slice(start, end) + ';pickPreferredHostWorkspaceId', {
    service: (name) => name === 'workspaces' ? { list: { getSnapshot: () => snap } } : null,
  })
  const profileDir = process.platform === 'win32' ? 'C:\\Users\\demo\\.dsh\\profiles\\desktop' : '/home/demo/.dsh/profiles/desktop'
  const projDir = process.platform === 'win32' ? 'D:\\Projects\\App' : '/projects/app'

  // 0.4.0-rc.1 shape: items with workspaceId (no id, no active), environments array, internal item first
  assert.equal(makePicker({
    items: [
      { workspaceId: 'ws-profile-04', defaultEnvironmentId: 'env-p', path: profileDir },
      { workspaceId: 'ws-real-04', defaultEnvironmentId: 'env-r', path: projDir },
    ],
    environments: [
      { environmentId: 'env-p', resources: [{ kind: 'dir', path: profileDir }] },
      { environmentId: 'env-r', resources: [{ kind: 'dir', path: projDir }] },
    ],
  })(), 'ws-real-04')

  // Only internal workspace -> returns empty string so server can reject or decide safely
  assert.equal(makePicker({
    items: [{ workspaceId: 'ws-only-profile', defaultEnvironmentId: 'env-p', path: profileDir }],
    environments: [{ environmentId: 'env-p', resources: [{ kind: 'dir', path: profileDir }] }],
  })(), '')

  // Explicit activeWorkspaceId pointing to internal workspace must be skipped
  assert.equal(makePicker({
    activeWorkspaceId: 'ws-profile-04',
    items: [
      { workspaceId: 'ws-profile-04', defaultEnvironmentId: 'env-p', path: profileDir },
      { workspaceId: 'ws-real-04', defaultEnvironmentId: 'env-r', path: projDir },
    ],
  })(), 'ws-real-04')

  // Legacy 0.3 shape still works
  assert.equal(makePicker({
    workspaces: [{ id: 'ws-leg-0', active: false, path: projDir }, { id: 'ws-leg-1', active: true, path: projDir }],
  })(), 'ws-leg-1')
})
