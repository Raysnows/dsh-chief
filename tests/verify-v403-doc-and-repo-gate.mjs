import { runInNewContext } from 'node:vm'
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const PKG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const LOCKED_SAFETY_MD5 = {
  'src/server/safety/audit-log.js': '4676b02c29dcf1d1ab8058555f487e2d',
  'src/server/safety/command-analyzer.js': '6fd73963445005c3da7d1e22061bf368',
  'src/server/safety/guard-walls.js': 'e4f9df1e0c77da099263e037bdbbcab8',
  'src/server/safety/index.js': '3c9661bd7e281b911413493982a71cce',
  'src/server/safety/invariant-guards.js': '77b40d11322c0c72630a022e0206f1dc',
  'src/server/safety/path-guard.js': 'c01c8a7471b214fe6015e9ea9e018468',
  'src/server/safety/policy-engine.js': 'bd4b4a0f41f186f25dac0622ece0e177',
  'src/server/safety/policy-plugin.js': 'f24fff12e577effa2cd99f3db38219a1',
  'src/server/safety/tool-gate.js': '04a64665a08b87ea24d0575afb5a0a3e',
  'src/server/chief-executor.js': 'e33c957a72a66e8ce883cc156635d250',
}

test('v4.0.3: doc-metrics CI gate passes with zero drift, broken links, or orphaned tests', () => {
  const out = execFileSync(process.execPath, [path.join(PKG, 'scripts/sync-doc-metrics.mjs'), '--check'], {
    cwd: PKG,
    encoding: 'utf8',
    stdio: 'pipe',
  })
  assert.match(out, /DOC_METRICS_CHECK OK/)
})

test('v4.0.3: client.js bundle is trimmed below 4.2 MB and remains valid ModuleLoader bundle', () => {
  const clientPath = path.join(PKG, 'client.js')
  const raw = fs.readFileSync(clientPath, 'utf8')
  const bytes = Buffer.byteLength(raw, 'utf8')
  assert.ok(bytes < 4_404_019, `client.js should be < 4.2 MB after zero-dep trim (got ${bytes} B)`)
  assert.ok(raw.includes('window.__ModuleLoader__.load({'))
  assert.ok(raw.includes('return createClientPlugin()'))
})

test('v4.0.3: all 10 safety kernel files match locked MD5 checksums', () => {
  for (const [rel, expected] of Object.entries(LOCKED_SAFETY_MD5)) {
    const buf = fs.readFileSync(path.join(PKG, rel))
    const actual = crypto.createHash('md5').update(buf).digest('hex')
    assert.equal(actual, expected, `Safety kernel MD5 drifted for ${rel}: ${actual} !== ${expected}`)
  }
})

test('v4.0.3: package.json wires previously orphaned tests and check:docs into test:ci', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(PKG, 'package.json'), 'utf8'))
  const ci = pkg.scripts?.['test:ci'] || ''
  for (const needle of ['verify-v400-calendar.mjs', 'verify-v400-routes.mjs', 'verify-v403-doc-and-repo-gate.mjs', 'npm run check:docs']) {
    assert.ok(ci.includes(needle), `package.json test:ci missing ${needle}`)
  }
  assert.equal(Object.keys(pkg.dependencies || {}).length, 0, 'Zero runtime dependencies required')
})

test('v4.0.3: README.md and README.en.md link to the new 4K60 Bilibili demo BV1q3Suz8EGg', () => {
  for (const rel of ['README.md', 'README.en.md']) {
    const txt = fs.readFileSync(path.join(PKG, rel), 'utf8')
    assert.ok(txt.includes('BV1q3Suz8EGg'), `${rel} must link to BV1q3Suz8EGg`)
  }
})

test('v4.0.3: evolution GIFs, screenshots.json & visual guide reflect v4.0 without legacy paths', () => {
  const evoScript = fs.readFileSync(path.join(PKG, 'tools/make-evolution-gif.mjs'), 'utf8')
  assert.ok(evoScript.includes('v4.0'), 'make-evolution-gif.mjs must include v4.0 stage')
  assert.ok(evoScript.includes('src/server/safety/'), 'make-evolution-gif.mjs must reference src/server/safety/')
  assert.equal(evoScript.includes('pkg/safety/'), false, 'make-evolution-gif.mjs must not reference legacy pkg/safety/')
  for (const gif of ['assets/evolution-roadmap.gif', 'assets/evolution-roadmap-en.gif']) {
    const st = fs.statSync(path.join(PKG, gif))
    assert.ok(st.size > 100_000, `${gif} must be non-empty regenerated GIF`)
  }
  const shots = JSON.parse(fs.readFileSync(path.join(PKG, 'screenshots.json'), 'utf8'))
  assert.equal(shots.length, 8, 'screenshots.json must list 8 storefront screenshots')
  for (const s of shots) {
    assert.ok(fs.existsSync(path.join(PKG, s)), `screenshots.json missing ${s}`)
  }
  const vg = fs.readFileSync(path.join(PKG, 'docs/visual-guide.html'), 'utf8')
  assert.ok(vg.includes('BV1q3Suz8EGg'), 'visual-guide.html must link to BV1q3Suz8EGg')
  assert.ok(vg.includes('state-archive.js'), 'visual-guide.html must document state-archive.js')
})

test('v4.0.3: compaction preserves literal values across lines', () => {
  const source = fs.readFileSync(path.join(PKG, 'scripts/build-client.mjs'), 'utf8')
  const start = source.indexOf('function compactModuleBody(')
  const end = source.indexOf('for (const modPath of topoOrder)', start)
  assert.ok(start >= 0 && end > start)
  const compact = runInNewContext(source.slice(start, end) + ';compactModuleBody', {}, { timeout: 1000 })
  const declarationPatterns = source.split('\n')
    .filter(line => line.includes('const exportDeclRe =') || line.includes('const dm =') && line.includes('class)'))
    .map(line => runInNewContext(line.slice(line.indexOf('/'), line.lastIndexOf('/') + 1) + 'u'))
  assert.equal(declarationPatterns.length, 3)
  for (const [i, re] of declarationPatterns.entries()) {
    for (const name of ['π', '工程', '𐐀', 'x𐐀']) {
      assert.equal(re.exec((i === 0 ? 'export ' : '') + 'const ' + name + ' = 1')?.[1], name)
    }
  }
  const probes = [
    "const v = [...typeof /`/]; const s = `a  \n  b`; s",
    "const obj = { return: 8, in: 8, delete: 8 }; const v = obj.return / 2; const s = `a  \n  b`; v + s",
    "const obj = { return: 8, in: 8, delete: 8 }; const v = obj.in / 2; const s = `a  \n  b`; v + s",
    "const obj = { return: 8, in: 8, delete: 8 }; const v = obj?.delete / 2; const s = `a  \n  b`; v + s",
    "const π = 8; const v = π / 2; const s = `a  \n  b`; v + s",
    "const 中文 = 8; const v = 中文 / 2; const s = `a  \n  b`; v + s",
    "const 𐐀 = 8; const v = 𐐀 / 2; const s = `a  \n  b`; v + s",
    "const x𐐀 = 8; const v = x𐐀 / 2; const s = `a  \n  b`; v + s",
    "let r = false; if (true) /a[/*]b/.test('a*b'); r = true; r",
    "if (true) /`/.test('`'); const s = `a  \n  b`; s",
    "{ let ok = 2 } /`/.test('`'); const t = `a  \n  b`; t",
    "let a = 4; const b = a++ / 2; const s = `x  \n  y`; b + s",
    "let a = 4; const b = a-- / 2; const s = `x  \n  y`; b + s",
    "'x\\\r\n  y'",
  ]
  for (const probe of probes) {
    const run = code => runInNewContext(code, {}, { timeout: 1000 })
    assert.equal(run(compact(probe)), run(probe), probe)
  }
  const cases = [
    ["template spaces", "const a = `x  \ny`"],
    ["string continuation", "const a='x\\\n  y'"],
    ["regex and template", "const a = /[`]/\nconst b = `abc\n  hi\n`"],
    ["nested template", "const a = `x ${`hi  \n  there`}\n\n\n  z`"],
    ["ordinary string", "const a = 'https://example.org//foo'"]
  ]
  const read = script => runInNewContext(script + '\n;typeof b === "string" ? b : a', {}, { timeout: 1000 })
  for (const [name, code] of cases) {
    assert.equal(read(compact(code)), read(code), name)
  }
})

test('v4.0.3: approval reuse is scoped to the exact persisted delivery', async () => {
  const { findRecentMatchingApprove } = await import('../src/server/core/advisor-consult.js')
  const { normalizeAdvisorConsultRecord } = await import('../src/server/core/state-schema.js')
  const now = Date.now()
  const target = { stage: 'before_done', taskId: 'a'.repeat(100), attempt: 1, artifactVersion: 2 }
  const record = normalizeAdvisorConsultRecord({ ...target, status: 'done', verdict: 'approve', finishedAt: now })
  const ws = { advisorConsults: [record] }
  const match = patch => findRecentMatchingApprove(ws, { ...target, now, ...patch })
  assert.equal(match({}), record)
  for (const patch of [{ attempt: 2 }, { artifactVersion: 3 }, { taskId: 'b' },
    { taskId: '', attempt: undefined, artifactVersion: undefined }, { attempt: undefined }]) {
    assert.equal(match(patch), null)
  }
  ws.advisorConsults.push({ ...record, artifactVersion: 3 })
  assert.equal(match({}), null)
})

test('v4.0.3: all pending items remain accessible and reads never consume reminders', async () => {
  const { createWaitingCenter } = await import('../src/server/board/waiting-center.js')
  const wc = createWaitingCenter({ bypassSessionCheck: true, memoryOnly: true })
  const now = Date.now()
  const opts = { now, config: { waitingReminderEnabled: true, waitingTimeoutMin: 1 } }
  for (let i = 0; i < 30; i++) {
    wc.recordDelegationStarted('s', { delegationId: 'd' + i, at: now - 125000 + i })
  }
  const read = () => wc.getViewSummary('s', opts)
  assert.equal(read().items.length, 30)
  const [first] = read().reminders
  assert.equal(read().reminderTotal, 30)
  const ack = { ...opts, ackKey: first.reminderKey }
  assert.equal(wc.evaluateReminders('s', { ...ack, stopped: true }).length, 0)
  assert.equal(wc.evaluateReminders('s', { ...ack, presenceDnd: true }).length, 0)
  assert.equal(wc.evaluateReminders('s', ack).length, 1)
  assert.equal(wc.evaluateReminders('s', ack).length, 0)
  assert.equal(read().reminderTotal, 29)
  const later = wc.getViewSummary('s', { ...opts, now: now + 360000 })
  assert.equal(later.reminderTotal, 29, 'ack survives cooldown expiry')
  wc.recordDelegationStarted('s', { delegationId: first.delegationId, attempt: 2, at: now - 90000 })
  assert.equal(wc.evaluateReminders('s', ack).length, 0)
  assert.equal(read().reminderTotal, 30)
  wc.reconcile('s', { restarted: true, subagents: [], hostJobs: [] })
  const lost = wc.getViewSummary('s', { ...opts, autoReconcile: false })
  assert.equal(lost.counts.unknown, 30)
  assert.equal(lost.items.length, 30)
})

test('v4.0.3: bound reminder previews without hiding pending work', async () => {
  const { createWaitingCenter } = await import('../src/server/board/waiting-center.js')
  const wc = createWaitingCenter({ bypassSessionCheck: true, memoryOnly: true })
  const now = Date.now()
  const opts = { now, config: { waitingReminderEnabled: true, waitingTimeoutMin: 1 } }
  for (let i = 0; i < 200; i++) {
    wc.recordDelegationStarted('s', { delegationId: 'd' + i, at: now - 125000 + i })
  }
  const view = wc.getViewSummary('s', opts)
  assert.equal(view.counts.waiting, 200)
  assert.equal(view.items.length, 200)
  assert.equal(view.reminders.length, 10)
  assert.equal(view.reminderTotal, 200)
  wc.evaluateReminders('s', { ...opts, ackKey: view.reminders[0].reminderKey })
  const next = wc.getViewSummary('s', opts)
  assert.equal(next.reminderTotal, 199)
  assert.ok(next.reminders.some(r => !view.reminders.some(old => old.reminderKey === r.reminderKey)))
})

test('v4.0.3: legacy reminder suppresses only the delivery active at replay', async () => {
  const { createWaitingCenter } = await import('../src/server/board/waiting-center.js')
  const wc = createWaitingCenter({ bypassSessionCheck: true, memoryOnly: true })
  const now = Date.now()
  const opts = { now, config: { waitingReminderEnabled: true, waitingTimeoutMin: 1 } }
  const delegationId = 'd'
  const read = () => wc.getViewSummary('s', opts).reminders
  wc.recordDelegationStarted('s', { delegationId, reviewApplicable: false, at: now - 200000 })
  wc.recordWorkerDelivered('s', { delegationId, artifactVersion: 1, at: now - 180000 })
  assert.equal(read()[0].singleWakeupOwner, 'user')
  wc.recordEvent('s', { type: 'reminder_emitted', delegationId, attempt: 1, reminderKey: 's|d|1|user', at: now - 110000 })
  assert.equal(read().length, 0)
  wc.recordWorkerDelivered('s', { delegationId, artifactVersion: 2, at: now - 90000 })
  assert.equal(read().length, 1)
})

test('v4.0.3: waiting actions ignore unmounted A after A → B → A and survive effect replay', async () => {
  const src = fs.readFileSync(path.join(PKG, 'src/client/v3/waiting-center.js'), 'utf8')
  const body = src.slice(src.indexOf('function CuiWaitingCenter('), src.indexOf('  const renderItem ='))
  const component = body + 'return { runReconcile, runDismiss, submitDecision, updateReminder } }'
  const item = { delegationId: 'd', reminderKey: 'k' }
  const waitingCenter = { items: [item] }
  for (const action of ['runReconcile', 'runDismiss', 'submitDecision', 'updateReminder']) {
    const writes = []
    const pending = []
    const store = { sessionId: 'A', secView: {} }
    const mount = () => {
      let setup
      const React = {
        useState: value => [value, next => writes.push(next)],
        useRef: current => ({ current }),
        useLayoutEffect: fn => { setup = fn },
        useEffect: () => {},
      }
      const render = runInNewContext(component + '; CuiWaitingCenter', {
        React, store, patch: x => writes.push(x), bi: x => x,
        call: () => new Promise(resolve => pending.push(resolve)),
      })
      const handlers = render({ sessionId: store.sessionId, waitingCenter })
      const effect = setup || (() => () => {})
      effect()() // Strict Mode cleanup and setup replay
      const before = writes.length
      const cleanup = effect()
      assert.equal(writes.length, before, 'strict replay should not reset local state')
      const run = () => action === 'submitDecision' ? handlers.submitDecision(item, 'accept')
        : action === 'updateReminder' ? handlers.updateReminder(item, 'ack') : handlers[action]()
      return { cleanup, run }
    }
    const first = mount()
    const stale = first.run()
    first.cleanup()
    store.sessionId = 'B'
    mount().cleanup()
    store.sessionId = 'A'
    const current = mount()
    const live = current.run()
    writes.length = 0
    pending[0]({ ok: true, waitingCenter: { stale: true } })
    await stale
    assert.equal(writes.length, 0, action)
    pending[1]({ ok: true, waitingCenter })
    await live
    assert.ok(writes.some(x => x?.secView?.waitingCenter === waitingCenter), action)
    current.cleanup()
  }
})

test('waiting center keeps one action in flight and ignores late callbacks across session changes', async () => {
  const src = fs.readFileSync(path.join(PKG, 'src/client/v3/waiting-center.js'), 'utf8')
  const body = src.slice(src.indexOf('function CuiWaitingCenter('), src.indexOf('  const renderItem ='))
  const item = { delegationId: 'd', reminderKey: 'k' }
  for (const op of ['runReconcile', 'runDismiss', 'submitDecision', 'updateReminder']) {
    for (const change of ['early', 'same-instance', 'concurrent']) {
      const refs = [], writes = [], pending = []
      let cursor, setup, cleanup
      const store = { sessionId: 'A', secView: {} }
      const React = {
        useRef(value) { return refs[cursor++] ||= { current: value } },
        useState(value) { return [value, x => writes.push(x)] },
        useLayoutEffect(fn) { setup = fn },
      }
      const render = runInNewContext(body + 'return {runReconcile, runDismiss, submitDecision, updateReminder} }; CuiWaitingCenter', {
        React, store, patch: x => writes.push(x), bi: x => x,
        call: () => new Promise((resolve, reject) => pending.push({ resolve, reject })),
      })
      function visit(sessionId) {
        cursor = 0
        store.sessionId = sessionId
        const handlers = render({ sessionId, waitingCenter: { items: [item] } })
        cleanup?.()
        cleanup = setup()
        return handlers
      }
      const handlers = visit('A')
      const stale = handlers[op](item, op === 'submitDecision' ? 'reject' : 'ack')
      if (change === 'concurrent') {
        handlers.submitDecision(item, 'accept')
        assert.equal(pending.length, 1, op)
        pending[0].resolve({ ok: true, waitingCenter: {} })
        await stale
        assert.ok(writes.some(w => w?.secView))
        continue
      }
      if (change === 'same-instance') { visit('B'); visit('A') }
      else store.sessionId = 'B'
      writes.length = 0
      pending[0].reject(new Error('late'))
      await stale
      if (change === 'early') {
        assert.equal(writes.length, 1, op + ' early')
        assert.ok(writes[0] === false || writes[0] === '', op + ' early must only clear busy flag')
      } else {
        assert.equal(writes.length, 0, op + ' ' + change)
      }
      cleanup()
    }
  }
  // Transient store.sessionId flicker A -> B -> A without React commit/effect replay must unlock inFlightRef
  for (const op of ['runReconcile', 'runDismiss', 'submitDecision', 'updateReminder']) {
    const refs = [], writes = [], pending = []
    let cursor = 0, setup, cleanup
    const store = { sessionId: 'A', secView: {} }
    const React = {
      useRef(value) { return refs[cursor++] ||= { current: value } },
      useState(value) { return [value, x => writes.push(x)] },
      useLayoutEffect(fn) { setup = fn },
    }
    const render = runInNewContext(body + 'return {runReconcile, runDismiss, submitDecision, updateReminder} }; CuiWaitingCenter', {
      React, store, patch: x => writes.push(x), bi: x => x,
      call: () => new Promise((resolve, reject) => pending.push({ resolve, reject })),
    })
    const handlers = render({ sessionId: 'A', waitingCenter: { items: [item] } })
    cleanup = setup()
    const first = handlers[op](item, op === 'submitDecision' ? 'reject' : 'ack')
    store.sessionId = 'B'
    writes.length = 0
    pending[0].resolve({ ok: true, waitingCenter: { stale: true } })
    await first
    assert.ok(!writes.some(w => w?.secView), op + ' flicker must not patch')
    store.sessionId = 'A'
    cursor = 0
    const nextHandlers = render({ sessionId: 'A', waitingCenter: { items: [item] } })
    const second = nextHandlers[op](item, op === 'submitDecision' ? 'accept' : 'ack')
    assert.equal(pending.length, 2, op + ' flicker must not lock inFlightRef')
    pending[1].resolve({ ok: true, waitingCenter: { items: [item] } })
    await second
    cleanup()
  }
})
