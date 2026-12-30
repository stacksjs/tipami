import { executeSql, sql } from '@stacksjs/database/runtime'

function publishedQuestions(businessId: number) {
  return sql`q.business_id = ${businessId} AND q.is_published = 1 AND b.is_partner = 1 AND b.deleted_at IS NULL`
}

export function questionCount(businessId: number) {
  return executeSql(sql`
    SELECT COUNT(*) AS n FROM place_questions q JOIN businesses b ON b.id = q.business_id
    WHERE ${publishedQuestions(businessId)}
  `)
}

export function publishedQuestionRows(businessId: number, limit: number, offset: number) {
  return executeSql(sql`
    SELECT q.id, q.body, q.created_at, q.user_id, u.name AS author_name,
      (SELECT COUNT(*) FROM place_answers a WHERE a.place_question_id = q.id AND a.is_published = 1) AS answer_count
    FROM place_questions q
    JOIN users u ON u.id = q.user_id
    JOIN businesses b ON b.id = q.business_id
    WHERE ${publishedQuestions(businessId)}
    ORDER BY q.created_at DESC, q.id DESC
    LIMIT ${limit} OFFSET ${offset}
  `)
}

export function answerPreviewRows(ids: number[]) {
  return executeSql(sql`
    SELECT a.id, a.body, a.created_at, a.from_business, a.user_id, a.place_question_id, u.name AS author_name
    FROM place_answers a
    JOIN users u ON u.id = a.user_id
    WHERE a.place_question_id IN (${sql.list(ids)}) AND a.is_published = 1
    ORDER BY a.from_business DESC, a.created_at ASC, a.id ASC
  `)
}

export function publishedAnswerRows(questionId: number, limit: number, offset: number) {
  return executeSql(sql`
    SELECT a.id, a.body, a.created_at, a.from_business, a.user_id, u.name AS author_name
    FROM place_answers a
    JOIN users u ON u.id = a.user_id
    JOIN place_questions q ON q.id = a.place_question_id
    JOIN businesses b ON b.id = q.business_id AND b.is_partner = 1 AND b.deleted_at IS NULL
    WHERE a.place_question_id = ${questionId} AND a.is_published = 1 AND q.is_published = 1
    ORDER BY a.from_business DESC, a.created_at ASC, a.id ASC
    LIMIT ${limit} OFFSET ${offset}
  `)
}
