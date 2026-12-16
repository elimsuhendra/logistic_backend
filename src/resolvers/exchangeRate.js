import requiresAuth, { checkUserAuth, checkPermissions } from 'src/utils/permissions'
import { ObjectId } from 'mongodb'

const BASE_CURRENCY = 'IDR'
const CURRENCY_CODE_REGEX = /^[A-Z]{3}$/
const MAX_RATES = 366
const DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/

const isValidDate = (value) => {
  if (!DATE_REGEX.test(value || '')) return false
  const d = new Date(`${value}T00:00:00.000Z`)
  return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value
}

const normalizeCurrency = (value) => String(value || '').trim().toUpperCase()

const isSupportedPair = (fromCurrency, toCurrency) =>
  toCurrency === BASE_CURRENCY && fromCurrency !== BASE_CURRENCY && CURRENCY_CODE_REGEX.test(fromCurrency)

const fail = (message) => ({ success: false, message, savedCount: 0 })

export default {
  ExchangeRate: {
    id: parent => parent._id || parent.id,
    rate: parent => Number(parent.rate),
  },
  Query: {
    allExchangeRates: requiresAuth.createResolver(async (parent, args, { mongo }) => {
      const fromCurrency = normalizeCurrency(args.fromCurrency)
      const toCurrency = normalizeCurrency(args.toCurrency)
      const { startDate, endDate } = args

      if (!isSupportedPair(fromCurrency, toCurrency)) return []
      if (!isValidDate(startDate) || !isValidDate(endDate) || endDate < startDate) return []

      return await mongo.ExchangeRate.find({
        fromCurrency,
        toCurrency,
        date: { $gte: startDate, $lte: endDate },
        deletedAt: null,
      }).sort({ date: 1 }).toArray()
    }),
  },
  Mutation: {
    upsertExchangeRates: requiresAuth.createResolver(async (parent, args, context) => {
      await checkPermissions(checkUserAuth)({ context })
      const { mongo, user } = context

      const currentUser = user && user._id
        ? await mongo.User.findOne({ _id: ObjectId(user._id), deletedAt: null })
        : null
      if (!currentUser || currentUser.inactive || !['Finance', 'SuperAdmin'].includes(currentUser.role)) {
        return fail('User is not authorized!')
      }

      const fromCurrency = normalizeCurrency(args.fromCurrency)
      const toCurrency = normalizeCurrency(args.toCurrency)
      if (!isSupportedPair(fromCurrency, toCurrency)) {
        return fail(`Rates must convert a foreign currency code (e.g. USD) to ${BASE_CURRENCY}.`)
      }

      const rates = args.rates || []
      if (rates.length === 0) return fail('No rates to save.')
      if (rates.length > MAX_RATES) return fail(`Too many rates. Maximum ${MAX_RATES} days per submit.`)

      const errors = []
      const seen = new Set()
      rates.forEach((r, i) => {
        if (!isValidDate(r.date)) errors.push({ field: 'date', path: `rates.${i}.date`, message: `Invalid date: ${r.date}` })
        else if (seen.has(r.date)) errors.push({ field: 'date', path: `rates.${i}.date`, message: `Duplicate date: ${r.date}` })
        else seen.add(r.date)
        if (!(Number(r.rate) > 0) || !isFinite(Number(r.rate))) {
          errors.push({ field: 'rate', path: `rates.${i}.rate`, message: `Rate must be greater than 0 (${r.date})` })
        }
      })
      if (errors.length > 0) return { success: false, message: errors[0].message, savedCount: 0, errors }

      const now = new Date().getTime()
      await mongo.ExchangeRate.bulkWrite(
        rates.map(r => ({
          updateOne: {
            filter: { fromCurrency, toCurrency, date: r.date },
            update: {
              $set: { rate: Number(r.rate), updatedAt: now, updatedBy: currentUser._id, deletedAt: null },
              $setOnInsert: { createdAt: now, createdBy: currentUser._id },
            },
            upsert: true,
          },
        })),
        { ordered: false }
      )

      return { success: true, message: 'Exchange rates saved successfully!', savedCount: rates.length }
    }),
  },
}
