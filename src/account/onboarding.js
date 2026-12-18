import { claimAndRemember } from './credits.js'
import { slotFor } from './pool.js'
import { runSweep } from '../catalog/availability.js'
import { notifyModelTopology } from '../core/topology.js'

const defaultEffects = {
  slotFor,
  invalidate: (adapter) => adapter?.invalidateCatalog(),
  notify: notifyModelTopology,
  models: (adapter) => adapter?.models() ?? Promise.resolve([]),
  sweep: (ctx, slot, ids) => runSweep(ctx, slot, ids, { manual: true }),
  claim: claimAndRemember
}

function report(ctx, level, message) {
  try { ctx?.logger?.[level]?.(message) } catch { /* logging must not strand a completed login */ }
}

/**
 * Apply the shared side effects after auth has stored the account. The callback is
 * intentionally fire-and-forget at both callers because sweeps can take several seconds.
 */
export async function completeLogin(ctx, { region, stored, adapter }, effects = defaultEffects) {
  const slot = effects.slotFor(region, stored.account)
  try { effects.invalidate(adapter) } catch (error) { report(ctx, 'warn', `[workbuddy] ${stored.account}: 登录后目录失效失败 — ${String(error?.message ?? error)}`) }
  try { effects.notify(ctx) } catch (error) { report(ctx, 'warn', `[workbuddy] ${stored.account}: 登录后拓扑通知失败 — ${String(error?.message ?? error)}`) }

  const probe = (async () => {
    try {
      const entries = await effects.models(adapter)
      if (!Array.isArray(entries) || entries.length === 0) return { swept: false, reason: 'empty-catalog' }
      const result = await effects.sweep(ctx, slot, entries.map((entry) => entry.id))
      if (result?.skipped === true) return { swept: false, reason: result.reason ?? 'skipped' }
      effects.invalidate(adapter)
      effects.notify(ctx)
      const counts = new Map()
      for (const verdict of result?.results ?? []) counts.set(verdict.state, (counts.get(verdict.state) ?? 0) + 1)
      report(ctx, 'info', `[workbuddy] ${region.id}:${stored.account}: 登录后可用性检测完成 ${(result?.results ?? []).length} 个 — ${[...counts.entries()].map(([state, count]) => `${state} ${count}`).join(' / ')}`)
      return { swept: true, result }
    } catch (error) {
      report(ctx, 'warn', `[workbuddy] ${region.id}:${stored.account}: 登录后可用性检测失败 — ${String(error?.message ?? error)}`)
      return { swept: false, error: String(error?.message ?? error) }
    }
  })()

  const checkin = (async () => {
    try {
      const outcome = await effects.claim(ctx, slot, '登录后')
      if (outcome.claimed) report(ctx, 'info', `[workbuddy] ${region.id}:${stored.account}: 登录后签到成功，获得 ${outcome.credit ?? 0} 积分`)
      return outcome
    } catch (error) {
      report(ctx, 'warn', `[workbuddy] ${region.id}:${stored.account}: 登录后签到失败 — ${String(error?.message ?? error)}`)
      return { claimed: false, reason: String(error?.message ?? error), recorded: false }
    }
  })()

  const [probeResult, checkinResult] = await Promise.all([probe, checkin])
  return { account: stored.account, swept: probeResult.swept, probe: probeResult, checkin: checkinResult }
}