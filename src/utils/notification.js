import { ObjectId } from 'mongodb'
import pubsub from 'src/utils/pubsub'

// Notifications: one document per recipient in the notifications collection, and a
// cached unread count per user in the badges collection (read by the dashboard menu).
//
// notifications: { accountId, recipientId, creatorId, type, title, message, payload,
//   dedupeKey, isRead, readAt, createdAt, updatedAt, deletedAt }
// badges: { userId, accountId, unreadNotificationCount, updatedAt }

export const NOTIFICATION_TYPES = {
  APPROVAL_TURN: 'APPROVAL_TURN',                 // an approver's turn to act on a record
  APPROVAL_APPROVED: 'APPROVAL_APPROVED',         // the last approver approved → creator
  APPROVAL_REJECTED: 'APPROVAL_REJECTED',         // an approver rejected → creator
  APPROVAL_REVISION: 'APPROVAL_REVISION',         // an approver sent it back → creator
  CASH_REQUEST_DUE: 'CASH_REQUEST_DUE',           // Due 3 Days / Due 5 Days → creator
  CASH_REQUEST_FINISHED: 'CASH_REQUEST_FINISHED', // settlement approved → creator
  GENERAL: 'GENERAL',                             // sent by a user from the Notifications page
}

const topic = name => `${process.env.APP_NAME}-${process.env.APP_ENV}-${name}`
export const NOTIFICATION_TOPIC = topic('Notification')
export const BADGE_TOPIC = topic('Badge')

export const toObjectId = id => (id && ObjectId.isValid(String(id)) ? ObjectId(String(id)) : null)

// Records that have approvals, keyed by Approval.collectionName (= mongo collection key);
// the record's label and number are used in the notification's title and message, and
// route is the record's dashboard page (opened with ?action=view or ?action=edit)
const RECORDS = {
  CashRequest: { label: 'Cash Request', noField: 'cashRequestNo', route: '/cash-request' },
  CashRequestSettlement: { label: 'Cash Request Settlement', noField: 'settlementNo', route: '/cash-request-settlement' },
  CostSheet: { label: 'Cost Sheet', noField: 'costSheetNo', route: '/cost-sheet' },
}

// Dashboard link to a record's page: DASHBOARD_URL + route + /id?action=view|edit
const recordUrl = (config, id, action = 'view') =>
  `${(process.env.DASHBOARD_URL || '').replace(/\/+$/, '')}${config.route}/${id}?action=${action}`

async function findRecord(mongo, collectionName, id) {
  const config = RECORDS[collectionName]
  const objectId = toObjectId(id)
  if (!config || !objectId || !mongo[collectionName]) return {}
  const record = await mongo[collectionName].findOne({ _id: objectId })
  return record ? { record, config } : {}
}

// Recounts a user's unread notifications into their badge and publishes it.
// Returns the badge document.
export async function refreshBadge(mongo, recipientId, accountId) {
  const userId = toObjectId(recipientId)
  if (!userId) return null
  const unreadNotificationCount = await mongo.Notification.countDocuments({
    recipientId: userId,
    isRead: false,
    deletedAt: null,
  })
  const rs = await mongo.Badge.findOneAndUpdate(
    { userId },
    {
      $set: { unreadNotificationCount, updatedAt: new Date() },
      $setOnInsert: { userId, accountId: toObjectId(accountId), createdAt: new Date() },
    },
    { upsert: true, returnDocument: 'after' }
  )
  const badge = rs && rs.value
  pubsub.publish(BADGE_TOPIC, {
    Badge: { mutation: 'UPDATED', node: badge, receiverIds: [String(userId)] },
  })
  return badge
}

// Creates one notification per recipient (never for the creator of the action), updates
// their badges and publishes them. With dedupeKey, a recipient who already has a
// notification with that key gets no new one. Never throws: a failed notification must
// not fail the action that caused it. Returns the created notifications.
export async function notify(mongo, {
  type,
  recipientIds = [],
  creatorId = null,
  accountId = null,
  title,
  message = '',
  payload = null,
  dedupeKey = null,
  includeCreator = false, // status changes (Due / Finish) reach the creator even when they caused it
}) {
  try {
    const recipients = [...new Set(recipientIds.filter(Boolean).map(String))]
      .filter(id => includeCreator || id !== String(creatorId || ''))
      .map(toObjectId)
      .filter(Boolean)
    if (!type || !title || recipients.length === 0) return []

    let targets = recipients
    if (dedupeKey) {
      const existing = await mongo.Notification.find(
        { dedupeKey, recipientId: { $in: recipients } },
        { projection: { recipientId: 1 } }
      ).toArray()
      const done = new Set(existing.map(n => String(n.recipientId)))
      targets = recipients.filter(id => !done.has(String(id)))
      if (targets.length === 0) return []
    }

    const now = new Date()
    const docs = targets.map(recipientId => ({
      accountId: toObjectId(accountId),
      recipientId,
      creatorId: toObjectId(creatorId),
      type,
      title,
      message,
      payload,
      dedupeKey,
      isRead: false,
      readAt: null,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    }))
    const res = await mongo.Notification.insertMany(docs)
    docs.forEach((doc, i) => {
      if (!doc._id && res && res.insertedIds) doc._id = res.insertedIds[i]
      pubsub.publish(NOTIFICATION_TOPIC, { Notification: { mutation: 'CREATED', node: doc } })
    })
    for (const recipientId of targets) await refreshBadge(mongo, recipientId, accountId)
    return docs
  } catch (err) {
    console.error('notify failed:', type, err && err.message)
    return []
  }
}

// APPROVAL_TURN: the approval was updated to Pending and it is now its approver's turn
// to act on its record. The message links to the record's view page.
export async function notifyApprovalTurn(mongo, approval, creatorId) {
  if (!approval || !approval.userId) return []
  const { record, config } = await findRecord(mongo, approval.collectionName, approval.reffId)
  if (!record) return []
  const no = approval.reffNo || record[config.noField] || ''
  return notify(mongo, {
    type: NOTIFICATION_TYPES.APPROVAL_TURN,
    recipientIds: [approval.userId],
    creatorId,
    accountId: record.accountId || approval.accountId,
    title: `${config.label} waiting for your approval`,
    message: `${config.label} with No: ${no} need approval. You can click this link for more details ${recordUrl(config, record._id, 'view')}`,
    payload: { approvalId: String(approval._id) },
  })
}

// APPROVAL_APPROVED / APPROVAL_REJECTED / APPROVAL_REVISION: tells the record's creator
// (record.userId) the outcome of its approval. A Revision links to the record's edit page.
const DECISIONS = {
  Approved: { type: NOTIFICATION_TYPES.APPROVAL_APPROVED, verb: 'approved' },
  Rejected: { type: NOTIFICATION_TYPES.APPROVAL_REJECTED, verb: 'rejected' },
  Revision: { type: NOTIFICATION_TYPES.APPROVAL_REVISION, verb: 'sent back for revision' },
}

export async function notifyApprovalDecision(mongo, approval, status, creatorId) {
  const decision = DECISIONS[status]
  if (!approval || !decision) return []
  const { record, config } = await findRecord(mongo, approval.collectionName, approval.reffId)
  if (!record || !record.userId) return []
  const no = record[config.noField] || approval.reffNo || ''
  const note = approval.note ? ` Note: ${approval.note}` : ''
  const message = status === 'Revision'
    ? `${config.label} with No: ${approval.reffNo || no} has been sent back for revision. check this link for more details: ${recordUrl(config, record._id, 'edit')}`
    : `${no} has been ${decision.verb}.${note}`
  return notify(mongo, {
    type: decision.type,
    recipientIds: [record.userId],
    creatorId,
    accountId: record.accountId || approval.accountId,
    title: `${config.label} ${decision.verb}`,
    message,
    payload: { approvalId: String(approval._id), status },
  })
}

// CASH_REQUEST_DUE / CASH_REQUEST_FINISHED: tells the cash request's creator its new
// status operation. One notification per cash request and status (dedupeKey).
const STATUS_LABELS = { Due_3_Days: 'Due 3 Days', Due_5_Days: 'Due 5 Days', Finish: 'Finish' }

export async function notifyCashRequestStatus(mongo, cashRequest, statusOperation, creatorId) {
  if (!cashRequest || !cashRequest.userId || !STATUS_LABELS[statusOperation]) return []
  const no = cashRequest.cashRequestNo || ''
  const finished = statusOperation === 'Finish'
  return notify(mongo, {
    type: finished ? NOTIFICATION_TYPES.CASH_REQUEST_FINISHED : NOTIFICATION_TYPES.CASH_REQUEST_DUE,
    recipientIds: [cashRequest.userId],
    creatorId,
    accountId: cashRequest.accountId,
    title: finished ? 'Cash Request finished' : `Cash Request ${STATUS_LABELS[statusOperation]}`,
    message: finished
      ? `${no} is finished: its settlement has been approved.`
      : `${no} is now ${STATUS_LABELS[statusOperation]}. Please submit its settlement.`,
    payload: { statusOperation },
    includeCreator: true,
    dedupeKey: `${finished ? NOTIFICATION_TYPES.CASH_REQUEST_FINISHED : NOTIFICATION_TYPES.CASH_REQUEST_DUE}:${cashRequest._id}:${statusOperation}`,
  })
}
