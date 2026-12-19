// CostSheet: cost sheet of a job, Trucking or EXIM (costSheets collection). See
// schema/costSheet.gql.
import { getApprovalStatus, getApprovalUpdatedAt, isApproverOf } from 'utils/approval'
import requiresAuth, { checkUserAuth, checkPermissions } from 'src/utils/permissions'
import { ObjectId, Decimal128 } from 'mongodb'
import moment from 'moment'
import buildMongoOrders from 'src/utils/buildMongoOrders.js'
import { compareObject } from 'utils/model'
import pubsub from 'src/utils/pubsub'
import { withFilter } from 'graphql-subscriptions'
import { mongoCreate, mongoUpdate, mongoDelete } from 'utils/crud'
import { sanitizeRegex } from 'utils/common'

export const COST_SHEET_TYPES = ['TRUCKING', 'EXIM']
const PAID_TO_TYPES = ['VENDOR', 'DRIVER', 'AGENT', 'OTHER']
// statuses in which a submitted cost sheet is locked (only invoiceNo / remarks change)
const LOCKED_APPROVAL_STATUSES = ['Pending', 'Approved', 'Rejected']

// ---------------------------------------------------------------- value helpers

// A 24-hex ObjectId (ObjectId.isValid also accepts any 12-character string, such as a
// Job Planning No. like "CT32611118 A")
export const isObjectId = value => /^[0-9a-fA-F]{24}$/.test(value === undefined || value === null ? '' : String(value))

// valid id → ObjectId, anything else → null
const oid = value => (value && isObjectId(value) ? ObjectId(String(value)) : null)

// ObjectId / string → string, empty → null (for String fields of the API)
const idText = value => (value === undefined || value === null || value === '' ? null : String(value))

// ids may be stored as ObjectId or string
const idMatch = id => (isObjectId(id) ? { $in: [ObjectId(String(id)), String(id)] } : String(id))

const num = value => {
  if (value && value._bsontype === 'Decimal128') value = value.toString()
  const n = parseFloat(value)
  return Number.isFinite(n) ? n : 0
}

const text = value => (value === undefined || value === null ? '' : String(value).trim())
// upper-case, single spaces (police no., B/L no., ports, currency)
const code = value => text(value).replace(/\s+/g, ' ').toUpperCase()
const nullable = value => value || null

// Date input (Date / ms / string) → Date, empty → null
const toDate = value => {
  if (value === undefined || value === null || value === '') return null
  const date = value instanceof Date ? value : new Date(value)
  return Number.isFinite(date.valueOf()) ? date : null
}

// IDR in whole rupiah, other currencies to 2 decimals
export const roundMoney = (value, currency) =>
  currency === 'IDR' ? Math.round(num(value)) : Math.round(num(value) * 100) / 100

const pad4 = n => String(n).padStart(4, '0')

// ---------------------------------------------------------------- charges / totals

// One charge line from a CostSheetChargeInput. type: the cost sheet type. The rate to
// IDR is the line's own exchangeRate (1 for IDR); there is no cost sheet level rate.
// Lines without description, price and cost are dropped (null).
export function buildCharge(input, index, { type } = {}) {
  const c = input || {}
  const description = text(c.description)
  const price = num(c.price)
  const costAmount = num(c.costAmount)
  if (!description && !price && !costAmount) return null

  const currency = code(c.currency) || 'IDR'
  const rate = currency === 'IDR' ? 1 : num(c.exchangeRate)
  const qty = c.qty === undefined || c.qty === null || c.qty === '' ? 1 : num(c.qty)
  const revenueAmount = roundMoney(qty * price, currency)
  const cost = roundMoney(costAmount, currency)
  const paidToName = text(c.paidTo && c.paidTo.name)
  const paidToType = c.paidTo && PAID_TO_TYPES.includes(c.paidTo.type) ? c.paidTo.type : paidToName ? 'OTHER' : null

  return {
    _id: oid(c.id) || new ObjectId(),
    index: index + 1,
    chargeId: oid(c.chargeId),
    description,
    qty,
    currency,
    exchangeRate: Decimal128.fromString(String(rate > 0 ? rate : 0)),
    price: roundMoney(price, currency),
    revenue: { amount: revenueAmount, amountIdr: Math.round(revenueAmount * (rate > 0 ? rate : 0)) },
    cost: { amount: cost, amountIdr: Math.round(cost * (rate > 0 ? rate : 0)) },
    paidTo: paidToName || paidToType ? { type: paidToType, id: oid(c.paidTo && c.paidTo.id), name: paidToName } : null,
  }
}

export function chargeTotals(charges) {
  const lines = Array.isArray(charges) ? charges : []
  const revenueIdr = lines.reduce((sum, c) => sum + num(c && c.revenue && c.revenue.amountIdr), 0)
  const costIdr = lines.reduce((sum, c) => sum + num(c && c.cost && c.cost.amountIdr), 0)
  const usdLines = lines.filter(c => c && c.currency === 'USD')
  const revenueUsd = usdLines.reduce((sum, c) => sum + num(c.revenue && c.revenue.amount), 0)
  const costUsd = usdLines.reduce((sum, c) => sum + num(c.cost && c.cost.amount), 0)
  const profitIdr = revenueIdr - costIdr
  return {
    revenueUsd: Math.round(revenueUsd * 100) / 100,
    revenueIdr,
    costIdr,
    costUsd: Math.round(costUsd * 100) / 100,
    profitIdr,
    marginPct: revenueIdr > 0 ? Math.round((profitIdr / revenueIdr) * 1000) / 10 : null,
  }
}

// ---------------------------------------------------------------- filters

function buildCostSheetFilters(filter) {
  const f = filter || {}
  const out = { deletedAt: null }
  if (f._id_in) out._id = { $in: f._id_in.filter(isObjectId).map(id => ObjectId(id)) }
  if (f._id_nin) out._id = { ...(out._id || {}), $nin: f._id_nin.filter(isObjectId).map(id => ObjectId(id)) }
  if (f.accountId) out.accountId = idMatch(f.accountId)
  if (f.costSheetType) out.costSheetType = f.costSheetType
  if (f.jobPlanningId) out.jobPlanningId = idMatch(f.jobPlanningId)
  if (f.billingToId) out.billingToId = idMatch(f.billingToId)
  if (f.costSheetNo) out.costSheetNo = f.costSheetNo
  if (f.costSheetNo_regex) out.costSheetNo = { $regex: sanitizeRegex(f.costSheetNo_regex.trim()), $options: 'i' }
  if (f.invoiceNo) out.invoiceNo = f.invoiceNo
  if (f.invoiceNo_regex) out.invoiceNo = { $regex: sanitizeRegex(f.invoiceNo_regex.trim()), $options: 'i' }
  if (f.userId) out.userId = idMatch(f.userId)
  // isDraft false also matches cost sheets saved without isDraft
  if (typeof f.isDraft === 'boolean') out.isDraft = f.isDraft ? true : { $ne: true }
  const range = (gte, lte) => ({
    ...(toDate(gte) ? { $gte: toDate(gte) } : {}),
    ...(toDate(lte) ? { $lte: toDate(lte) } : {}),
  })
  if (f.etd_gte || f.etd_lte) out.etd = range(f.etd_gte, f.etd_lte)
  // createdAt is stored in ms
  if (f.createdAt_gte || f.createdAt_lte) {
    out.createdAt = {
      ...(toDate(f.createdAt_gte) ? { $gte: toDate(f.createdAt_gte).valueOf() } : {}),
      ...(toDate(f.createdAt_lte) ? { $lte: toDate(f.createdAt_lte).valueOf() } : {}),
    }
  }
  if (Array.isArray(f.OR) && f.OR.length > 0) out.$or = f.OR.map(buildCostSheetFilters)
  const and = Array.isArray(f.AND) && f.AND.length > 0 ? f.AND.map(buildCostSheetFilters) : []
  if (f.search && f.search.trim()) {
    const regex = { $regex: sanitizeRegex(f.search.trim()), $options: 'i' }
    and.push({
      $or: [
        { costSheetNo: regex },
        { jobPlanningNo: regex },
        { invoiceNo: regex },
        { billingToName: regex },
        { 'shipmentDetail.trucking.policeNo': regex },
        { 'shipmentDetail.trucking.doNo': regex },
        { 'shipmentDetail.exim.mblNo': regex },
        { 'shipmentDetail.exim.hblNo': regex },
        // cost sheets saved before shipmentDetail (until yarn db:migrate:costSheetShipmentDetail)
        { 'trucking.policeNo': regex },
        { 'trucking.doNo': regex },
        { 'exim.mblNo': regex },
        { 'exim.hblNo': regex },
      ],
    })
  }
  if (and.length > 0) out.$and = and
  return out
}

// ---------------------------------------------------------------- lookups

function findJobPlanning(mongo, id) {
  if (!id) return null
  return isObjectId(id)
    ? mongo.JobPlanning.findOne({ _id: ObjectId(String(id)), deletedAt: null })
    : mongo.JobPlanning.findOne({ jobPlanningNo: String(id), deletedAt: null })
}

const findCustomer = (mongo, id) => (isObjectId(id) ? mongo.Customer.findOne({ _id: ObjectId(String(id)) }) : null)
const findUser = (mongo, id) => (isObjectId(id) ? mongo.User.findOne({ _id: ObjectId(String(id)) }) : null)

async function currentUserOf(context) {
  const { mongo, user } = context
  if (!user || !isObjectId(user._id)) return null
  return mongo.User.findOne({ _id: ObjectId(String(user._id)), deletedAt: null })
}

// ---------------------------------------------------------------- numbering

async function numberPrefix(mongo, accountId, type, date = new Date()) {
  const account = isObjectId(accountId) ? await mongo.Account.findOne({ _id: ObjectId(String(accountId)) }) : null
  const initial = code(account && account.initial) || 'CBM'
  return `${initial}/CS-${type}/${moment(date).format('YYMM')}/`
}

// highest sequence already used with the prefix (also covers data saved before the counter)
async function maxUsedSequence(mongo, prefix) {
  const [last] = await mongo.CostSheet.find({ costSheetNo: { $regex: `^${sanitizeRegex(prefix)}` } })
    .sort({ sequence: -1, costSheetNo: -1 })
    .limit(1)
    .toArray()
  if (!last) return 0
  return last.sequence || parseInt(String(last.costSheetNo).slice(prefix.length), 10) || 0
}

// next number from the atomic counter (counters collection, one per account / type / month)
async function takeCostSheetNo(mongo, accountId, type) {
  const prefix = await numberPrefix(mongo, accountId, type)
  const key = `CostSheet:${prefix}`
  try {
    await mongo.Counter.updateOne({ _id: key }, { $max: { seq: await maxUsedSequence(mongo, prefix) } }, { upsert: true })
  } catch (err) {
    // two first saves of the month at once: the other upsert created the counter
    if (!/E11000|duplicate/i.test(err.message)) throw err
  }
  const res = await mongo.Counter.findOneAndUpdate(
    { _id: key },
    { $inc: { seq: 1 } },
    { upsert: true, returnDocument: 'after' }
  )
  const sequence = (res && res.value && res.value.seq) || 1
  return { costSheetNo: `${prefix}${pad4(sequence)}`, sequence }
}

async function previewCostSheetNo(mongo, accountId, type) {
  const prefix = await numberPrefix(mongo, accountId, type)
  const counter = await mongo.Counter.findOne({ _id: `CostSheet:${prefix}` })
  const sequence = Math.max((counter && counter.seq) || 0, await maxUsedSequence(mongo, prefix)) + 1
  return `${prefix}${pad4(sequence)}`
}

// ---------------------------------------------------------------- document

async function buildTrucking(mongo, input, prev) {
  const t = input || {}
  const p = prev || {}
  const pick = key => (t[key] !== undefined ? t[key] : p[key])
  const [shipper, consignee, driver] = await Promise.all([
    findCustomer(mongo, pick('shipperId')),
    findCustomer(mongo, pick('consigneeId')),
    findUser(mongo, pick('driverId')),
  ])
  return {
    shipperId: shipper ? shipper._id : null,
    shipperName: shipper ? shipper.name || null : null,
    consigneeId: consignee ? consignee._id : null,
    consigneeName: consignee ? consignee.name || null : null,
    meansOfTransport: nullable(text(pick('meansOfTransport'))),
    policeNo: nullable(code(pick('policeNo'))),
    doNo: nullable(text(pick('doNo'))),
    vehicleId: oid(pick('vehicleId')),
    driverId: driver ? driver._id : null,
    driverName: driver ? driver.fullName || null : nullable(text(pick('driverName'))),
  }
}

function buildExim(input, prev) {
  const e = input || {}
  const p = prev || {}
  const pick = key => (e[key] !== undefined ? e[key] : p[key])
  return {
    volume: nullable(text(pick('volume'))),
    mblNo: nullable(code(pick('mblNo'))),
    hblNo: nullable(code(pick('hblNo'))),
    agentName: nullable(text(pick('agentName'))),
    feeder: nullable(text(pick('feeder'))),
    pol: nullable(code(pick('pol'))),
    pod: nullable(code(pick('pod'))),
    connecting: nullable(text(pick('connecting'))),
    eta: toDate(pick('eta')),
  }
}

// Shipment Details of a saved cost sheet. Cost sheets saved before shipmentDetail
// kept trucking / exim at the top level (moved by yarn db:migrate:costSheetShipmentDetail).
export const shipmentDetailOf = costSheet => {
  const c = costSheet || {}
  if (c.shipmentDetail) return { trucking: c.shipmentDetail.trucking || null, exim: c.shipmentDetail.exim || null }
  return { trucking: c.trucking || null, exim: c.exim || null }
}

// a saved charge line → CostSheetChargeInput (to keep it when charges are not sent)
const chargeAsInput = c => ({
  id: idText(c._id),
  chargeId: idText(c.chargeId),
  description: c.description,
  qty: c.qty,
  currency: c.currency,
  exchangeRate: num(c.exchangeRate),
  price: c.price,
  costAmount: c.cost && c.cost.amount,
  paidTo: c.paidTo ? { ...c.paidTo, id: idText(c.paidTo.id) } : null,
})

// fields still empty for a Submit
function missingOnSubmit(doc) {
  const missing = []
  if (!doc.billingToId) missing.push('Billing To')
  if (!doc.etd) missing.push('ETD')
  const detail = doc.shipmentDetail || {}
  if (doc.costSheetType === 'TRUCKING') {
    const t = detail.trucking || {}
    if (!t.shipperId) missing.push('Shipper')
    if (!t.consigneeId) missing.push('Consignee')
    // Means of Transport and No Truck come from the Job Planning (optional): required only with one
    if (doc.jobPlanningId && !t.meansOfTransport) missing.push('Means of Transport')
    if (doc.jobPlanningId && !t.policeNo) missing.push('No Truck')
  } else {
    const e = detail.exim || {}
    if (!e.volume) missing.push('Volume / Quantity')
    if (!e.mblNo) missing.push('MBL/MAWB No.')
    if (!e.agentName) missing.push('Agent')
    if (!e.pol) missing.push('POL')
    if (!e.pod) missing.push('POD')
    if (e.eta && doc.etd && e.eta < doc.etd) return ['ETA must not be before ETD']
  }
  if (!doc.charges.length) missing.push('at least 1 charge')
  else if (doc.charges.some(c => !c.description)) missing.push('Description of Charges on every charge')
  if (doc.charges.some(c => c.currency !== 'IDR' && !(num(c.exchangeRate) > 0))) missing.push('exchange rate of the non-IDR charges')
  return missing
}

// Document fields from a CostSheetInput; existing: the saved cost sheet (update)
async function buildDoc(mongo, input, existing) {
  const prev = existing || {}
  const has = key => input[key] !== undefined && input[key] !== null
  const pickText = key => (has(key) ? nullable(text(input[key])) : prev[key] === undefined ? null : prev[key])

  // the type is fixed once saved (it is part of the number)
  const costSheetType = prev.costSheetType || input.costSheetType
  if (!COST_SHEET_TYPES.includes(costSheetType)) return { error: 'Cost Sheet Type (TRUCKING or EXIM) is required.' }

  // Job Planning: its _id (looked up by id or Job Planning No.) and its No.
  let jobPlanningId = prev.jobPlanningId || null
  let jobPlanningNo = prev.jobPlanningNo || null
  if (has('jobPlanningId') && text(input.jobPlanningId) !== idText(prev.jobPlanningId)) {
    if (!text(input.jobPlanningId)) {
      jobPlanningId = null
      jobPlanningNo = null
    } else {
      const jobPlanning = await findJobPlanning(mongo, text(input.jobPlanningId))
      if (!jobPlanning) return { error: 'Job planning not found.' }
      jobPlanningId = jobPlanning._id
      jobPlanningNo = jobPlanning.jobPlanningNo || null
    }
  }

  // Billing To: customer id + name
  let billingToId = prev.billingToId || null
  let billingToName = prev.billingToName || null
  if (has('billingToId') && text(input.billingToId) !== idText(prev.billingToId)) {
    if (!text(input.billingToId)) {
      billingToId = null
      billingToName = null
    } else {
      const customer = await findCustomer(mongo, input.billingToId)
      if (!customer) return { error: 'Billing To customer not found.' }
      billingToId = customer._id
      billingToName = customer.name || null
    }
  }

  // Shipment Details: only the block of the cost sheet's type
  const detailInput = input.shipmentDetail || {}
  const prevDetail = shipmentDetailOf(prev)
  const shipmentDetail = {
    trucking: costSheetType === 'TRUCKING' ? await buildTrucking(mongo, detailInput.trucking, prevDetail.trucking) : null,
    exim: costSheetType === 'EXIM' ? buildExim(detailInput.exim, prevDetail.exim) : null,
  }

  const chargeInputs = has('charges') ? input.charges : (prev.charges || []).map(chargeAsInput)
  const charges = chargeInputs
    .map((c, i) => buildCharge(c, i, { type: costSheetType }))
    .filter(Boolean)
    .map((c, i) => ({ ...c, index: i + 1 }))

  const doc = {
    costSheetType,
    jobPlanningId,
    jobPlanningNo,
    billingToId,
    billingToName,
    billingToAddress: pickText('billingToAddress'),
    etd: input.etd !== undefined ? toDate(input.etd) : prev.etd || null,
    shipmentDetail,
    charges,
    totals: chargeTotals(charges),
    invoiceNo: pickText('invoiceNo'),
    remarks: pickText('remarks'),
    isDraft: typeof input.isDraft === 'boolean' ? input.isDraft : Boolean(prev.isDraft),
  }

  if (!doc.isDraft) {
    const missing = missingOnSubmit(doc)
    if (missing.length > 0) {
      return { error: missing[0].startsWith('ETA') ? `${missing[0]}.` : `Please fill in: ${missing.join(', ')}.` }
    }
  }
  return { doc }
}

async function isLocked(mongo, costSheet) {
  if (!costSheet || costSheet.isDraft) return false
  const status = await getApprovalStatus(mongo, costSheet._id)
  return LOCKED_APPROVAL_STATUSES.includes(status)
}

// ---------------------------------------------------------------- resolvers

const idFields = keys => Object.fromEntries(keys.map(key => [key, parent => idText(parent[key])]))

export default {
  CostSheet: {
    id: parent => idText(parent._id || parent.id),
    ...idFields(['accountId', 'userId', 'jobPlanningId', 'billingToId']),
    shipmentDetail: parent => shipmentDetailOf(parent),
    charges: parent => (Array.isArray(parent.charges) ? parent.charges : []),
    totals: parent => parent.totals || chargeTotals(parent.charges),
    isDraft: parent => Boolean(parent.isDraft),
    jobPlanning: (parent, args, { mongo }) => findJobPlanning(mongo, idText(parent.jobPlanningId)),
    billingTo: (parent, args, { dataloaders }) =>
      isObjectId(parent.billingToId) ? dataloaders.get('customerByIdLoader').load(String(parent.billingToId)) : null,
    user: (parent, args, { dataloaders }) =>
      isObjectId(parent.userId) ? dataloaders.get('userByIdLoader').load(String(parent.userId)) : null,
    // current status of the approval process (utils/approval getApprovalStatus)
    approvalStatus: (parent, args, { mongo }) => getApprovalStatus(mongo, parent && (parent._id || parent.id)),
    approvalUpdatedAt: (parent, args, { mongo }) => getApprovalUpdatedAt(mongo, parent && (parent._id || parent.id)),
    isEditable: async (parent, args, { mongo }) => !(await isLocked(mongo, parent)),
  },
  CostSheetTrucking: idFields(['shipperId', 'consigneeId', 'vehicleId', 'driverId']),
  CostSheetCharge: {
    id: parent => idText(parent._id || parent.id),
    ...idFields(['chargeId']),
    exchangeRate: parent => num(parent.exchangeRate),
  },
  CostSheetPaidTo: idFields(['id']),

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
    previewCostSheetNo: requiresAuth.createResolver(async (parent, { costSheetType, accountId }, context) => {
      if (!COST_SHEET_TYPES.includes(costSheetType)) return null
      const currentUser = await currentUserOf(context)
      return previewCostSheetNo(context.mongo, accountId || (currentUser && currentUser.accountId), costSheetType)
    }),
  },
  Mutation: {
    createCostSheet: requiresAuth.createResolver(async (parent, { input }, context) => {
      await checkPermissions(checkUserAuth)({ context })
      const { mongo } = context
      const currentUser = await currentUserOf(context)
      if (!currentUser) return { success: false, message: 'User is not authorized.' }

      const { doc, error } = await buildDoc(mongo, input)
      if (error) return { success: false, message: error }
      const accountId = oid(input.accountId) || oid(currentUser.accountId)

      // the number comes from the counter; retry on the (rare) clash with the unique index
      let created
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const { costSheetNo, sequence } = await takeCostSheetNo(mongo, accountId, doc.costSheetType)
        created = await mongoCreate(
          'CostSheet',
          { ...doc, costSheetNo, sequence, accountId, userId: currentUser._id },
          context
        )
        // mongoCreate hides the driver error: retry only when the number turned out to be taken
        if (!(created instanceof Error)) break
        if (!(await mongo.CostSheet.findOne({ accountId, costSheetNo }))) break
      }
      if (!created || created instanceof Error) return { success: false, message: 'Failed to create the cost sheet.' }

      const costSheet = await mongo.CostSheet.findOne({ _id: created._id })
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

      const existing = isObjectId(id) ? await mongo.CostSheet.findOne({ _id: ObjectId(String(id)), deletedAt: null }) : null
      if (!existing) return { success: false, message: 'Cost sheet not found.' }

      // submitted and in approval / decided: only Invoice No. and Remarks can change.
      // An input with just those two (the view page's "Update Invoice") changes nothing else either
      const billingOnly = Object.keys(input).every(key => ['invoiceNo', 'remarks'].includes(key))
      let doc
      if (billingOnly || (await isLocked(mongo, existing))) {
        if (!(await isApproverOf(mongo, existing._id, currentUser._id))) {
          return { success: false, message: 'Only an approver of this cost sheet can update the invoice.' }
        }
        doc = {
          invoiceNo: input.invoiceNo !== undefined ? nullable(text(input.invoiceNo)) : existing.invoiceNo || null,
          remarks: input.remarks !== undefined ? nullable(text(input.remarks)) : existing.remarks || null,
        }
      } else {
        const built = await buildDoc(mongo, input, existing)
        if (built.error) return { success: false, message: built.error }
        doc = built.doc
      }

      const updated = await mongoUpdate(
        'CostSheet',
        { id: existing._id, ...doc, updatedAt: new Date().getTime() },
        context
      )
      if (updated instanceof Error) return { success: false, message: 'Failed to update the cost sheet.' }
      // saved before shipmentDetail: drop the old top-level blocks now held in shipmentDetail
      if (doc.shipmentDetail && (existing.trucking !== undefined || existing.exim !== undefined)) {
        await mongo.CostSheet.updateOne({ _id: existing._id }, { $unset: { trucking: '', exim: '' } })
      }

      const costSheet = await mongo.CostSheet.findOne({ _id: existing._id })
      return {
        success: true,
        message: costSheet.isDraft ? 'Cost sheet draft has been updated successfully!' : 'Cost sheet has been updated successfully!',
        costSheet,
      }
    }),
    deleteCostSheet: requiresAuth.createResolver(async (parent, args, context) => {
      await checkPermissions(checkUserAuth)({ context })
      const currentUser = await currentUserOf(context)
      if (!currentUser) return { success: false, message: 'User is not authorized.' }
      const existing = isObjectId(args.id) ? await context.mongo.CostSheet.findOne({ _id: ObjectId(String(args.id)) }) : null
      if (existing && (await isLocked(context.mongo, existing))) {
        return { success: false, message: 'A cost sheet in approval cannot be deleted.' }
      }
      await mongoDelete('CostSheet', args, context)
      return { success: true, message: 'Cost sheet has been deleted successfully!' }
    }),
  },
}
