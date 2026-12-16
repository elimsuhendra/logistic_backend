import { getApprovalStatus, getApprovalUpdatedAt } from 'utils/approval'
import { notifyCashRequestStatus } from 'utils/notification'
import requiresAuth, { checkUserAuth, checkPermissions } from 'src/utils/permissions'
import { ObjectId } from 'mongodb'
import buildMongoFilters from 'src/utils/buildMongoFilters.js'
import buildMongoOrders from 'src/utils/buildMongoOrders.js'
import { compareObject } from 'utils/model'
import pubsub from 'src/utils/pubsub'
import { withFilter } from 'graphql-subscriptions'
import { mongoCreate, mongoUpdate, mongoDelete, mongoMultiDelete } from 'utils/crud'
import { sanitizeRegex } from 'utils/common'

// ids may be stored as ObjectId or string
const idMatch = id =>
  ObjectId.isValid(String(id)) ? { $in: [ObjectId(String(id)), String(id)] } : String(id)

// Cash requests of the given account that the given user either created
// (userId / employeeId) or is an approver of (Approval.userId + accountId)
async function buildAccessFilter(mongo, accountId, userId) {
  if (!userId || !accountId) return { _id: { $in: [] } }

  const approvals = await mongo.Approval.find({
    userId: idMatch(userId),
    accountId: idMatch(accountId),
    deletedAt: null,
  }).project({ reffId: 1 }).toArray()
  const approvalReffIds = (approvals || [])
    .map(a => a.reffId)
    .filter(id => id && ObjectId.isValid(String(id)))
    .map(id => ObjectId(String(id)))

  return {
    accountId: idMatch(accountId),
    $or: [
      { userId: idMatch(userId) },
      { employeeId: idMatch(userId) },
      // as an approver: only cash requests that are no longer a draft (a missing
      // statusOperation counts as Draft, as in the list); the creator still sees drafts
      ...(approvalReffIds.length > 0
        ? [{
            _id: { $in: approvalReffIds },
            statusOperation: { $nin: ['Draft', null] },
            isDraft: { $ne: true },
          }]
        : []),
    ],
  }
}

// Base mongo filter for allCashRequests / _allCashRequestsMeta (without search).
// userId + accountId together → cash requests of that account the user created or
// approves; either one alone keeps the plain field filter.
// usedInSettlement: true → only / false → none of the cash requests used in a cash
// request settlement that is not a draft (see getSettledCashRequestIds).
async function buildCashRequestFilters(mongo, filter) {
  const { usedInSettlement, ...rest } = filter || {}
  const base = await buildBaseCashRequestFilters(mongo, rest)
  if (typeof usedInSettlement !== 'boolean') return base
  const settledIds = await getSettledCashRequestIds(mongo)
  return { $and: [base, { _id: usedInSettlement ? { $in: settledIds } : { $nin: settledIds } }] }
}

async function buildBaseCashRequestFilters(mongo, filter) {
  const { search, userId, accountId, ...restFilter } = filter || {}
  if (userId && accountId) {
    return { $and: [buildMongoFilters(restFilter) || {}, await buildAccessFilter(mongo, accountId, userId)] }
  }
  return buildMongoFilters({
    ...restFilter,
    ...(userId ? { userId } : {}),
    ...(accountId ? { accountId } : {}),
  }) || {}
}

// Ids (ObjectId and string form, as _id may be either) of the cash requests used in a
// cash request settlement that is not deleted and not a draft (isDraft not true);
// a draft settlement does not count as using its cash request
async function getSettledCashRequestIds(mongo) {
  const cashRequestIds = await mongo.CashRequestSettlement.distinct('cashRequestId', {
    deletedAt: null,
    isDraft: { $ne: true },
  })
  const ids = []
  ;(cashRequestIds || []).forEach(id => {
    if (!id) return
    const value = String(id)
    ids.push(value)
    if (ObjectId.isValid(value)) ids.push(ObjectId(value))
  })
  return ids
}

// Legacy line (cash request part only). Settlement data lives in the Settlement collection.
function normalizeDestinationItem(item, fallbackJob) {
  const fb = fallbackJob || {}
  const it = typeof item === 'string' ? { destination: item } : item || {}
  return {
    jobPlanningId: it.jobPlanningId || fb.jobPlanningId || null,
    customerId: it.customerId || fb.customerId || null,
    consigneeId: it.consigneeId || fb.consigneeId || null,
    destination: it.destination || it.value || it.name || '',
    nominal: it.nominal !== undefined && it.nominal !== null ? parseFloat(it.nominal) || 0 : 0,
    qty: it.qty ? parseInt(it.qty, 10) : null,
    size: it.size ? parseFloat(it.size) : null,
    sizeMeasurement: it.sizeMeasurement || it.sizeMeasurment || '',
  }
}

// Settlement totals that used to be stored on the cash request itself
const LEGACY_SETTLEMENT_KEYS = [
  'jobSettlement',
  'sparePartSettlement',
  'otherSettlement',
  'driverSettlement',
  'loloSettlement',
]

// Soft-deletes the settlements of deleted cash requests: the CashRequestSettlement
// collection, and the older Settlement collection so no orphans stay behind there
async function softDeleteSettlements(mongo, cashRequestIds) {
  const ids = (cashRequestIds || []).filter(Boolean).map(String)
  if (ids.length === 0) return
  const filter = { cashRequestId: { $in: ids }, deletedAt: null }
  const update = { $set: { deletedAt: new Date().getTime() } }
  await mongo.CashRequestSettlement.updateMany(filter, update)
  await mongo.Settlement.updateMany(filter, update)
}

function isSet(value) {
  return value !== undefined && value !== null && value !== ''
}

function sumNominal(destinations) {
  return (destinations || []).reduce((sum, d) => sum + (parseFloat(d && d.nominal) || 0), 0)
}

// When a cash request was approved: the latest updatedAt (createdAt when never updated)
// of its approvals with reffId = the cash request id, inactive null / false and
// approval Approved. null when it has no such approval.
async function getApprovedAt(mongo, cashRequestId) {
  if (!cashRequestId) return null
  const approvals = await mongo.Approval.find({
    reffId: idMatch(cashRequestId),
    inactive: { $ne: true },
    approval: 'Approved',
  }).project({ updatedAt: 1, createdAt: 1 }).toArray()
  const times = approvals
    .map(a => a.updatedAt || a.createdAt)
    .filter(Boolean)
    .map(t => new Date(t).getTime())
    .filter(t => !Number.isNaN(t))
  return times.length > 0 ? new Date(Math.max(...times)) : null
}

// True when the cash request has a (not deleted) cash request settlement whose approval
// status is Approved (utils/approval getApprovalStatus, reffId = the settlement id)
async function hasApprovedSettlement(mongo, cashRequestId) {
  if (!cashRequestId) return false
  const settlements = await mongo.CashRequestSettlement.find(
    { cashRequestId: idMatch(cashRequestId), deletedAt: null },
    { projection: { _id: 1 } }
  ).toArray()
  for (const settlement of settlements) {
    if ((await getApprovalStatus(mongo, settlement._id)) === 'Approved') return true
  }
  return false
}

// Job Planning No. of the first selected job (cashRequestDetails[0], or jobs[0] on
// legacy records), looked up from the job planning when it is not stored on the row
async function getFirstJobPlanningNo(mongo, cashRequest) {
  const details = Array.isArray(cashRequest.cashRequestDetails) ? cashRequest.cashRequestDetails : []
  const jobs = Array.isArray(cashRequest.jobs) ? cashRequest.jobs : []
  const first = details[0] || jobs[0] || null
  const storedNo = first && (first.jobPlanningNo || first.jobPlannnigNo)
  if (storedNo) return String(storedNo)
  const jobPlanningId = (first && first.jobPlanningId) || cashRequest.jobPlanningId || null
  const jp = await findJobPlanning(mongo, jobPlanningId)
  return jp && jp.jobPlanningNo ? String(jp.jobPlanningNo) : null
}

// Due status from the last character of the Job Planning No.:
// 1 or 8 -> Due_3_Days, 2 or 9 -> Due_5_Days, anything else -> null (unchanged)
function dueStatusFromJobPlanningNo(jobPlanningNo) {
  const last = jobPlanningNo ? String(jobPlanningNo).trim().slice(-1) : ''
  if (last === '1' || last === '8') return 'Due_3_Days'
  if (last === '2' || last === '9') return 'Due_5_Days'
  return null
}

function findJobPlanning(mongo, jobPlanningId) {
  if (!jobPlanningId) return null
  const query = ObjectId.isValid(jobPlanningId)
    ? { _id: ObjectId(jobPlanningId), deletedAt: null }
    : { jobPlanningNo: jobPlanningId, deletedAt: null }
  return mongo.JobPlanning.findOne(query)
}

// Shapes any stored/incoming line into a cashRequestItemObject.
// Accepts legacy destination rows ({ destination, nominal, ... }) for old records.
function normalizeCashRequestItem(item) {
  const it = typeof item === 'string' ? { daerah: item } : item || {}
  return {
    qty: isSet(it.qty) ? parseInt(it.qty, 10) || null : null,
    size: isSet(it.size) ? parseFloat(it.size) || null : null,
    sizeMeasurement: it.sizeMeasurement || it.sizeMeasurment || '',
    daerah: it.daerah || it.destination || it.value || it.name || '',
    nominal: isSet(it.nominal) ? parseFloat(it.nominal) || 0 : 0,
  }
}

// Shapes any stored/incoming detail into a cashRequestDetailObject
// (one row per No. Job, with its stacked Qty / Daerah / Nominal items).
// Accepts legacy keys (destinations, details, subTotal, totalPengajuan, jobPlannnigNo).
function normalizeCashRequestDetail(detail) {
  const d = detail || {}
  const rawItems = Array.isArray(d.items)
    ? d.items
    : Array.isArray(d.destinations)
    ? d.destinations
    : Array.isArray(d.details)
    ? d.details
    : []
  const items = rawItems.map(normalizeCashRequestItem)
  const legacyTotal = [d.total, d.subTotal, d.totalPengajuan, d.nominal].find(isSet)
  // Total = sum of items[].nominal
  const total = items.length > 0 ? sumNominal(items) : parseFloat(legacyTotal) || 0
  return {
    jobPlanningId: d.jobPlanningId || null,
    jobPlanningNo: d.jobPlanningNo || d.jobPlannnigNo || null,
    customerId: d.customerId || null,
    items,
    total,
  }
}

// Legacy records stored one detail per destination row; merge them back into one row per job.
function mergeDetailsByJob(details) {
  const merged = []
  details.forEach(detail => {
    const existing = detail.jobPlanningId
      ? merged.find(m => m.jobPlanningId === detail.jobPlanningId)
      : null
    if (existing) {
      existing.items = existing.items.concat(detail.items)
      existing.total += detail.total
      existing.jobPlanningNo = existing.jobPlanningNo || detail.jobPlanningNo
      existing.customerId = existing.customerId || detail.customerId
    } else {
      merged.push({ ...detail, items: [...detail.items] })
    }
  })
  return merged
}

// Builds the legacy `jobs` entry (used by the settlement tables) from a detail row.
// Settlement fields already saved on the same job/line are kept.
function jobFromDetail(detail, existingJobs) {
  const prevJob =
    (existingJobs || []).find(j => j && detail.jobPlanningId && j.jobPlanningId === detail.jobPlanningId) || {}
  const prevDests = Array.isArray(prevJob.destinations) ? prevJob.destinations : []
  return {
    jobPlanningId: detail.jobPlanningId,
    customerId: detail.customerId,
    consigneeId: detail.consigneeId || prevJob.consigneeId || null,
    destinations: detail.items.map((item, idx) => ({
      ...(prevDests[idx] && typeof prevDests[idx] === 'object' ? prevDests[idx] : {}),
      jobPlanningId: detail.jobPlanningId,
      customerId: detail.customerId,
      destination: item.daerah,
      nominal: item.nominal,
      qty: item.qty,
      size: item.size,
      sizeMeasurement: item.sizeMeasurement,
    })),
    total: detail.total,
  }
}

// Normalizes a create/update input so cashRequestDetails is stored as
// [cashRequestDetailObject] and the legacy jobs/destinations fields stay in sync.
async function prepareCashRequestInput(input, existing, mongo) {
  // Settlement totals are saved through createCashRequestSettlement, never on the cash request
  LEGACY_SETTLEMENT_KEYS.forEach(key => delete input[key])

  if (Array.isArray(input.cashRequestDetails)) {
    const details = input.cashRequestDetails.map(normalizeCashRequestDetail)

    // Fill jobPlanningNo / customerId from the job planning when not sent
    const consigneeByJob = {}
    await Promise.all(
      details.map(async detail => {
        if (!detail.jobPlanningId) return
        const jp = await findJobPlanning(mongo, detail.jobPlanningId)
        if (!jp) return
        if (!detail.jobPlanningNo) detail.jobPlanningNo = jp.jobPlanningNo || null
        if (!detail.customerId) detail.customerId = jp.customerId || null
        consigneeByJob[detail.jobPlanningId] = jp.consigneeId || null
      })
    )

    input.cashRequestDetails = details
    const existingJobs = existing && Array.isArray(existing.jobs) ? existing.jobs : []
    // input.jobs = details.map(detail =>
    //   jobFromDetail({ ...detail, consigneeId: consigneeByJob[detail.jobPlanningId] }, existingJobs)
    // )
  }

  // if (Array.isArray(input.jobs) && input.jobs.length > 0) {
  //   const firstJob = input.jobs[0]
  //   if (!input.jobPlanningId && firstJob.jobPlanningId) input.jobPlanningId = firstJob.jobPlanningId
  //   if (!input.customerId && firstJob.customerId) input.customerId = firstJob.customerId
  //   if (!input.consigneeId && firstJob.consigneeId) input.consigneeId = firstJob.consigneeId
  //   const flatDests = []
  //   input.jobs.forEach(job => {
  //     if (job && Array.isArray(job.destinations)) {
  //       job.destinations = job.destinations.map(d => normalizeDestinationItem(d, job))
  //       flatDests.push(...job.destinations)
  //     }
  //   })
  //   input.destinations = flatDests
  // }

  // if (!input.destination && Array.isArray(input.destinations)) {
  //   input.destination = input.destinations.map(d => (d && d.destination) || '').filter(Boolean)
  // }
  return input
}

const jobRelationResolvers = {
  jobPlanning: async ({ jobPlanningId }, args, { mongo }) => {
    return await findJobPlanning(mongo, jobPlanningId)
  },
  customer: async (parent, args, { dataloaders, mongo }) => {
    let customerId = parent.customerId
    if (!customerId && parent.jobPlanningId) {
      const jp = await findJobPlanning(mongo, parent.jobPlanningId)
      customerId = jp ? jp.customerId : null
    }
    return customerId && ObjectId.isValid(customerId)
      ? await dataloaders.get('customerByIdLoader').load(customerId)
      : null
  },
  consignee: async (parent, args, { dataloaders, mongo }) => {
    let consigneeId = parent.consigneeId
    if (!consigneeId && parent.jobPlanningId) {
      const jp = await findJobPlanning(mongo, parent.jobPlanningId)
      consigneeId = jp ? jp.consigneeId : null
    }
    return consigneeId && ObjectId.isValid(consigneeId)
      ? await dataloaders.get('customerByIdLoader').load(consigneeId)
      : null
  },
}

export default {
  cashRequestDetailObject: {
    // cashRequestDetailObject has no consignee in the schema
    jobPlanning: jobRelationResolvers.jobPlanning,
    customer: jobRelationResolvers.customer,
    jobPlanningNo: async (parent, args, { mongo }) => {
      if (parent.jobPlanningNo) return parent.jobPlanningNo
      const jp = await findJobPlanning(mongo, parent.jobPlanningId)
      return jp ? jp.jobPlanningNo || null : null
    },
  },
  cashJobObject: {
    ...jobRelationResolvers,
  },
  CashRequest: {
    id: parent => parent._id || parent.id,
    // stored as cashNo before the rename (db:migrate:cashRequestNo)
    cashRequestNo: parent => parent.cashRequestNo || parent.cashNo || null,
    statusOperation: parent => parent.statusOperation,
    // Current status of the approval process (utils/approval getApprovalStatus)
    approvalStatus: async (parent, args, { mongo }) =>
      getApprovalStatus(mongo, parent && (parent._id || parent.id)),
    // When the approval was last updated (utils/approval getApprovalUpdatedAt)
    approvalUpdatedAt: async (parent, args, { mongo }) =>
      getApprovalUpdatedAt(mongo, parent && (parent._id || parent.id)),
    jobPlanning: async (parent, args, { mongo }) => {
      console.log('jobPlanning')
      const firstJobId =
        parent.jobPlanningId ||
        (Array.isArray(parent.jobs) && parent.jobs[0] && parent.jobs[0].jobPlanningId) ||
        null
      if (!firstJobId) return null
      const query = ObjectId.isValid(firstJobId)
        ? { _id: ObjectId(firstJobId), deletedAt: null }
        : { jobPlanningNo: firstJobId, deletedAt: null }
      return await mongo.JobPlanning.findOne(query)
    },
    customer: async (parent, args, { dataloaders, mongo }) => {
      let customerId =
        parent.customerId ||
        (Array.isArray(parent.jobs) && parent.jobs[0] && parent.jobs[0].customerId) ||
        null
      const firstJobId =
        parent.jobPlanningId ||
        (Array.isArray(parent.jobs) && parent.jobs[0] && parent.jobs[0].jobPlanningId) ||
        null
      if (!customerId && firstJobId) {
        const query = ObjectId.isValid(firstJobId)
          ? { _id: ObjectId(firstJobId), deletedAt: null }
          : { jobPlanningNo: firstJobId, deletedAt: null }
        const jp = await mongo.JobPlanning.findOne(query)
        customerId = jp ? jp.customerId : null
      }
      return customerId && ObjectId.isValid(customerId)
        ? await dataloaders.get('customerByIdLoader').load(customerId)
        : null
    },
    consignee: async (parent, args, { dataloaders, mongo }) => {
      let consigneeId =
        parent.consigneeId ||
        (Array.isArray(parent.jobs) && parent.jobs[0] && parent.jobs[0].consigneeId) ||
        null
      const firstJobId =
        parent.jobPlanningId ||
        (Array.isArray(parent.jobs) && parent.jobs[0] && parent.jobs[0].jobPlanningId) ||
        null
      if (!consigneeId && firstJobId) {
        const query = ObjectId.isValid(firstJobId)
          ? { _id: ObjectId(firstJobId), deletedAt: null }
          : { jobPlanningNo: firstJobId, deletedAt: null }
        const jp = await mongo.JobPlanning.findOne(query)
        consigneeId = jp ? jp.consigneeId : null
      }
      return consigneeId && ObjectId.isValid(consigneeId)
        ? await dataloaders.get('customerByIdLoader').load(consigneeId)
        : null
    },
    userId: parent => parent.userId || parent.employeeId || null,
    employeeId: parent => parent.employeeId || parent.userId || null,
    accountId: parent => parent.accountId || null,
    user: async (parent, args, { dataloaders }) => {
      const uid = parent.userId || parent.employeeId
      if (!uid || !ObjectId.isValid(uid)) return null
      const userObj = await dataloaders.get('userByIdLoader').load(uid)
      if (userObj && parent.accountId) {
        return Object.assign({}, userObj, { accountId: parent.accountId })
      }
      return userObj
    },
    employee: async (parent, args, { dataloaders }) => {
      const uid = parent.userId || parent.employeeId
      if (!uid || !ObjectId.isValid(uid)) return null
      const userObj = await dataloaders.get('userByIdLoader').load(uid)
      if (userObj && parent.accountId) {
        return Object.assign({}, userObj, { accountId: parent.accountId })
      }
      return userObj
    },
    // destination: parent => {
    //   if (parent && Array.isArray(parent.destination)) {
    //     return parent.destination.map(d => (typeof d === 'string' ? d : (d && d.destination) || ''))
    //   }
    //   if (parent && Array.isArray(parent.destinations)) {
    //     return parent.destinations.map(d => (typeof d === 'string' ? d : (d && d.destination) || '')).filter(Boolean)
    //   }
    //   return []
    // },
    destinations: parent => {
      if (!parent) return []
      if (Array.isArray(parent.jobs) && parent.jobs.length > 0) {
        const listFromJobs = []
        parent.jobs.forEach(job => {
          if (job && Array.isArray(job.destinations)) {
            job.destinations.forEach(d => {
              listFromJobs.push(normalizeDestinationItem(d, job))
            })
          }
        })
        if (listFromJobs.length > 0) return listFromJobs
      }
      let list = parent.destinations || parent.destination
      if (!list) return []
      if (typeof list === 'string') {
        try {
          list = JSON.parse(list)
        } catch (_) {
          list = [list]
        }
      }
      if (!Array.isArray(list)) return []
      return list.map(item => normalizeDestinationItem(item, parent))
    },
    jobs: parent => {
      if (!parent) return []
      if (Array.isArray(parent.jobs) && parent.jobs.length > 0) {
        return parent.jobs.map(job => {
          const dests = Array.isArray(job.destinations)
            ? job.destinations.map(d => normalizeDestinationItem(d, job))
            : []
          const total =
            job.total !== undefined && job.total !== null
              ? parseFloat(job.total)
              : dests.reduce((sum, d) => sum + (parseFloat(d.nominal) || 0), 0)
          return {
            jobPlanningId: job.jobPlanningId || null,
            customerId: job.customerId || null,
            consigneeId: job.consigneeId || null,
            destinations: dests,
            total,
          }
        })
      }

      // Backward compatibility for records with top-level jobPlanningId / destinations
      const rawDests = Array.isArray(parent.destinations)
        ? parent.destinations
        : Array.isArray(parent.destination)
        ? parent.destination
        : []
      const normalizedDests = rawDests.map(d => normalizeDestinationItem(d, parent))
      if (parent.jobPlanningId || normalizedDests.length > 0) {
        const total = normalizedDests.reduce((sum, d) => sum + (parseFloat(d.nominal) || 0), 0)
        return [
          {
            jobPlanningId: parent.jobPlanningId || null,
            customerId: parent.customerId || null,
            consigneeId: parent.consigneeId || null,
            destinations: normalizedDests,
            total,
          },
        ]
      }
      return []
    },
    cashRequestDetails: parent => {
      if (!parent) return []
      let list = parent.cashRequestDetails
      if (typeof list === 'string') {
        try {
          list = JSON.parse(list)
        } catch (_) {
          list = null
        }
      }
      if (!Array.isArray(list)) list = []
      const hasItems = list.some(d => d && Array.isArray(d.items))
      const jobs = Array.isArray(parent.jobs) ? parent.jobs : []
      // Legacy records (no items yet): rebuild the rows from the synced jobs when available
      if (!hasItems && jobs.length > 0) list = jobs
      return mergeDetailsByJob(list.map(normalizeCashRequestDetail))
    },
    cashRequestSettlements: async (parent, args, { mongo }) => {
      const id = parent && (parent._id || parent.id)
      if (!id) return []
      return mongo.CashRequestSettlement.find({ cashRequestId: String(id), deletedAt: null })
        .sort({ createdAt: 1 })
        .toArray()
    },
  },
  Subscription: {
    CashRequest: {
      subscribe: requiresAuth.createResolver(
        withFilter(
          () => pubsub.asyncIterator(process.env.APP_NAME + '-' + process.env.APP_ENV + '-CashRequest'),
          (payload, args) => {
            return compareObject(payload.CashRequest.node, args.dataFilter)
          }
        )
      )
    }
  },
  Query: {
    getCashRequest: requiresAuth.createResolver(
      async (parent, { id }, { mongo }) => {
        if (!id) return null
        const query = ObjectId.isValid(id)
          ? { _id: ObjectId(id), deletedAt: null }
          : { $or: [{ cashRequestNo: id }, { cashNo: id }], deletedAt: null }
        return await mongo.CashRequest.findOne(query)
      }
    ),
    getLastCashRequest: requiresAuth.createResolver(
      async (parent, { prefixCashRequestNo }, { mongo }) => {
        if (!prefixCashRequestNo) return null
        const prefix = sanitizeRegex(prefixCashRequestNo.trim())
        // highest number on cashRequestNo, or on cashNo for documents not yet
        // migrated (db:migrate:cashRequestNo)
        const lastBy = async field => {
          const [doc] = await mongo.CashRequest.find({
            [field]: { $regex: `^${prefix}`, $options: 'i' },
            deletedAt: null,
          })
            .sort({ [field]: -1 })
            .limit(1)
            .toArray()
          return doc || null
        }
        const [byNew, byOld] = await Promise.all([lastBy('cashRequestNo'), lastBy('cashNo')])
        if (!byNew || !byOld) return byNew || byOld
        return String(byOld.cashNo) > String(byNew.cashRequestNo) ? byOld : byNew
      }
    ),
    allCashRequests: requiresAuth.createResolver(
      async (parent, { filter, first, skip, orderBy }, { mongo }) => {
        const limit = first || 20
        const offset = skip || 0
        const search = filter && filter.search
        let filters = await buildCashRequestFilters(mongo, filter)

        if (search) {
          const regexStr = sanitizeRegex(search.trim())
          const [matchedJobs, matchedUsers, matchedCustomers] = await Promise.all([
            mongo.JobPlanning.find({ jobPlanningNo: { $regex: regexStr, $options: 'i' }, deletedAt: null }).project({ _id: 1 }).toArray(),
            mongo.User.find({
              $or: [
                { fullName: { $regex: regexStr, $options: 'i' } },
                { username: { $regex: regexStr, $options: 'i' } },
              ],
              deletedAt: null
            }).project({ _id: 1 }).toArray(),
            mongo.Customer.find({ name: { $regex: regexStr, $options: 'i' }, deletedAt: null }).project({ _id: 1 }).toArray(),
          ])
          const jobIds = matchedJobs.map(j => String(j._id))
          const userIds = matchedUsers.map(u => String(u._id))
          const customerIds = matchedCustomers.map(c => String(c._id))

          filters = {
            ...filters,
            $or: [
              { cashRequestNo: { $regex: regexStr, $options: 'i' } },
              { cashNo: { $regex: regexStr, $options: 'i' } }, // not yet migrated (db:migrate:cashRequestNo)
              { cashType: { $regex: regexStr, $options: 'i' } },
              { destination: { $regex: regexStr, $options: 'i' } },
              { 'destinations.destination': { $regex: regexStr, $options: 'i' } },
              ...(jobIds.length > 0 ? [{ jobPlanningId: { $in: jobIds } }, { 'jobs.jobPlanningId': { $in: jobIds } }] : []),
              ...(userIds.length > 0 ? [{ userId: { $in: userIds } }, { employeeId: { $in: userIds } }] : []),
              ...(customerIds.length > 0 ? [{ customerId: { $in: customerIds } }, { 'jobs.customerId': { $in: customerIds } }] : []),
            ]
          }
        }

        filters = { ...filters, deletedAt: null }
        const obj = mongo.CashRequest.find(filters)

        if (first) obj.limit(limit)
        if (skip) obj.skip(offset)
        if (orderBy) obj.sort(buildMongoOrders(orderBy))
        else obj.sort({ createdAt: -1 })

        return await obj.toArray()
      }
    ),
    _allCashRequestsMeta: requiresAuth.createResolver(
      async (parent, { filter }, { mongo }) => {
        const search = filter && filter.search
        let filters = await buildCashRequestFilters(mongo, filter)

        if (search) {
          const regexStr = sanitizeRegex(search.trim())
          const [matchedJobs, matchedUsers, matchedCustomers] = await Promise.all([
            mongo.JobPlanning.find({ jobPlanningNo: { $regex: regexStr, $options: 'i' }, deletedAt: null }).project({ _id: 1 }).toArray(),
            mongo.User.find({
              $or: [
                { fullName: { $regex: regexStr, $options: 'i' } },
                { username: { $regex: regexStr, $options: 'i' } },
              ],
              deletedAt: null
            }).project({ _id: 1 }).toArray(),
            mongo.Customer.find({ name: { $regex: regexStr, $options: 'i' }, deletedAt: null }).project({ _id: 1 }).toArray(),
          ])
          const jobIds = matchedJobs.map(j => String(j._id))
          const userIds = matchedUsers.map(u => String(u._id))
          const customerIds = matchedCustomers.map(c => String(c._id))

          filters = {
            ...filters,
            $or: [
              { cashRequestNo: { $regex: regexStr, $options: 'i' } },
              { cashNo: { $regex: regexStr, $options: 'i' } }, // not yet migrated (db:migrate:cashRequestNo)
              { cashType: { $regex: regexStr, $options: 'i' } },
              { destination: { $regex: regexStr, $options: 'i' } },
              { 'destinations.destination': { $regex: regexStr, $options: 'i' } },
              ...(jobIds.length > 0 ? [{ jobPlanningId: { $in: jobIds } }, { 'jobs.jobPlanningId': { $in: jobIds } }] : []),
              ...(userIds.length > 0 ? [{ userId: { $in: userIds } }, { employeeId: { $in: userIds } }] : []),
              ...(customerIds.length > 0 ? [{ customerId: { $in: customerIds } }, { 'jobs.customerId': { $in: customerIds } }] : []),
            ]
          }
        }

        filters = { ...filters, deletedAt: null }
        const count = await mongo.CashRequest.countDocuments(filters)
        return { count }
      }
    ),
  },
  Mutation: {
    createCashRequest: requiresAuth.createResolver(async (parent, args, context) => {
      await checkPermissions(checkUserAuth)({ context })
      const { mongo, user } = context
      const { input } = args
      const currentUser = await mongo.User.findOne({ _id: ObjectId(user._id), deletedAt: null })

      if (!!currentUser) {
        if (!input.cashRequestNo) {
          return {
            success: false,
            message: "Bond No. (Cash Request No) is required.",
          }
        }

        input.isDraft = typeof input.isDraft === 'boolean' ? input.isDraft : false
        await prepareCashRequestInput(input, null, mongo)
        const cashRequest = await mongoCreate('CashRequest', input, context)
        return {
          success: true,
          message: input.isDraft
            ? "Cash request draft has been saved successfully!"
            : "Cash request has been created successfully!",
          cashRequest,
        }
      }

      return {
        success: false,
        message: "User is not authorized.",
      }
    }),
    updateCashRequest: requiresAuth.createResolver(async (parent, args, context) => {
      console.log('updateCashRequest')
      await checkPermissions(checkUserAuth)({ context })
      const { mongo, user } = context
      const { id, input } = args
      const currentUser = await mongo.User.findOne({ _id: ObjectId(user._id), deletedAt: null })

      if (!!currentUser) {
        if (id) {
          input.id = id
        }
        const existing = ObjectId.isValid(id)
          ? await mongo.CashRequest.findOne({ _id: ObjectId(id), deletedAt: null })
          : null
        await prepareCashRequestInput(input, existing, mongo)
        input["updatedAt"] = new Date().getTime()
        await mongoUpdate('CashRequest', input, context)
        const cashRequestResponse = await mongo.CashRequest.findOne({ _id: ObjectId(input.id), deletedAt: null })

        return {
          success: true,
          message: input.isDraft
            ? "Cash request draft has been updated successfully!"
            : "Cash request has been updated successfully!",
          cashRequest: cashRequestResponse,
        }
      }

      return {
        success: false,
        message: "User is not authorized."
      }
    }),
    deleteCashRequest: requiresAuth.createResolver(async (parent, args, context) => {
      await checkPermissions(checkUserAuth)({ context })
      const { mongo, user } = context
      const currentUser = await mongo.User.findOne({ _id: ObjectId(user._id), deletedAt: null })

      if (!!currentUser) {
        await mongoDelete('CashRequest', args, context)
        await softDeleteSettlements(mongo, [args.id])
        return {
          success: true,
          message: "Cash request has been deleted successfully!"
        }
      }

      return {
        success: false,
        message: "User is not authorized."
      }
    }),
    deleteCashRequests: requiresAuth.createResolver(async (parent, args, context) => {
      await checkPermissions(checkUserAuth)({ context })
      const { mongo, user } = context
      const currentUser = await mongo.User.findOne({ _id: ObjectId(user._id), deletedAt: null })

      if (!!currentUser) {
        await mongoMultiDelete('CashRequest', args, context)
        await softDeleteSettlements(mongo, args.ids)
        return {
          success: true,
          message: "Cash requests have been deleted successfully!"
        }
      }

      return {
        success: false,
        message: "User is not authorized."
      }
    }),
    // Sets statusOperation of each of args.cashRequestIds (without args.statusOperation):
    // to Finish when one of its cash request settlements has approvalStatus Approved;
    // otherwise to Due_3_Days / Due_5_Days when
    // - its status approval (latest decided approval) is Approved,
    // - today is later than the updatedAt of its Approved approval (reffId = its id,
    //   inactive null / false; the latest one when there are several), and
    // - the Job Planning No. of its first selected job ends with
    //   1 or 8 (Due_3_Days) or 2 or 9 (Due_5_Days).
    // Draft, Cancel and Finish cash requests are left as they are; updatedAt is kept.
    updateStatusOperation: requiresAuth.createResolver(async (parent, args, context) => {
      await checkPermissions(checkUserAuth)({ context })
      const { mongo, user } = context
      const currentUser = await mongo.User.findOne({ _id: ObjectId(user._id), deletedAt: null })
      if (!currentUser) {
        return { success: false, message: "User is not authorized.", updatedCount: 0 }
      }

      const ids = Array.from(new Set((args.cashRequestIds || []).map(String)))
        .filter(id => ObjectId.isValid(id))
        .map(id => ObjectId(id))
      if (ids.length === 0) {
        return { success: true, message: "No cash request to update.", updatedCount: 0 }
      }

      // A given statusOperation (e.g. Finish once the settlement is approved) is set as is
      // on the given cash requests (not deleted); updatedAt is kept, as for the Due rule
      if (args.statusOperation) {
        const changeQuery = { _id: { $in: ids }, deletedAt: null, statusOperation: { $ne: args.statusOperation } }
        const changing = await mongo.CashRequest.find(changeQuery).toArray()
        const res = await mongo.CashRequest.updateMany(
          changeQuery,
          { $set: { statusOperation: args.statusOperation } }
        )
        // Due 3 Days / Due 5 Days / Finish: notify each cash request's creator
        for (const cashRequest of changing) {
          await notifyCashRequestStatus(mongo, cashRequest, args.statusOperation, user._id)
        }
        const updatedCount =
          (res && (res.modifiedCount !== undefined ? res.modifiedCount : res.result && res.result.nModified)) || 0
        return {
          success: true,
          message: `${updatedCount} cash request(s) status operation set to ${args.statusOperation}.`,
          updatedCount,
        }
      }

      const startOfToday = new Date()
      startOfToday.setHours(0, 0, 0, 0)

      const cashRequests = await mongo.CashRequest.find({
        _id: { $in: ids },
        deletedAt: null,
        isDraft: { $ne: true },
        statusOperation: { $nin: ['Draft', 'Cancel', 'Finish', null] },
      }).toArray()

      let updatedCount = 0
      for (const cashRequest of cashRequests) {
        // settled: a (not deleted) settlement of this cash request whose approval status is
        // Approved → Finish
        if (await hasApprovedSettlement(mongo, cashRequest._id)) {
          await mongo.CashRequest.updateOne(
            { _id: cashRequest._id },
            { $set: { statusOperation: 'Finish' } }
          )
          await notifyCashRequestStatus(mongo, cashRequest, 'Finish', user._id)
          updatedCount += 1
          continue
        }

        // approval process finished: the final approver Approved (approvalStatus)
        if ((await getApprovalStatus(mongo, cashRequest._id)) !== 'Approved') continue

        // today is later than the approval's updatedAt (approved before today)
        const approvedAt = await getApprovedAt(mongo, cashRequest._id)
        if (!approvedAt || !(approvedAt < startOfToday)) continue

        const dueStatus = dueStatusFromJobPlanningNo(await getFirstJobPlanningNo(mongo, cashRequest))
        if (!dueStatus || dueStatus === cashRequest.statusOperation) continue

        await mongo.CashRequest.updateOne(
          { _id: cashRequest._id },
          { $set: { statusOperation: dueStatus } }
        )
        await notifyCashRequestStatus(mongo, cashRequest, dueStatus, user._id)
        updatedCount += 1
      }

      return {
        success: true,
        message: `${updatedCount} cash request(s) status operation updated.`,
        updatedCount,
      }
    }),
  }
}
