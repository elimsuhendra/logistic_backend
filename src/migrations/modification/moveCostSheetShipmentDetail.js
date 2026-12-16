require("dotenv").config()

import connectMongo from "src/mongoConnector"

// CostSheet: Shipment Details moved into one object.
//  - trucking / exim at the top level -> shipmentDetail.trucking / shipmentDetail.exim
//  - exim.agentId, exim.exchangeRate and exim.exchangeRateCurrency are removed (agent
//    is free text; every non-IDR charge line keeps its own exchangeRate)
// Idempotent: running it again changes nothing. Until it runs, the API still reads the
// top-level blocks (resolvers/costSheet.js shipmentDetailOf).
const moveCostSheetShipmentDetail = async (context) => {
  const { mongo } = context

  const moved = await mongo.CostSheet.updateMany(
    { shipmentDetail: { $exists: false }, $or: [{ trucking: { $exists: true } }, { exim: { $exists: true } }] },
    [
      {
        $set: {
          shipmentDetail: {
            trucking: { $ifNull: ["$trucking", null] },
            exim: { $ifNull: ["$exim", null] },
          },
        },
      },
      { $unset: ["trucking", "exim"] },
    ]
  )
  // both set (e.g. updated by the new API before migrating): keep shipmentDetail
  const cleaned = await mongo.CostSheet.updateMany(
    { shipmentDetail: { $exists: true }, $or: [{ trucking: { $exists: true } }, { exim: { $exists: true } }] },
    { $unset: { trucking: "", exim: "" } }
  )
  const exim = await mongo.CostSheet.updateMany(
    {
      $or: [
        { "shipmentDetail.exim.agentId": { $exists: true } },
        { "shipmentDetail.exim.exchangeRate": { $exists: true } },
        { "shipmentDetail.exim.exchangeRateCurrency": { $exists: true } },
      ],
    },
    {
      $unset: {
        "shipmentDetail.exim.agentId": "",
        "shipmentDetail.exim.exchangeRate": "",
        "shipmentDetail.exim.exchangeRateCurrency": "",
      },
    }
  )

  console.log(
    `moveCostSheetShipmentDetail: ${moved.modifiedCount} cost sheet(s) moved, ` +
      `${cleaned.modifiedCount} old block(s) removed, ${exim.modifiedCount} exim field set(s) removed.`
  )
}

export default moveCostSheetShipmentDetail

// Run directly: yarn db:migrate:costSheetShipmentDetail
if (require.main === module) {
  connectMongo().then(async context => {
    try {
      await moveCostSheetShipmentDetail(context)
      process.exit(0)
    } catch (err) {
      console.log(err)
      process.exit(1)
    }
  })
}
