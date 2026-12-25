import type { DiscoveredModel, WebSidebarItem } from '../../storage/framework/defaults/resources/functions/dashboard/sidebar'
import { readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, test } from 'bun:test'
import { DASHBOARD_ROUTE_GROUPS, resolveDashboardAccess } from '@stacksjs/router'
import dashboardConfig from '../../config/dashboard'
import { buildNavSections, DEFAULT_TOGGLES, webSidebarRoleMap } from '../../storage/framework/defaults/resources/functions/dashboard/sidebar'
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

  test('discovered sidebar model links inherit the /models admin gate and keep narrower explicit roles', () => {
    const modelFiles = readdirSync(resolve(process.cwd(), 'app/Models'))
      .filter(file => file.endsWith('.ts'))
      .map(file => file.slice(0, -3))

    const discovered: DiscoveredModel[] = [
      ...modelFiles.map((name): DiscoveredModel => ({
        id: name.replace(/([a-z])([A-Z])/g, '$1-$2').toLowerCase(),
        name,
        category: 'data',
      })),
      { id: 'pinned-report', name: 'PinnedReport', category: 'data', dashboard: { highlight: true } },
      { id: 'payment-method', name: 'PaymentMethod', category: 'commerce' },
      { id: 'campaign-entry', name: 'CampaignEntry', category: 'marketing' },
      { id: 'audit-entry', name: 'AuditEntry', category: 'system' },
      { id: 'content-snippet', name: 'ContentSnippet', category: 'content' },
      { id: 'delivery-zone', name: 'DeliveryZone', category: 'delivery' },
      { id: 'restricted-audit', name: 'RestrictedAudit', category: 'data', dashboard: { roles: ['super-admin'] } },
    ]

    const sections = buildNavSections(
      discovered,
      DEFAULT_TOGGLES,
      dashboardConfig.nav,
      dashboardConfig.access['/models'],
    )

    const toWebItem = (item: typeof sections[number][2][number]): WebSidebarItem => ({
      id: item.id ?? (item.to.replace(/^\//, '').replace(/\//g, '-') || 'home'),
      label: item.text,
      icon: item.icon,
      iconColor: 'blue',
      ...(item.to ? { href: item.to } : {}),
      ...(item.roles?.length ? { roles: item.roles } : {}),
      ...(item.children ? { children: item.children.map(toWebItem) } : {}),
    })

    const webSections = sections.map(([id, label, items]) => ({
      id,
      label,
      items: items.map(toWebItem),
    }))
    const roleMap = webSidebarRoleMap(webSections)
    const modelItems: WebSidebarItem[] = []
    const collect = (items: WebSidebarItem[]) => {
      for (const item of items) {
        if (item.href === '/models' || item.href?.startsWith('/models/'))
          modelItems.push(item)
        if (item.children)
          collect(item.children)
      }
    }
    for (const section of webSections)
      collect(section.items)

    expect(modelItems.length).toBeGreaterThan(modelFiles.length)
    for (const item of modelItems) {
      const roles = roleMap[item.id]
      expect({ id: item.id, href: item.href, roles }).toEqual({
        id: item.id,
        href: item.href,
        roles: item.href === '/models/restricted-audit' ? ['super-admin'] : ['admin'],
      })
    }
    expect(roleMap.models).toEqual(['admin'])
    expect(roleMap['models-pinned-report']).toEqual(['admin'])
    expect(roleMap['models-payment-method']).toEqual(['admin'])
    expect(roleMap['models-campaign-entry']).toEqual(['admin'])
    expect(roleMap['models-audit-entry']).toEqual(['admin'])
    expect(roleMap['models-content-snippet']).toEqual(['admin'])
    expect(roleMap['models-delivery-zone']).toEqual(['admin'])
    expect(roleMap['models-restricted-audit']).toEqual(['super-admin'])
  })
})
