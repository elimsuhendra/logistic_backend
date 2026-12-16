require("dotenv").config()

import connectMongo from "src/mongoConnector"

const runIndexing = async () => {
  try {
    connectMongo().then(async (context) => {
      const { mongo } = context
      console.log("\n")
      console.log("Create index.")
      console.log("\n")

      console.log("Init create index jobApplicant.")
      await mongo.JobApplicant.createIndex(
        { 'offer.startDate': 1, 'offer.replacementCandidateStartDate': 1, 'offer.workType': 1, 'offer.payrollCycleStartDate': 1, 'offer.payrollCycleEndDate': 1, 'offer.workType': 1, 'consultantGroupId': 1, 'coBrokeConsultantGroupId': 1},
        { name: "migration-updateJobApplicantConsultantGroup-index" }
      )
      console.log("Init create index jobApplicant done.")

      console.log("Init create index externalSale.")
      await mongo.ExternalSale.createIndex(
        { ownerGroupId: 1, updatedAt: 1, createdAt: 1},
        { name: "migration-updateExternalSales-index" }
      )
      console.log("Init create index externalSale done.")

      console.log("Init create index jobOrder.")
      await mongo.JobOrder.createIndex(
        { ownerGroupId: 1, updatedAt: 1, createdAt: 1},
        { name: "migration-updateJobOrderGroup-index" }
      )
      console.log("Init create index jobOrder done.")

      console.log("Init create index exchangeRate.")
      await mongo.ExchangeRate.createIndex(
        { fromCurrency: 1, toCurrency: 1, date: 1 },
        { name: "exchange-rate-pair-date-unique-index", unique: true }
      )
      console.log("Init create index exchangeRate done.")

      console.log("Init create index notification.")
      await mongo.Notification.createIndex(
        { recipientId: 1, isRead: 1, createdAt: -1 },
        { name: "notification-recipient-isRead-createdAt-index" }
      )
      await mongo.Notification.createIndex(
        { recipientId: 1, createdAt: -1 },
        { name: "notification-recipient-createdAt-index" }
      )
      await mongo.Notification.createIndex(
        { creatorId: 1, createdAt: -1 },
        { name: "notification-creator-createdAt-index" }
      )
      await mongo.Notification.createIndex(
        { recipientId: 1, dedupeKey: 1 },
        { name: "notification-recipient-dedupeKey-index", unique: true, partialFilterExpression: { dedupeKey: { $type: "string" } } }
      )
      await mongo.Badge.createIndex(
        { userId: 1 },
        { name: "badge-userId-index", unique: true }
      )
      console.log("Init create index notification done.")

      console.log("Init create index costSheet.")
      // numbers are never reused (counter), so deleted cost sheets keep theirs too
      await mongo.CostSheet.createIndex(
        { accountId: 1, costSheetNo: 1 },
        { name: "costSheet-account-costSheetNo-index", unique: true }
      )
      await mongo.CostSheet.createIndex(
        { accountId: 1, costSheetType: 1, createdAt: -1 },
        { name: "costSheet-account-type-createdAt-index" }
      )
      await mongo.CostSheet.createIndex(
        { accountId: 1, jobPlanningId: 1 },
        { name: "costSheet-account-jobPlanning-index" }
      )
      await mongo.CostSheet.createIndex(
        { accountId: 1, invoiceNo: 1 },
        { name: "costSheet-account-invoiceNo-index", sparse: true }
      )
      await mongo.CostSheet.createIndex(
        { accountId: 1, etd: -1 },
        { name: "costSheet-account-etd-index" }
      )
      console.log("Init create index costSheet done.")

     
      console.log("Done!")
      console.log("\n")
      process.exit(0)
    })
  } catch (err) {
    console.log(err)
  }
}
runIndexing()
