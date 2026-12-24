import { describe, expect, test } from 'bun:test'
import { DASHBOARD_ROUTE_GROUPS, resolveDashboardAccess } from '@stacksjs/router'
import dashboardConfig from '../../config/dashboard'
import CourierModel from '../../app/Models/Courier'
import DeliveryRouteModel from '../../app/Models/DeliveryRoute'
import CsaPlanModel from '../../app/Models/CsaPlan'
import BusinessReviewModel from '../../app/Models/BusinessReview'
import ReviewVoteModel from '../../app/Models/ReviewVote'
import securityConfig from '../../config/security'
import { refreshDatabase } from '../support/database'

/** Who reaches which dashboard surface: route groups gated by role, the public demo operator kept to its own data, and generated model routes restricted to administrators. */

refreshDatabase()

describe('the dashboard grants by role', () => {
  test('config/dashboard.ts explicitly gates every DASHBOARD_ROUTE_GROUPS prefix', () => {
    const resolved = resolveDashboardAccess(dashboardConfig.access)
    expect(resolved.unknown).toEqual([])
    for (const prefix of DASHBOARD_ROUTE_GROUPS) {
      const roles = resolved.roles.get(prefix)
      expect(roles && roles.length > 0).toBe(true)
    }
    expect(resolved.roles.get('/api/commerce')).toEqual(['admin'])
    expect(resolved.roles.get('/api/data')).toEqual(['admin'])
    expect(resolved.roles.get('/infrastructure')).toEqual(['admin'])
    expect(resolved.roles.get('/api/settings')).toEqual(['admin'])
    expect(resolved.roles.get('/payments')).toEqual(['admin'])
  })

  test('the public demo operator signs in to the dashboard but reaches none of its generic data surfaces', () => {
    const resolved = resolveDashboardAccess(dashboardConfig.access)
    // Every row of every model, the home feed naming new users, and error reports.
    for (const prefix of ['/models', '/dashboard', '/api/monitoring'])
      expect({ prefix, roles: resolved.roles.get(prefix) }).toEqual({ prefix, roles: ['admin'] })
    // The dashboard server admits anybody holding a role named in `access`.
    expect([...resolved.roles.values()].flat()).toContain('demo-operator')
    const sidebar = dashboardConfig.nav.flatMap(group => group.items)
    for (const item of sidebar.filter(entry => entry.href.startsWith('/models')))
      expect({ href: item.href, roles: item.roles }).toEqual({ href: item.href, roles: ['admin'] })
  })

  test('every model whose generated API is published is for administrators, reads and writes', async () => {
    const published: readonly string[] = securityConfig.api.models
    for (const name of published) {
      const model = (await import(`../../app/Models/${name}`)).default as any
      const middleware = model.traits?.useApi?.middleware ?? []
      for (const list of Array.isArray(middleware) ? [middleware] : [middleware.read ?? [], middleware.write ?? []])
        expect({ name, list }).toEqual({ name, list: expect.arrayContaining(['auth', 'role:admin']) })
    }
    // Neither shorthand, which would publish models nobody has looked at.
    expect(published).not.toContain('own')
    expect(published).not.toContain('all')
  })

  test('core operational models restrict auto-generated useApi routes to role:admin', () => {
    for (const model of [CourierModel, DeliveryRouteModel, CsaPlanModel, BusinessReviewModel, ReviewVoteModel]) {
      const mw = (model as any).traits?.useApi?.middleware ?? []
      expect(mw).toContain('auth')
      expect(mw).toContain('role:admin')
    }
  })
})
