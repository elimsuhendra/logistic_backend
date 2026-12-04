import { ObjectId } from 'mongodb'
import { withFilter } from 'graphql-subscriptions'
import requiresAuth from 'src/utils/permissions'
import pubsub from 'src/utils/pubsub'
import { NOTIFICATION_TOPIC, BADGE_TOPIC, refreshBadge, toObjectId } from 'utils/notification'

const strId = value => (value ? String(value) : null)

const toDate = value => (value === undefined || value === null ? null : new Date(value))

// Mongo query of the logged-in user's (not deleted) notifications for a NotificationFilter
function notificationQuery(user, filter = {}) {
  const query = { recipientId: ObjectId(user._id), deletedAt: null }
  if (filter.type) query.type = filter.type
  if (filter.type_in && filter.type_in.length > 0) query.type = { $in: filter.type_in }
  if (filter.objectType) query.objectType = filter.objectType
  if (filter.objectId) query.objectId = String(filter.objectId)
  if (filter.isRead === true) query.isRead = true
  if (filter.isRead === false) query.isRead = false
  if (filter.createdAt_gte || filter.createdAt_lte) {
    query.createdAt = {
      ...(filter.createdAt_gte ? { $gte: toDate(filter.createdAt_gte) } : {}),
      ...(filter.createdAt_lte ? { $lte: toDate(filter.createdAt_lte) } : {}),
    }
  }
  return query
}

// The logged-in user's notifications among the given ids
function ownIdsQuery(user, ids) {
  const objectIds = (ids || []).map(toObjectId).filter(Boolean)
  return { _id: { $in: objectIds }, recipientId: ObjectId(user._id), deletedAt: null }
}

const modifiedCount = res =>
  (res && (res.modifiedCount !== undefined ? res.modifiedCount : res.result && res.result.nModified)) || 0

const mutationAllowed = (mutation, filter) =>
  !filter || !filter.mutation_in || filter.mutation_in.length === 0 || filter.mutation_in.includes(mutation)

const isOwnUser = (context, userId) =>
  !!(context && context.user && context.user._id) && String(context.user._id) === String(userId)

export default {
  Notification: {
    id: parent => parent._id || parent.id,
    accountId: parent => strId(parent.accountId),
    recipientId: parent => strId(parent.recipientId),
    creatorId: parent => strId(parent.creatorId),
    objectId: parent => strId(parent.objectId),
    isRead: parent => !!parent.isRead,
    creator: async ({ creatorId }, args, { dataloaders }) =>
      creatorId && ObjectId.isValid(String(creatorId))
        ? await dataloaders.get('userByIdLoader').load(String(creatorId))
        : null,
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
            return !!node && isOwnUser(context, node.recipientId) && mutationAllowed(mutation, args.filter)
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
        return await mongo.Notification.findOne({ _id: toObjectId(id), recipientId: ObjectId(user._id), deletedAt: null })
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
    markNotificationsRead: requiresAuth.createResolver(
      async (parent, { ids }, { mongo, user }) => {
        const now = new Date()
        const res = await mongo.Notification.updateMany(
          { ...ownIdsQuery(user, ids), isRead: false },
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
          { ...ownIdsQuery(user, ids), isRead: true },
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
    deleteNotifications: requiresAuth.createResolver(
      async (parent, { ids }, { mongo, user }) => {
        const res = await mongo.Notification.updateMany(
          ownIdsQuery(user, ids),
          { $set: { deletedAt: new Date() } }
        )
        await refreshBadge(mongo, user._id)
        const updatedCount = modifiedCount(res)
        return { success: true, message: `${updatedCount} notification(s) deleted.`, updatedCount }
      }
    ),
  },
}
