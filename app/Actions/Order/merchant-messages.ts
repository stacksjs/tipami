import { db, parseSqlDateTime } from '@stacksjs/database/runtime'
import type { Buyer } from './photos'
import { buyerOrder } from './photos'
import { cleanMessage, MESSAGE_LIMIT, MESSAGE_MAX_LENGTH, MESSAGE_WINDOW_MS, sendKeyFrom } from './messages'
import { t } from '../Locale/translate'
import { publishTrackingChange } from './tracking-stream'

/**
 * Direct buyer-to-kitchen order messaging for active orders (allergy questions,
 * item substitutions, special prep requests) kept distinct from the courier
 * handoff thread.
 */

export interface KitchenChatMessage {
  id: number
  mine: boolean
  sender: 'buyer' | 'merchant'
  body: string
  at: string
}

export interface KitchenChatThread {
  open: boolean
  messages: KitchenChatMessage[]
}

const KITCHEN_CHAT_STATUSES = ['PENDING', 'PROCESSING', 'SHIPPED']

async function loadThread(orderId: number, viewerSide: 'buyer' | 'merchant', open: boolean): Promise<KitchenChatThread> {
  const otherSide = viewerSide === 'buyer' ? 'merchant' : 'buyer'

  await db.updateTable('kitchen_messages' as never)
    .set({ read_at: new Date().toISOString() } as never)
    .where('order_id' as never, '=', orderId as never)
    .where('sender' as never, '=', otherSide as never)
    .where('read_at' as never, 'is', null as never)
    .execute()

  const rows = await db.selectFrom('kitchen_messages' as never)
    .where('order_id' as never, '=', orderId as never)
    .orderBy('id' as never)
    .select(['id', 'sender', 'body', 'created_at'] as never)
    .execute() as unknown as Array<{ id: number, sender: string, body: string, created_at: unknown }>

  return {
    open,
    messages: rows.slice(-60).map(row => ({
      id: Number(row.id),
      mine: row.sender === viewerSide,
      sender: row.sender === 'merchant' ? 'merchant' : 'buyer',
      body: String(row.body),
      at: (parseSqlDateTime(row.created_at) ?? new Date()).toISOString(),
    })),
  }
}

/** Whether this very line has already arrived: its sender never heard the answer and sent it again. */
async function alreadyPosted(orderId: number, sender: 'buyer' | 'merchant', key: string | null): Promise<boolean> {
  if (!key)
    return false
  const row = await db.selectFrom('kitchen_messages' as never)
    .where('order_id' as never, '=', orderId as never)
    .where('sender' as never, '=', sender as never)
    .where('send_key' as never, '=', key as never)
    .select(['id' as never])
    .executeTakeFirst()
  return Boolean(row)
}

async function postMessage(orderId: number, sender: 'buyer' | 'merchant', body: unknown, key: string | null): Promise<{ ok: true } | { ok: false, status: 422 | 429, reason: string }> {
  const text = cleanMessage(body)
  if (!text)
    return { ok: false, status: 422, reason: t('refusals.message_empty') }
  if (text.length > MESSAGE_MAX_LENGTH)
    return { ok: false, status: 422, reason: t('refusals.message_long', { count: MESSAGE_MAX_LENGTH }) }

  const since = new Date(Date.now() - MESSAGE_WINDOW_MS).toISOString().replace('T', ' ').slice(0, 19)
  const recent = await db.selectFrom('kitchen_messages' as never)
    .where('order_id' as never, '=', orderId as never)
    .where('sender' as never, '=', sender as never)
    .where('created_at' as never, '>=', since as never)
    .select(['id'] as never)
    .execute() as unknown[]
  if (recent.length >= MESSAGE_LIMIT)
    return { ok: false, status: 429, reason: t('refusals.message_slow') }

  // Two copies of one line can arrive together; the unique key keeps the first.
  await db.unsafe(`
    INSERT INTO kitchen_messages (uuid, order_id, sender, body, send_key) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (order_id, sender, send_key) DO NOTHING
  `, [crypto.randomUUID(), orderId, sender, text, key]).execute()

  return { ok: true }
}

export async function buyerKitchenThread(token: string, buyer: Buyer): Promise<{ ok: true, data: KitchenChatThread } | { ok: false, status: 404, reason: string }> {
  const order = await buyerOrder(token, buyer)
  if (!order)
    return { ok: false, status: 404, reason: t('refusals.order_not_found') }
  const open = KITCHEN_CHAT_STATUSES.includes(String(order.status))
  return { ok: true, data: await loadThread(Number(order.id), 'buyer', open) }
}

export async function sendBuyerKitchenMessage(token: string, buyer: Buyer, body: unknown, sendKey?: unknown): Promise<{ ok: true, data: KitchenChatThread } | { ok: false, status: 404 | 409 | 422 | 429, reason: string }> {
  const order = await buyerOrder(token, buyer)
  if (!order)
    return { ok: false, status: 404, reason: t('refusals.order_not_found') }
  const open = KITCHEN_CHAT_STATUSES.includes(String(order.status))
  const key = sendKeyFrom(sendKey)
  if (await alreadyPosted(Number(order.id), 'buyer', key))
    return { ok: true, data: await loadThread(Number(order.id), 'buyer', open) }
  if (!open)
    return { ok: false, status: 409, reason: t('refusals.message_closed') }

  const posted = await postMessage(Number(order.id), 'buyer', body, key)
  if (!posted.ok)
    return posted

  await publishTrackingChange(Number(order.id))
  return { ok: true, data: await loadThread(Number(order.id), 'buyer', true) }
}

export async function merchantKitchenThread(businessSlug: string, orderId: number): Promise<{ ok: true, data: KitchenChatThread } | { ok: false, status: 404, reason: string }> {
  const order = await db.selectFrom('orders')
    .innerJoin('businesses', 'businesses.id', '=', 'orders.business_id')
    .where('orders.id', '=', orderId)
    .where('businesses.slug', '=', businessSlug)
    .select(['orders.id', 'orders.status'])
    .executeTakeFirst() as { id: number, status: string } | undefined

  if (!order)
    return { ok: false, status: 404, reason: t('refusals.order_not_found') }

  return { ok: true, data: await loadThread(Number(order.id), 'merchant', KITCHEN_CHAT_STATUSES.includes(String(order.status))) }
}

export async function sendMerchantKitchenMessage(businessSlug: string, orderId: number, body: unknown, sendKey?: unknown): Promise<{ ok: true, data: KitchenChatThread } | { ok: false, status: 404 | 409 | 422 | 429, reason: string }> {
  const order = await db.selectFrom('orders')
    .innerJoin('businesses', 'businesses.id', '=', 'orders.business_id')
    .where('orders.id', '=', orderId)
    .where('businesses.slug', '=', businessSlug)
    .select(['orders.id', 'orders.status'])
    .executeTakeFirst() as { id: number, status: string } | undefined

  if (!order)
    return { ok: false, status: 404, reason: t('refusals.order_not_found') }
  const open = KITCHEN_CHAT_STATUSES.includes(String(order.status))
  const key = sendKeyFrom(sendKey)
  if (await alreadyPosted(Number(order.id), 'merchant', key))
    return { ok: true, data: await loadThread(Number(order.id), 'merchant', open) }
  if (!open)
    return { ok: false, status: 409, reason: t('refusals.message_inactive') }

  const posted = await postMessage(Number(order.id), 'merchant', body, key)
  if (!posted.ok)
    return posted

  await publishTrackingChange(Number(order.id))
  return { ok: true, data: await loadThread(Number(order.id), 'merchant', true) }
}
