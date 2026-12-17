import requiresAuth, { checkUserAuth, checkPermissions } from 'src/utils/permissions'
import { ObjectId } from 'mongodb'
import buildMongoFilters from 'src/utils/buildMongoFilters.js'
import buildMongoOrders from 'src/utils/buildMongoOrders.js'
import { compareObject } from 'utils/model'
import pubsub from 'src/utils/pubsub'
import { withFilter } from 'graphql-subscriptions'
import { mongoCreate, mongoUpdate, mongoDelete, mongoMultiDelete } from 'utils/crud'
import { sanitizeRegex } from 'utils/common'
import _ from "lodash"

// Job plannings referenced by cash requests that are not a draft or cancelled (statusOperation set,
// not Draft or Cancel, isDraft not true): the jobPlanningId / jobPlanningNo of every row of
// cashRequestDetails, jobs and the legacy destinations, plus the top-level jobPlanningId.
// A jobPlanningId may hold an ObjectId (as ObjectId or string) or a Job Planning No.
async function getJobPlanningRefsInCashRequests(mongo) {
  const cashRequests = await mongo.CashRequest.find({
    deletedAt: null,
    isDraft: { $ne: true },
    statusOperation: { $nin: ['Draft', 'Cancel', null] },
  }).project({
    jobPlanningId: 1,
    'cashRequestDetails.jobPlanningId': 1,
    'cashRequestDetails.jobPlanningNo': 1,
    'jobs.jobPlanningId': 1,
    'destinations.jobPlanningId': 1,
  }).toArray()

  const ids = new Set()
  const nos = new Set()
  const addRef = ref => {
    if (!ref) return
    const value = String(ref).trim()
    if (!value) return
    if (ObjectId.isValid(value)) ids.add(value)
    else nos.add(value)
  }
  const rows = list => (Array.isArray(list) ? list.filter(r => r && typeof r === 'object') : [])

  ;(cashRequests || []).forEach(cr => {
    addRef(cr.jobPlanningId)
    rows(cr.cashRequestDetails).forEach(d => {
      addRef(d.jobPlanningId)
      if (d.jobPlanningNo) nos.add(String(d.jobPlanningNo).trim())
    })
    rows(cr.jobs).forEach(j => addRef(j.jobPlanningId))
    rows(cr.destinations).forEach(d => addRef(d.jobPlanningId))
  })

  return { ids: Array.from(ids), nos: Array.from(nos) }
}

export default {
  JobPlanning: {
    id: parent => parent._id || parent.id,
    statusOperation: parent => parent.statusOperation,
    size: parent => (parent.size !== undefined && parent.size !== null) ? parent.size : parent.containerSize,
    customer: async ({ customerId }, args, { dataloaders }) => {
      return customerId ? await dataloaders.get('customerByIdLoader').load(customerId) : null
    },
    consignee: async ({ consigneeId }, args, { dataloaders }) => {
      return consigneeId ? await dataloaders.get('customerByIdLoader').load(consigneeId) : null
    },
    shipper: async ({ shipperId }, args, { dataloaders }) => {
      return shipperId ? await dataloaders.get('customerByIdLoader').load(shipperId) : null
    },
    destinations: parent => {
      if (!parent || !parent.destinations) return []
      let list = parent.destinations
      if (typeof list === 'string') {
        try {
          list = JSON.parse(list)
        } catch (_) {
          list = [list]
        }
      }
      if (!Array.isArray(list)) return []
      return list.map(item => {
        if (typeof item === 'string') {
          return {
            destination: item,
            qty: null,
            size: null,
            sizeMeasurement: '',
            unitMeasurementQty: '',
            vehicleId: null,
            driverId: null,
            policeNo: '',
            driver: '',
          }
        }
        return {
          destination: (item && (item.destination || item.value || item.name)) || '',
          qty: (item && item.qty) ? parseInt(item.qty, 10) : null,
          size: (item && item.size) ? parseFloat(item.size) : null,
          sizeMeasurement: (item && (item.sizeMeasurement || item.sizeMeasurment)) || '',
          unitMeasurementQty: (item && item.unitMeasurementQty) || '',
          vehicleId: (item && item.vehicleId) || null,
          driverId: (item && item.driverId) || null,
          policeNo: (item && item.policeNo) || '',
          driver: (item && item.driver) || '',
        }
      })
    },
  },
  destinationObject: {
    vehicle: async ({ vehicleId }, args, { mongo }) => {
      if (!vehicleId) return null
      return await mongo.Vehicle.findOne({ _id: ObjectId(vehicleId), deletedAt: null })
    },
    driverUser: async ({ driverId }, args, { mongo }) => {
      if (!driverId) return null
      return await mongo.User.findOne({ _id: ObjectId(driverId), deletedAt: null })
    },
  },
  Subscription: {
    JobPlanning: {
      subscribe: requiresAuth.createResolver(
        withFilter(
          () => pubsub.asyncIterator(process.env.APP_NAME + '-' + process.env.APP_ENV + '-JobPlanning'),
          (payload, args) => {
            return compareObject(payload.JobPlanning.node, args.dataFilter)
          }
        )
      )
    }
  },
  Query: {
    getJobPlanning: requiresAuth.createResolver(
      async (parent, { id }, { mongo }) => {
        if (!id) return null
        const query = ObjectId.isValid(id) ? { _id: ObjectId(id), deletedAt: null } : { jobPlanningNo: id, deletedAt: null }
        return await mongo.JobPlanning.findOne(query)
      }
    ),
    getLastJobPlanning: requiresAuth.createResolver(
      async (parent, { prefixJobPlanningNo }, { mongo }) => {
        if (!prefixJobPlanningNo) return null
        const prefix = sanitizeRegex(prefixJobPlanningNo.trim())
        const [jobPlanning] = await mongo.JobPlanning.find({
          jobPlanningNo: { $regex: `^${prefix}`, $options: 'i' },
          deletedAt: null,
        })
          .sort({ jobPlanningNo: -1 })
          .limit(1)
          .toArray()

        return jobPlanning || null
      }
    ),
    allJobPlannings: requiresAuth.createResolver(
      async (parent, { filter, first, skip, orderBy }, { mongo }) => {
        const limit = first || 20
        const offset = skip || 0
        const { search, ...restFilter } = filter || {}
        let filters = buildMongoFilters(restFilter) || {}
        // Job plannings without the inactive field are active
        if (restFilter.inactive === false) filters.inactive = { $ne: true }

        if (search) {
          const regexStr = search.trim()
          filters = {
            ...filters,
            $or: [
              { jobPlanningNo: { $regex: regexStr, $options: 'i' } },
              { reffNo: { $regex: regexStr, $options: 'i' } },
              { containerSize: { $regex: regexStr, $options: 'i' } },
              { size: { $regex: regexStr, $options: 'i' } },
              { carType: { $regex: regexStr, $options: 'i' } },
              { sizeMeasurement: { $regex: regexStr, $options: 'i' } },
            ]
          }
        }

        filters = { ...filters, deletedAt: null }
        const obj = mongo.JobPlanning.find(filters)

        if (first) obj.limit(limit)
        if (skip) obj.skip(offset)
        if (orderBy) obj.sort(buildMongoOrders(orderBy))
        else obj.sort({ createdAt: -1 })

        return await obj.toArray()
      }
    ),
    _allJobPlanningsMeta: requiresAuth.createResolver(
      async (parent, { filter }, { mongo }) => {
        const { search, ...restFilter } = filter || {}
        let filters = buildMongoFilters(restFilter) || {}
        // Job plannings without the inactive field are active
        if (restFilter.inactive === false) filters.inactive = { $ne: true }

        if (search) {
          const regexStr = search.trim()
          filters = {
            ...filters,
            $or: [
              { jobPlanningNo: { $regex: regexStr, $options: 'i' } },
              { reffNo: { $regex: regexStr, $options: 'i' } },
              { containerSize: { $regex: regexStr, $options: 'i' } },
              { size: { $regex: regexStr, $options: 'i' } },
              { carType: { $regex: regexStr, $options: 'i' } },
              { sizeMeasurement: { $regex: regexStr, $options: 'i' } },
            ]
          }
        }

        filters = { ...filters, deletedAt: null }
        const count = await mongo.JobPlanning.countDocuments(filters)
        return { count }
      }
    ),
  },
  Mutation: {
    createJobPlanning: requiresAuth.createResolver(async (parent, args, context) => {
      await checkPermissions(checkUserAuth)({ context })
      const { mongo, user } = context
      const { input } = args
      const currentUser = await mongo.User.findOne({ _id: ObjectId(user._id), deletedAt: null })

      if (!!currentUser) {
        if (!input.jobPlanningNo) {
          return {
            success: false,
            message: "Job Planning No is required.",
          }
        }

        input.isDraft = typeof input.isDraft === 'boolean' ? input.isDraft : false
        const jobPlanning = await mongoCreate('JobPlanning', input, context)
        return {
          success: true,
          message: input.isDraft
            ? "Job planning draft has been saved successfully!"
            : "Job planning has been created successfully!",
          jobPlanning,
        }
      }

      return {
        success: false,
        message: "User is not authorized.",
      }
    }),
    updateJobPlanning: requiresAuth.createResolver(async (parent, args, context) => {
      await checkPermissions(checkUserAuth)({ context })
      const { mongo, user } = context
      const { id, input } = args
      const currentUser = await mongo.User.findOne({ _id: ObjectId(user._id), deletedAt: null })

      if (!!currentUser) {
        const existing = await mongo.JobPlanning.findOne({ _id: ObjectId(id), deletedAt: null })
        if (!existing) {
          return { success: false, message: "Job planning not found." }
        }
        // Only Draft job plannings (or legacy ones without a status) can be edited, except by a SuperAdmin
        if (currentUser.role !== 'SuperAdmin' && existing.statusOperation && existing.statusOperation !== 'Draft') {
          return {
            success: false,
            message: `Job planning with status ${existing.statusOperation} cannot be edited. Only Draft can be edited.`,
          }
        }
        if (id) {
          input.id = id
        }
        if (typeof input.isDraft === 'boolean') {
          input.isDraft = input.isDraft
        }
        input["updatedAt"] = new Date().getTime()
        await mongoUpdate('JobPlanning', input, context)
        const jobPlanningResponse = await mongo.JobPlanning.findOne({ _id: ObjectId(input.id), deletedAt: null })

        return {
          success: true,
          message: input.isDraft
            ? "Job planning draft has been updated successfully!"
            : "Job planning has been updated successfully!",
          jobPlanning: jobPlanningResponse,
        }
      }

      return {
        success: false,
        message: "User is not authorized."
      }
    }),
    deleteJobPlanning: requiresAuth.createResolver(async (parent, args, context) => {
      await checkPermissions(checkUserAuth)({ context })
      const { mongo, user } = context
      const currentUser = await mongo.User.findOne({ _id: ObjectId(user._id), deletedAt: null })

      if (!!currentUser) {
        await mongoDelete('JobPlanning', args, context)
        return {
          success: true,
          message: "Job planning has been deleted successfully!"
        }
      }

      return {
        success: false,
        message: "User is not authorized."
      }
    }),
    deleteJobPlannings: requiresAuth.createResolver(async (parent, args, context) => {
      await checkPermissions(checkUserAuth)({ context })
      const { mongo, user } = context
      const currentUser = await mongo.User.findOne({ _id: ObjectId(user._id), deletedAt: null })

      if (!!currentUser) {
        await mongoMultiDelete('JobPlanning', args, context)
        return {
          success: true,
          message: "Job plannings have been deleted successfully!"
        }
      }

      return {
        success: false,
        message: "User is not authorized."
      }
    }),
    // Check and Fix Status Operation: a job planning used in a cash request that is not a draft or
    // cancelled becomes OnProgress. Only Draft / Pending / unset job plannings are changed;
    // OnProgress and later statuses (Invoicing, Finished) and Cancel are kept. updatedAt is kept.
    checkJobPlanningStatusOperation: requiresAuth.createResolver(async (parent, args, context) => {
      await checkPermissions(checkUserAuth)({ context })
      const { mongo, user } = context
      const currentUser = await mongo.User.findOne({ _id: ObjectId(user._id), deletedAt: null })
      if (!currentUser) {
        return { success: false, message: "User is not authorized.", updatedCount: 0 }
      }

      const { ids, nos } = await getJobPlanningRefsInCashRequests(mongo)
      const refs = [
        ...(ids.length > 0 ? [{ _id: { $in: ids.map(id => ObjectId(id)) } }, { _id: { $in: ids } }] : []),
        ...(nos.length > 0 ? [{ jobPlanningNo: { $in: nos } }] : []),
      ]
      if (refs.length === 0) {
        return { success: true, message: "No job planning is used in a cash request.", updatedCount: 0 }
      }

      const res = await mongo.JobPlanning.updateMany(
        {
          deletedAt: null,
          statusOperation: { $in: ['Draft', 'Pending', null] },
          $or: refs,
        },
        { $set: { statusOperation: 'OnProgress' } }
      )
      const updatedCount =
        (res && (res.modifiedCount !== undefined ? res.modifiedCount : res.result && res.result.nModified)) || 0

      return {
        success: true,
        message: `${updatedCount} job planning(s) status operation set to OnProgress.`,
        updatedCount,
      }
    }),
  }
}
