import type { I18n } from '@stacksjs/i18n/client'
import type { NativeCraft } from '@stacksjs/stx/native'
import type { CommunityAnswer, CommunityQuestion } from '../../app/Actions/Social/community'
import type { NativeApi } from '../functions/native-api'
import type { NativeWritable } from './native-signal'
import { agoLabel } from '../functions/activity'

/*
 * The questions people ask about a place, and the answers, on the native
 * place screen: five questions at a time, a card showing the first answers
 * and a thread for the rest, and a signed-in reader's own posts, which they
 * may withdraw. The screen declares the signals and hands them here.
 */

/** How many answers one page of a thread holds. */
export const REPLY_PAGE_SIZE = 20

export type CommunityThread = { id: number, replies: CommunityAnswer[], nextOffset: number | null }
/** A question being withdrawn (`id`), or where a withdrawn one was (`before` the next question, or null at the end). */
export type CommunityRemoval = { id: number } | { before: number | null }

export interface NativeCommunityPage {
  craft: NativeCraft
  api: Pick<NativeApi, 'send' | 'readToken'>
  copy: I18n
  slug: string
  /** Sends as the current shopper, whose posts these are. */
  send: NativeApi['send']
  active: () => boolean
  signedIn: NativeWritable<boolean>
  questions: NativeWritable<CommunityQuestion[]>
  questionOffset: NativeWritable<number | null>
  thread: NativeWritable<CommunityThread | null>
  askDraft: NativeWritable<string>
  showAnswer: (id: number) => void
  answeringId: NativeWritable<number | null>
  answerDraft: NativeWritable<string>
  questionRemoval: NativeWritable<CommunityRemoval | null>
  communityBusy: NativeWritable<boolean>
  communityLoading: NativeWritable<boolean>
  communityError: NativeWritable<string>
}

/** A page of replies read one past its size, so whether there is another page is known. */
export function replyPage(id: number, replies: CommunityAnswer[], offset: number, size = REPLY_PAGE_SIZE): CommunityThread {
  return { id, replies: replies.slice(0, size), nextOffset: replies.length > size ? offset + size : null }
}

/** Add a later page of items, leaving out any already shown (a post meanwhile shifts the pages). */
export function appendUnseen<T extends { id: number }>(shown: T[], more: T[]): T[] {
  const loaded = new Set(shown.map(entry => entry.id))
  return [...shown, ...more.filter(entry => !loaded.has(entry.id))]
}

/** The answers a question card shows: its open thread, or its first answers. */
export function repliesOf(thread: CommunityThread | null, question: CommunityQuestion): CommunityAnswer[] {
  return thread?.id === question.id ? thread.replies : question.answers
}

/** The question being withdrawn, if any. */
export function removalTarget(removal: CommunityRemoval | null): number | null {
  return removal && 'id' in removal ? removal.id : null
}

/** Whether a withdrawn question sat just before `nextId` (null: at the end). */
export function removedBefore(removal: CommunityRemoval | null, nextId: number | null): boolean {
  return Boolean(removal && 'before' in removal && removal.before === nextId)
}

/** What the remove action on a question says, to a screen reader. */
export function questionRemovalLabel(copy: I18n, state: { busy: boolean, loading: boolean, removal: CommunityRemoval | null }, id: number): string {
  if (state.busy && removalTarget(state.removal) === id)
    return copy.t('community.removing')
  return copy.t(state.busy || state.loading ? 'common.loading' : 'community.remove_question')
}

/** Who wrote a post and how long ago. */
export function communityMeta(copy: I18n, name: string, at: string): string {
  return [name, agoLabel(at, copy.t('activity.just_now'), copy.locale)].filter(Boolean).join(' · ')
}

export function nativePlaceCommunity(page: NativeCommunityPage) {
  const { craft, api, copy, signedIn, questions, questionOffset, thread, askDraft, answeringId, answerDraft, questionRemoval, communityBusy, communityLoading, communityError } = page
  const questionPath = `/api/businesses/${encodeURIComponent(page.slug)}/questions`
  // Closed editors belong to this place and buyer. Never persist their text.
  const drafts = new Map<number, string>()
  let communityVersion = 0
  let communityRequest = 0

  function currentCommunity(version: number) {
    return page.active() && version === communityVersion
  }

  /** One bounded retry for idempotent GET reads on transient gateway/socket drops. */
  async function readCommunity(path: string, isCurrent: () => boolean) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const response = await api.send(path)
        if (attempt === 0 && (response.status === 502 || response.status === 504)) {
          if (!isCurrent())
            return response
          continue
        }
        return response
      }
      catch (err) {
        if (attempt === 0 && isCurrent())
          continue
        throw err
      }
    }
    throw new Error('Could not load community data')
  }

  async function loadQuestions(offset = 0) {
    const version = communityVersion
    const request = ++communityRequest
    const isCurrent = () => currentCommunity(version) && request === communityRequest
    communityLoading.set(true)
    questionRemoval.set(null)
    communityError.set('')
    try {
      const [response, token] = await Promise.all([
        readCommunity(`${questionPath}?limit=5${offset ? '&offset=' + offset : ''}`, isCurrent),
        api.readToken(),
      ])
      if (!isCurrent())
        return
      signedIn.set(Boolean(token))
      const result = response.body?.data
      if (!response.ok || !Array.isArray(result?.questions))
        throw new Error('Could not load questions')
      if (offset) {
        questions.set(appendUnseen(questions(), result.questions as CommunityQuestion[]))
      }
      else {
        questions.set(result.questions)
        thread.set(null)
      }
      questionOffset.set(result.nextOffset)
    }
    catch {
      if (isCurrent())
        communityError.set('community.load_failed')
    }
    finally {
      if (isCurrent())
        communityLoading.set(false)
    }
  }

  function moreQuestions() {
    const offset = questionOffset()
    if (offset !== null && !communityLoading() && !communityBusy())
      void loadQuestions(offset)
  }

  async function readReplies(id: number, offset = 0, isCurrent: () => boolean = () => page.active()) {
    const response = await readCommunity(`/api/questions/${id}/answers?limit=${REPLY_PAGE_SIZE + 1}&offset=${offset}`, isCurrent)
    const replies: CommunityAnswer[] = response.body?.data
    if (!response.ok || !Array.isArray(replies))
      throw new Error('Could not load answers')
    return replyPage(id, replies, offset)
  }

  async function communityAction(errorKey: string, action: (isCurrent: () => boolean) => Promise<void>) {
    if (communityBusy() || communityLoading())
      return
    const version = communityVersion
    const isCurrent = () => currentCommunity(version)
    communityBusy.set(true)
    questionRemoval.set(null)
    communityError.set('')
    try {
      await action(isCurrent)
    }
    catch {
      if (isCurrent())
        communityError.set(errorKey)
    }
    finally {
      if (isCurrent())
        communityBusy.set(false)
    }
  }

  function toggleThread(id: number) {
    void communityAction('community.answers_failed', async (isCurrent) => {
      if (thread()?.id === id) {
        thread.set(null)
        return
      }
      const replies = await readReplies(id, 0, isCurrent)
      if (isCurrent())
        thread.set(replies)
    })
  }

  function moreReplies(id: number) {
    const current = thread()
    const offset = current?.nextOffset
    if (current?.id !== id || offset == null)
      return
    void communityAction('community.answers_failed', async (isCurrent) => {
      const next = await readReplies(id, offset, isCurrent)
      if (!isCurrent())
        return
      thread.set({ ...next, replies: appendUnseen(current.replies, next.replies) })
    })
  }

  async function refreshReplies(id: number, isCurrent: () => boolean, open: boolean) {
    const replies = await readReplies(id, 0, isCurrent)
    if (!isCurrent())
      return
    questions.set(questions().map(question => question.id === id
      ? { ...question, answers: replies.replies.slice(0, 3), answerCount: replies.nextOffset === null ? replies.replies.length : question.answerCount }
      : question))
    // Keep the full thread open only while it holds more than the card shows;
    // otherwise the card already has every answer and "Show fewer" would do nothing.
    if (open)
      thread.set(replies.replies.length > 3 || replies.nextOffset !== null ? replies : null)
  }

  /** Ask, or answer the question that is open. A guest is taken to sign in instead. */
  function sendCommunity(questionId: number | null) {
    if (!signedIn()) {
      void craft.navigation.open('/account')
      return
    }
    if (questionId !== null && questionId !== answeringId())
      return
    const text = (questionId ? answerDraft() : askDraft()).trim()
    if (text.length < (questionId ? 2 : 8))
      return
    void communityAction('community.failed', async (isCurrent) => {
      const response = await page.send(
        questionId ? `/api/questions/${questionId}/answers` : questionPath,
        'POST',
        { body: text },
      )
      if (!isCurrent())
        return
      if (!response.ok)
        throw new Error('Post was refused')
      void craft.haptics?.selection?.()
      if (questionId) {
        // A response can arrive after the buyer moved to a different editor.
        if (answeringId() === questionId && answerDraft().trim() === text) {
          answerDraft.set('')
          answeringId.set(null)
        }
        if (drafts.get(questionId)?.trim() === text)
          drafts.delete(questionId)
        questions.set(questions().map(question => question.id === questionId
          ? { ...question, answerCount: question.answerCount + 1 }
          : question))
        await refreshReplies(questionId, isCurrent, true).catch(() => {
          if (isCurrent())
            communityError.set('community.answers_failed')
        })
      }
      else {
        askDraft.set('')
        await loadQuestions()
      }
    })
  }

  function withdrawCommunity(kind: 'questions' | 'answers', id: number, questionId: number) {
    void communityAction('community.remove_failed', async (isCurrent) => {
      if (kind === 'questions')
        questionRemoval.set({ id })
      const response = await page.send(`/api/${kind}/${id}/withdraw`, 'POST', {})
      if (!isCurrent())
        return
      if (!response.ok)
        throw new Error('Withdrawal was refused')
      const open = thread()
      if (kind === 'questions') {
        // Keep confirmation where the question was, even on a later page.
        const index = questions().findIndex(question => question.id === id)
        questionRemoval.set({ before: questions()[index + 1]?.id ?? null })
        questions.set(questions().filter(question => question.id !== id))
        const offset = questionOffset()
        if (offset !== null)
          questionOffset.set(offset - 1)
        if (open?.id === id)
          thread.set(null)
        drafts.delete(id)
        if (answeringId() === id) {
          answeringId.set(null)
          answerDraft.set('')
        }
        return
      }
      questions.set(questions().map(question => question.id === questionId
        ? { ...question, answers: question.answers.filter(reply => reply.id !== id), answerCount: Math.max(0, question.answerCount - 1) }
        : question))
      if (open?.id === questionId) {
        const replies = open.replies.filter(reply => reply.id !== id)
        thread.set({ ...open, replies, nextOffset: open.nextOffset === null ? null : replies.length })
      }
      await refreshReplies(questionId, isCurrent, open?.id === questionId).catch(() => {
        if (isCurrent())
          communityError.set('community.answers_failed')
      })
    })
  }

  function openAnswer(id: number) {
    if (!signedIn()) {
      void craft.navigation.open('/account')
      return
    }
    const previous = answeringId()
    if (previous !== null && answerDraft())
      drafts.set(previous, answerDraft())
    const next = previous === id ? null : id
    communityError.set('')
    answeringId.set(next)
    answerDraft.set(next === null ? '' : drafts.get(next) ?? '')
    if (next !== null) {
      drafts.delete(next)
      page.showAnswer(next)
    }
  }

  /** The account changed: what was read and drafted belonged to the last one. */
  function reset() {
    communityVersion++
    drafts.clear()
    signedIn.set(false)
    questions.set([])
    questionOffset.set(null)
    thread.set(null)
    askDraft.set('')
    answeringId.set(null)
    answerDraft.set('')
    communityBusy.set(false)
    questionRemoval.set(null)
    communityLoading.set(true)
    communityError.set('')
  }

  return { loadQuestions, moreQuestions, toggleThread, moreReplies, sendCommunity, withdrawCommunity, openAnswer, reset }
}
