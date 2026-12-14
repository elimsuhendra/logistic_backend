import charges from "./data/charges"

export const CHARGE_TYPE = "charge"

const additionalInfoOf = (item) => [
  { key: "businessUnit", value: item.businessUnit },
  { key: "isCost", value: Boolean(item.isCost) },
]

// Upserts the charge items (Item Biaya & Tarif) into the Category collection as
// type "charge": name / label from the sheet, business unit (FORWARDING,
// CLEARANCE, TRUCKING/TRAILER, PAKET) and isCost in additionalInfo.
// The same name can be in more than one business unit (e.g. TRUCKING), so a row is
// keyed on type + name + businessUnit. Seeded rows are shared (no accountId);
// re-running is safe: name / label / additionalInfo are refreshed, while inactive
// and the creation fields of existing rows are kept.
const importCharges = async (context) => {
  const { mongo } = context
  const now = Date.now()

  const bulkArgs = charges.map((item) => ({
    updateOne: {
      filter: {
        type: CHARGE_TYPE,
        name: item.name,
        additionalInfo: { $elemMatch: { key: "businessUnit", value: item.businessUnit } },
      },
      update: {
        $set: {
          seeder: true,
          type: CHARGE_TYPE,
          name: item.name,
          label: item.label,
          additionalInfo: additionalInfoOf(item),
          updatedBy: "system",
          updatedAt: now,
        },
        $unset: { accountId: "" },
        $setOnInsert: {
          inactive: false,
          createdBy: "system",
          createdAt: now,
          deletedAt: null,
        },
      },
      upsert: true,
    },
  }))

  const rs = await mongo.Category.bulkWrite(bulkArgs, { ordered: true })
  const upserted = rs.upsertedCount !== undefined ? rs.upsertedCount : rs.nUpserted || 0
  const modified = rs.modifiedCount !== undefined ? rs.modifiedCount : rs.nModified || 0
  console.log(`importCharges: ${charges.length} charge(s), ${upserted} created, ${modified} updated.`)

  return await mongo.Category.find({ type: CHARGE_TYPE }).toArray()
}

export default importCharges
