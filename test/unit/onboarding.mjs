/** Offline behavior checks for shared post-login account onboarding. */
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DSH_HOME = join(tmpdir(), 'dsh-workbuddy-onboarding-test')
rmSync(process.env.DSH_HOME, { recursive: true, force: true })

const { completeLogin } = await import('../../src/account/onboarding.js')
const events = []
const logs = []
const ctx = { logger: { info: (...args) => logs.push(['info', ...args]), warn: (...args) => logs.push(['warn', ...args]) } }
const adapter = {}
const outcome = await completeLogin(ctx, { region: { id: 'cn' }, stored: { account: 'acc-new' }, adapter }, {
  slotFor: (region, id) => { events.push(['slot', region.id, id]); return { id: `${region.id}:${id}` } },
  invalidate: () => { events.push(['invalidate']) },
  notify: () => { events.push(['notify']) },
  models: async () => { events.push(['models']); return [{ id: 'hy3' }, { id: 'glm-5' }] },
  sweep: async (_ctx, slot, ids) => { events.push(['sweep', slot.id, ids]); return { skipped: false, results: [{ state: 'ok' }, { state: 'denied' }] } },
  claim: async (_ctx, slot, reason) => { events.push(['claim', slot.id, reason]); return { claimed: true, credit: 50, recorded: false } }
})
assert.equal(outcome.account, 'acc-new')
assert.equal(outcome.swept, true)
assert.equal(outcome.checkin.claimed, true, 'a bookkeeping failure does not turn a successful claim into failure')
assert.equal(outcome.checkin.recorded, false)
assert.ok(events.some((entry) => entry[0] === 'slot' && entry[2] === 'acc-new'), 'the resolved account id selects the slot')
assert.ok(events.some((entry) => entry[0] === 'sweep' && entry[1] === 'cn:acc-new' && entry[2].join(',') === 'hy3,glm-5'), 'the new account gets its own catalog sweep')
assert.ok(events.some((entry) => entry[0] === 'claim' && entry[1] === 'cn:acc-new' && entry[2] === '登录后'), 'the new account gets its own check-in')
assert.equal(events.filter((entry) => entry[0] === 'notify').length, 2, 'topology is announced after login and after sweep')
assert.ok(logs.some((entry) => entry[0] === 'info' && String(entry[1]).includes('可用性检测完成')), 'the sweep result remains observable')

// A probe failure stays local: the account is already logged in and check-in still runs.
const partial = await completeLogin(ctx, { region: { id: 'cn' }, stored: { account: 'acc-fail' }, adapter }, {
  slotFor: (_region, id) => ({ id }), invalidate: () => {}, notify: () => {},
  models: async () => [{ id: 'hy3' }], sweep: async () => { throw new Error('probe offline') },
  claim: async () => ({ claimed: true, credit: 10, recorded: true })
})
assert.equal(partial.swept, false)
assert.equal(partial.checkin.claimed, true)
assert.ok(logs.some((entry) => entry[0] === 'warn' && String(entry[1]).includes('probe offline')), 'probe failure is reported without rejecting onboarding')

console.log('onboarding.mjs: OK — post-login effects use the stored account, failures stay isolated, and bookkeeping status remains explicit')