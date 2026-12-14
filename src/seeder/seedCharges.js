require("dotenv").config()

import connectMongo from "src/mongoConnector"
import importCharges from "./charges"

// Seeds only the charge items (Category type "charge"): yarn db:seed:charges
const seedCharges = async () => {
  try {
    const context = await connectMongo()
    console.log("Importing Charges.")
    const charges = await importCharges(context)
    console.log(`Charges Imported (${charges.length} charges).`)
    process.exit(0)
  } catch (err) {
    console.log(err)
    process.exit(1)
  }
}

seedCharges()
