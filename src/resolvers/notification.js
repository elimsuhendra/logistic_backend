import { ObjectId } from 'mongodb'
import { withFilter } from 'graphql-subscriptions'
import requiresAuth from 'src/utils/permissions'
import pubsub from 'src/utils/pubsub'
import { sanitizeRegex } from 'utils/common'
import { NOTIFICATION_TOPIC, BADGE_TOPIC, NOTIFICATION_TYPES, notify, refreshBadge, toObjectId } from 'utils/notification'

const strId = value => (value ? String(value) : null)

const toDate = value => (value === undefined || value === null ? null : new Date(value))

const sameId = (a, b) => !!a && !!b && String(a) === String(b)

// Received (recipientId = the user) or sent (creatorId = the user)
const ownAccess = user => ({ $or: [{ recipientId: ObjectId(user._id) }, { creatorId: ObjectId(user._id) }] })

// Mongo query of the logged-in user's (not deleted) notifications for a NotificationFilter
function notificationQuery(user, filter = {}) {
  const me = ObjectId(user._id)
  const and = [{ deletedAt: null }]
  if (filter.scope === 'SENT') and.push({ creatorId: me })
  else if (filter.scope === 'ALL') and.push(ownAccess(user))
  else and.push({ recipientId: me })

  if (filter.recipientId && toObjectId(filter.recipientId)) and.push({ recipientId: toObjectId(filter.recipientId) })
  if (filter.type) and.push({ type: filter.type })
  if (filter.type_in && filter.type_in.length > 0) and.push({ type: { $in: filter.type_in } })
  if (filter.objectType) and.push({ objectType: filter.objectType })
  if (filter.objectId) and.push({ objectId: String(filter.objectId) })
  if (filter.isRead === true) and.push({ isRead: true })
  if (filter.isRead === false) and.push({ isRead: false })
  if (filter.createdAt_gte) and.push({ createdAt: { $gte: toDate(filter.createdAt_gte) } })
  if (filter.createdAt_lte) and.push({ createdAt: { $lte: toDate(filter.createdAt_lte) } })
  if (filter.search && String(filter.search).trim()) {
    const regex = { $regex: sanitizeRegex(String(filter.search).trim()), $options: 'i' }
    and.push({ $or: [{ title: regex }, { message: regex }, { objectNo: regex }] })
  }
  return { $and: and }
}

// The logged-in user's received notifications among the given ids
function receivedIdsQuery(user, ids) {
  const objectIds = (ids || []).map(toObjectId).filter(Boolean)
  return { _id: { $in: objectIds }, recipientId: ObjectId(user._id), deletedAt: null }
}

const modifiedCount = res =>
  (res && (res.modifiedCount !== undefined ? res.modifiedCount : res.result && res.result.nModified)) || 0

const mutationAllowed = (mutation, filter) =>
  !filter || !filter.mutation_in || filter.mutation_in.length === 0 || filter.mutation_in.includes(mutation)

const isOwnUser = (context, userId) =>
  !!(context && context.user && context.user._id) && sameId(context.user._id, userId)

const publishNotification = (mutation, node) =>
  pubsub.publish(NOTIFICATION_TOPIC, { Notification: { mutation, node } })

const clean = value => (typeof value === 'string' ? value.trim() : value)

const loadUser = async (userId, dataloaders) =>
  userId && ObjectId.isValid(String(userId)) ? await dataloaders.get('userByIdLoader').load(String(userId)) : null

export default {
  Notification: {
    id: parent => parent._id || parent.id,
    accountId: parent => strId(parent.accountId),
    recipientId: parent => strId(parent.recipientId),
    creatorId: parent => strId(parent.creatorId),
    objectId: parent => strId(parent.objectId),
    isRead: parent => !!parent.isRead,
    creator: ({ creatorId }, args, { dataloaders }) => loadUser(creatorId, dataloaders),
    recipient: ({ recipientId }, args, { dataloaders }) => loadUser(recipientId, dataloaders),
  },
  Badge: {
    id: parent => parent._id || parent.id,
    userId: parent => strId(parent.userId),
    unreadNotificationCount: parent => parent.unreadNotificationCount || 0,
  },
  User: {
    // the badge of the user (created with the current unread count when missing)
    badge: async (parent, args, { mongo }) => {
      const userId = parent && (parent._id || parent.id)
      if (!userId || !ObjectId.isValid(String(userId))) return null
      const badge = await mongo.Badge.findOne({ userId: ObjectId(String(userId)) })
      return badge || (await refreshBadge(mongo, userId, parent.accountId))
    },
  },
  Subscription: {
    Notification: {
      subscribe: requiresAuth.createResolver(
        withFilter(
          () => pubsub.asyncIterator(NOTIFICATION_TOPIC),
          (payload, args, context) => {
            const { mutation, node } = payload.Notification || {}
            return !!node &&
              (isOwnUser(context, node.recipientId) || isOwnUser(context, node.creatorId)) &&
              mutationAllowed(mutation, args.filter)
          }
        )
      ),
    },
    Badge: {
      subscribe: requiresAuth.createResolver(
        withFilter(
          () => pubsub.asyncIterator(BADGE_TOPIC),
          (payload, args, context) => {
            const { mutation, receiverIds } = payload.Badge || {}
            return (receiverIds || []).some(id => isOwnUser(context, id)) && mutationAllowed(mutation, args.filter)
          }
        )
      ),
    },
  },
  Query: {
    allNotifications: requiresAuth.createResolver(
      async (parent, { filter, first, skip, orderBy }, { mongo, user }) => {
        const cursor = mongo.Notification.find(notificationQuery(user, filter || {}))
        cursor.sort({ createdAt: orderBy === 'createdAt_ASC' ? 1 : -1 })
        if (skip) cursor.skip(skip)
        cursor.limit(first || 20)
        return await cursor.toArray()
      }
    ),
    _allNotificationsMeta: requiresAuth.createResolver(
      async (parent, { filter }, { mongo, user }) => {
        const count = await mongo.Notification.countDocuments(notificationQuery(user, filter || {}))
        return { count }
      }
    ),
    getNotification: requiresAuth.createResolver(
      async (parent, { id }, { mongo, user }) => {
        if (!toObjectId(id)) return null
        return await mongo.Notification.findOne({ _id: toObjectId(id), deletedAt: null, ...ownAccess(user) })
      }
    ),
    getBadge: requiresAuth.createResolver(
      async (parent, args, { mongo, user }) => {
        const badge = await mongo.Badge.findOne({ userId: ObjectId(user._id) })
        return badge || (await refreshBadge(mongo, user._id))
      }
    ),
  },
  Mutation: {
    // One notification per recipient, sent by the logged-in user (creatorId). The sender
    // may be one of the recipients.
    createNotification: requiresAuth.createResolver(
      async (parent, { input }, { mongo, user }) => {
        const recipientIds = [...new Set((input.recipientIds || []).map(String))].filter(id => ObjectId.isValid(id))
        const title = clean(input.title)
        if (recipientIds.length === 0) return { success: false, message: 'At least one recipient is required.' }
        if (!title) return { success: false, message: 'Title is required.' }

        const sender = await mongo.User.findOne({ _id: ObjectId(user._id) }, { projection: { accountId: 1 } })
        const notifications = await notify(mongo, {
          type: input.type || NOTIFICATION_TYPES.GENERAL,
          recipientIds,
          creatorId: user._id,
          accountId: sender && sender.accountId,
          title,
          message: clean(input.message) || '',
          objectType: clean(input.objectType) || null,
          objectId: clean(input.objectId) || null,
          objectNo: clean(input.objectNo) || null,
          url: clean(input.url) || null,
          includeCreator: true,
        })
        if (notifications.length === 0) return { success: false, message: 'Failed to create the notification.' }
        return {
          success: true,
          message: `Notification sent to ${notifications.length} recipient(s).`,
          updatedCount: notifications.length,
          notification: notifications[0],
          notifications,
        }
      }
    ),
    // The sender may change the content (type, title, message, url, record); the
    // recipient may change isRead.
    updateNotification: requiresAuth.createResolver(
      async (parent, { id, input }, { mongo, user }) => {
        const existing = toObjectId(id) &&
          await mongo.Notification.findOne({ _id: toObjectId(id), deletedAt: null, ...ownAccess(user) })
        if (!existing) return { success: false, message: 'Notification not found.' }

        const isSender = sameId(existing.creatorId, user._id)
        const isRecipient = sameId(existing.recipientId, user._id)
        const now = new Date()
        const set = {}

        if (isSender) {
          ;['type', 'title', 'message', 'url', 'objectType', 'objectId', 'objectNo'].forEach(key => {
            if (input[key] !== undefined) set[key] = input[key] === null ? null : clean(input[key])
          })
          if ('title' in set && !set.title) return { success: false, message: 'Title is required.' }
        }
        if (isRecipient && input.isRead !== undefined && input.isRead !== null) {
          set.isRead = !!input.isRead
          set.readAt = input.isRead ? (existing.readAt || now) : null
        }
        if (Object.keys(set).length === 0) {
          return { success: false, message: isSender ? 'Nothing to update.' : 'Only the sender can change this notification.' }
        }

        set.updatedAt = now
        await mongo.Notification.updateOne({ _id: existing._id }, { $set: set })
        const notification = await mongo.Notification.findOne({ _id: existing._id })
        publishNotification('UPDATED', notification)
        if ('isRead' in set) await refreshBadge(mongo, existing.recipientId, existing.accountId)
        return { success: true, message: 'Notification has been updated successfully!', notification, notifications: [notification] }
      }
    ),
    markNotificationsRead: requiresAuth.createResolver(
      async (parent, { ids }, { mongo, user }) => {
        const now = new Date()
        const res = await mongo.Notification.updateMany(
          { ...receivedIdsQuery(user, ids), isRead: false },
          { $set: { isRead: true, readAt: now, updatedAt: now } }
        )
        await refreshBadge(mongo, user._id)
        const updatedCount = modifiedCount(res)
        return { success: true, message: `${updatedCount} notification(s) marked as read.`, updatedCount }
      }
    ),
    markNotificationsUnread: requiresAuth.createResolver(
      async (parent, { ids }, { mongo, user }) => {
        const res = await mongo.Notification.updateMany(
          { ...receivedIdsQuery(user, ids), isRead: true },
          { $set: { isRead: false, readAt: null, updatedAt: new Date() } }
        )
        await refreshBadge(mongo, user._id)
        const updatedCount = modifiedCount(res)
        return { success: true, message: `${updatedCount} notification(s) marked as unread.`, updatedCount }
      }
    ),
    markAllNotificationsRead: requiresAuth.createResolver(
      async (parent, args, { mongo, user }) => {
        const now = new Date()
        const res = await mongo.Notification.updateMany(
          { recipientId: ObjectId(user._id), deletedAt: null, isRead: false },
          { $set: { isRead: true, readAt: now, updatedAt: now } }
        )
        await refreshBadge(mongo, user._id)
        const updatedCount = modifiedCount(res)
        return { success: true, message: `${updatedCount} notification(s) marked as read.`, updatedCount }
      }
    ),
    // Soft delete of notifications the user received or sent; the recipients' badges
    // are recounted
    deleteNotifications: requiresAuth.createResolver(
      async (parent, { ids }, { mongo, user }) => {
        const objectIds = (ids || []).map(toObjectId).filter(Boolean)
        const query = { _id: { $in: objectIds }, deletedAt: null, ...ownAccess(user) }
        const targets = await mongo.Notification.find(query).toArray()
        const res = await mongo.Notification.updateMany(query, { $set: { deletedAt: new Date() } })
        const recipients = [...new Set(targets.map(n => String(n.recipientId)))]
        for (const recipientId of recipients) await refreshBadge(mongo, recipientId)
        targets.forEach(n => publishNotification('DELETED', n))
        const updatedCount = modifiedCount(res)
        return { success: true, message: `${updatedCount} notification(s) deleted.`, updatedCount }
      }
    ),
  },
}
