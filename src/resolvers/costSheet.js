// CostSheet: Cost Sheet Trucking (costSheets collection). See schema/costSheet.gql.
import { getApprovalStatus, getApprovalUpdatedAt } from 'utils/approval'
import requiresAuth, { checkUserAuth, checkPermissions } from 'src/utils/permissions'
import { ObjectId } from 'mongodb'
import buildMongoOrders from 'src/utils/buildMongoOrders.js'
import { compareObject } from 'utils/model'
import pubsub from 'src/utils/pubsub'
import { withFilter } from 'graphql-subscriptions'
import { mongoCreate, mongoUpdate, mongoDelete } from 'utils/crud'
import { sanitizeRegex } from 'utils/common'

// A 24-hex ObjectId (ObjectId.isValid also accepts any 12-character string, such as a
// Job Planning No. like "CT32611118 A")
const isObjectId = value => /^[0-9a-fA-F]{24}$/.test(value === undefined || value === null ? '' : String(value))

// ids may be stored as ObjectId or string
const idMatch = id =>
  isObjectId(id) ? { $in: [ObjectId(String(id)), String(id)] } : String(id)

const num = value => {
  const n = parseFloat(value)
  return Number.isFinite(n) ? n : 0
}

const text = value => (value === undefined || value === null ? '' : String(value).trim())

// *Id fields are turned into ObjectIds on save (utils/crud → convertObjectId), which
// throws on anything else: keep a valid id (as a string), otherwise null
const objectIdText = value => (value && isObjectId(value) ? String(value) : null)

// Date input (Date / ms / string) → ms, as createdAt is stored; empty → null
const toMillis = value => {
  if (value === undefined || value === null || value === '') return null
  const ms = new Date(value).valueOf()
  return Number.isFinite(ms) ? ms : null
}

// One Description of Charges row; rows without a description, revenue and cost are dropped
export function normalizeCharge(charge) {
  const c = charge || {}
  return {
    description: text(c.description),
    revenue: num(c.revenue),
    cost: num(c.cost),
    paidTo: text(c.paidTo),
  }
}

const isEmptyCharge = c => !c.description && !c.revenue && !c.cost && !c.paidTo

export function chargeTotals(charges) {
  const totalRevenue = (charges || []).reduce((sum, c) => sum + num(c && c.revenue), 0)
  const totalCost = (charges || []).reduce((sum, c) => sum + num(c && c.cost), 0)
  return { totalRevenue, totalCost, profit: totalRevenue - totalCost }
}

function buildCostSheetFilters(filter) {
  const f = filter || {}
  const out = { deletedAt: null }
  if (f._id_in) out._id = { $in: f._id_in.filter(id => isObjectId(id)).map(id => ObjectId(id)) }
  if (f._id_nin) out._id = { ...(out._id || {}), $nin: f._id_nin.filter(id => isObjectId(id)).map(id => ObjectId(id)) }
  if (f.accountId) out.accountId = idMatch(f.accountId)
  if (f.jobPlanningId) out.jobPlanningId = idMatch(f.jobPlanningId)
  if (f.billToId) out.billToId = idMatch(f.billToId)
  if (f.costSheetNo) out.costSheetNo = f.costSheetNo
  if (f.costSheetNo_regex) out.costSheetNo = { $regex: sanitizeRegex(f.costSheetNo_regex.trim()), $options: 'i' }
  if (f.userId) out.userId = idMatch(f.userId)
  // isDraft false also matches cost sheets saved without isDraft
  if (typeof f.isDraft === 'boolean') out.isDraft = f.isDraft ? true : { $ne: true }
  const range = (gte, lte) => ({
    ...(toMillis(gte) !== null ? { $gte: toMillis(gte) } : {}),
    ...(toMillis(lte) !== null ? { $lte: toMillis(lte) } : {}),
  })
  if (f.deliveryDate_gte || f.deliveryDate_lte) out.deliveryDate = range(f.deliveryDate_gte, f.deliveryDate_lte)
  if (f.createdAt_gte || f.createdAt_lte) out.createdAt = range(f.createdAt_gte, f.createdAt_lte)
  if (Array.isArray(f.OR) && f.OR.length > 0) out.$or = f.OR.map(buildCostSheetFilters)
  const and = Array.isArray(f.AND) && f.AND.length > 0 ? f.AND.map(buildCostSheetFilters) : []
  if (f.search && f.search.trim()) {
    const regex = { $regex: sanitizeRegex(f.search.trim()), $options: 'i' }
    and.push({
      $or: [{ costSheetNo: regex }, { jobPlanningNo: regex }, { policeNo: regex }, { deliveryOrderNo: regex }],
    })
  }
  if (and.length > 0) out.$and = and
  return out
}

function findJobPlanning(mongo, id) {
  if (!id) return null
  return isObjectId(id)
    ? mongo.JobPlanning.findOne({ _id: ObjectId(String(id)), deletedAt: null })
    : mongo.JobPlanning.findOne({ jobPlanningNo: String(id), deletedAt: null })
}

const loadCustomer = (id, dataloaders) =>
  id && isObjectId(id) ? dataloaders.get('customerByIdLoader').load(String(id)) : null

// Document fields from a CostSheetInput; existing: the saved cost sheet (update)
async function buildDoc(mongo, input, existing) {
  const prev = existing || {}
  const has = key => input[key] !== undefined && input[key] !== null
  const pick = (key, normalize = text) => (has(key) ? normalize(input[key]) : prev[key] === undefined ? null : prev[key])

  // Job Number: the job planning's _id (looked up by id or Job Planning No.) and its No.
  const prevJobPlanningId = objectIdText(prev.jobPlanningId)
  const requestedJobPlanning = has('jobPlanningId') ? text(input.jobPlanningId) : prevJobPlanningId || ''
  let jobPlanningId = null
  let jobPlanningNo = null
  if (requestedJobPlanning && requestedJobPlanning === prevJobPlanningId) {
    jobPlanningId = prevJobPlanningId
    jobPlanningNo = prev.jobPlanningNo || null
  } else if (requestedJobPlanning) {
    const jobPlanning = await findJobPlanning(mongo, requestedJobPlanning)
    if (!jobPlanning) return { error: 'Job planning not found.' }
    jobPlanningId = String(jobPlanning._id)
    jobPlanningNo = jobPlanning.jobPlanningNo || null
  }
  const idOf = key => (has(key) ? objectIdText(input[key]) : objectIdText(prev[key]))

  const charges = has('charges')
    ? input.charges.map(normalizeCharge).filter(c => !isEmptyCharge(c))
    : (prev.charges || []).map(normalizeCharge)

  return {
    doc: {
      jobPlanningId,
      jobPlanningNo,
      billToId: idOf('billToId'),
      billToAddress: pick('billToAddress'),
      shipperId: idOf('shipperId'),
      consigneeId: idOf('consigneeId'),
      meansOfTransport: pick('meansOfTransport'),
      policeNo: pick('policeNo'),
      deliveryDate: input.deliveryDate !== undefined ? toMillis(input.deliveryDate) : prev.deliveryDate || null,
      deliveryOrderNo: pick('deliveryOrderNo'),
      charges,
      ...chargeTotals(charges),
      dn: pick('dn'),
      up: pick('up'),
      bankAccount: pick('bankAccount'),
      note: pick('note'),
      isDraft: typeof input.isDraft === 'boolean' ? input.isDraft : Boolean(prev.isDraft),
    },
  }
}

async function currentUserOf(context) {
  const { mongo, user } = context
  if (!user || !isObjectId(user._id)) return null
  return mongo.User.findOne({ _id: ObjectId(String(user._id)), deletedAt: null })
}

export default {
  CostSheet: {
    id: parent => parent._id || parent.id,
    charges: parent => (Array.isArray(parent.charges) ? parent.charges : []).map(normalizeCharge),
    totalRevenue: parent => chargeTotals(parent.charges).totalRevenue,
    totalCost: parent => chargeTotals(parent.charges).totalCost,
    profit: parent => chargeTotals(parent.charges).profit,
    isDraft: parent => Boolean(parent.isDraft),
    jobPlanning: async (parent, args, { mongo }) => findJobPlanning(mongo, parent.jobPlanningId),
    billTo: (parent, args, { dataloaders }) => loadCustomer(parent.billToId, dataloaders),
    shipper: (parent, args, { dataloaders }) => loadCustomer(parent.shipperId, dataloaders),
    consignee: (parent, args, { dataloaders }) => loadCustomer(parent.consigneeId, dataloaders),
    user: async (parent, args, { dataloaders }) => {
      const uid = parent.userId
      if (!uid || !isObjectId(uid)) return null
      return dataloaders.get('userByIdLoader').load(String(uid))
    },
    // current status of the approval process (utils/approval getApprovalStatus)
    approvalStatus: async (parent, args, { mongo }) =>
      getApprovalStatus(mongo, parent && (parent._id || parent.id)),
    // when the approval was last updated (utils/approval getApprovalUpdatedAt)
    approvalUpdatedAt: async (parent, args, { mongo }) =>
      getApprovalUpdatedAt(mongo, parent && (parent._id || parent.id)),
  },

  Subscription: {
    CostSheet: {
      subscribe: requiresAuth.createResolver(
        withFilter(
          () => pubsub.asyncIterator(process.env.APP_NAME + '-' + process.env.APP_ENV + '-CostSheet'),
          (payload, args) => compareObject(payload.CostSheet.node, args.dataFilter)
        )
      ),
    },
  },
  Query: {
    allCostSheets: requiresAuth.createResolver(async (parent, { filter, first, skip, orderBy }, { mongo }) => {
      const obj = mongo.CostSheet.find(buildCostSheetFilters(filter))
      if (first) obj.limit(first)
      if (skip) obj.skip(skip)
      obj.sort(orderBy ? buildMongoOrders(orderBy) : { createdAt: -1 })
      return obj.toArray()
    }),
    _allCostSheetsMeta: requiresAuth.createResolver(async (parent, { filter }, { mongo }) => {
      const count = await mongo.CostSheet.countDocuments(buildCostSheetFilters(filter))
      return { count }
    }),
    getCostSheet: requiresAuth.createResolver(async (parent, { id }, { mongo }) => {
      if (!id || !isObjectId(id)) return null
      return mongo.CostSheet.findOne({ _id: ObjectId(String(id)), deletedAt: null })
    }),
    // Cost sheet with the highest costSheetNo starting with the prefix; the dashboard
    // increments its number for the next cost sheet
    getLastCostSheet: requiresAuth.createResolver(async (parent, { prefixCostSheetNo }, { mongo }) => {
      if (!prefixCostSheetNo) return null
      const prefix = sanitizeRegex(prefixCostSheetNo.trim())
      const [costSheet] = await mongo.CostSheet.find({
        costSheetNo: { $regex: `^${prefix}`, $options: 'i' },
        deletedAt: null,
      })
        .sort({ costSheetNo: -1 })
        .limit(1)
        .toArray()
      return costSheet || null
    }),
  },
  Mutation: {
    createCostSheet: requiresAuth.createResolver(async (parent, { input }, context) => {
      await checkPermissions(checkUserAuth)({ context })
      const { mongo } = context
      const currentUser = await currentUserOf(context)
      if (!currentUser) return { success: false, message: 'User is not authorized.' }

      const costSheetNo = text(input.costSheetNo)
      if (!costSheetNo) return { success: false, message: 'Cost Sheet No. is required.' }
      const duplicate = await mongo.CostSheet.findOne({ costSheetNo, deletedAt: null })
      if (duplicate) return { success: false, message: `Cost Sheet No. ${costSheetNo} is already used.` }

      const { doc, error } = await buildDoc(mongo, input)
      if (error) return { success: false, message: error }

      const created = await mongoCreate(
        'CostSheet',
        {
          ...doc,
          costSheetNo,
          accountId: objectIdText(input.accountId) || objectIdText(currentUser.accountId),
          userId: String(currentUser._id),
        },
        context
      )
      if (created instanceof Error) return { success: false, message: 'Failed to create the cost sheet.' }

      const costSheet = await mongo.CostSheet.findOne({ costSheetNo, deletedAt: null })
      return {
        success: true,
        message: doc.isDraft ? 'Cost sheet draft has been saved successfully!' : 'Cost sheet has been created successfully!',
        costSheet,
      }
    }),
    updateCostSheet: requiresAuth.createResolver(async (parent, { id, input }, context) => {
      await checkPermissions(checkUserAuth)({ context })
      const { mongo } = context
      const currentUser = await currentUserOf(context)
      if (!currentUser) return { success: false, message: 'User is not authorized.' }

      const existing =
        id && isObjectId(id)
          ? await mongo.CostSheet.findOne({ _id: ObjectId(String(id)), deletedAt: null })
          : null
      if (!existing) return { success: false, message: 'Cost sheet not found.' }

      const { doc, error } = await buildDoc(mongo, input, existing)
      if (error) return { success: false, message: error }

      const updated = await mongoUpdate(
        'CostSheet',
        {
          id: existing._id,
          ...doc,
          // a cost sheet keeps its number (the input's only when it has none)
          costSheetNo: existing.costSheetNo || text(input.costSheetNo) || null,
          userId: objectIdText(existing.userId) || String(currentUser._id),
          updatedAt: new Date().getTime(),
        },
        context
      )
      if (updated instanceof Error) return { success: false, message: 'Failed to update the cost sheet.' }

      const costSheet = await mongo.CostSheet.findOne({ _id: existing._id })
      return {
        success: true,
        message: doc.isDraft ? 'Cost sheet draft has been updated successfully!' : 'Cost sheet has been updated successfully!',
        costSheet,
      }
    }),
    deleteCostSheet: requiresAuth.createResolver(async (parent, args, context) => {
      await checkPermissions(checkUserAuth)({ context })
      const currentUser = await currentUserOf(context)
      if (!currentUser) return { success: false, message: 'User is not authorized.' }
      await mongoDelete('CostSheet', args, context)
      return { success: true, message: 'Cost sheet has been deleted successfully!' }
    }),
  },
}
