require("dotenv").config()

import connectMongo from "src/mongoConnector"
import importUsers from "./users"
import importParameterTypes from './parameterTypes'
import importTenant from './tenant'
import { ObjectId } from "mongodb"
import importAccounts from "./accounts"
import importMenuPermissions from "./menuPermissions"
import importEmployee from "./employee"
import importCategories from "./categories"
import importCharges from "./charges"

const loadSeeds = async () => {
  try {
    connectMongo().then(async (context) => {
      console.log("\n")
      console.log("Loading seeds.")
      console.log("\n")

      console.log('Importing Accounts.')
      const accounts = await importAccounts(context)
      console.log('Accounts Imported')

      console.log('Importing Tenant.')
      const tenant = await importTenant(context)
      console.log('Tenant Imported')

      console.log('Importing Parameter Types.')
      const parameterTypes = await importParameterTypes(context)
      console.log('Parameter Types Imported')

      console.log('Importing Categories.')
      await importCategories(context)
      console.log('Categories Imported')

      console.log('Importing Charges.')
      await importCharges(context)
      console.log('Charges Imported')

      console.log("Importing Users.")
      const users = await importUsers(context)
      console.log("Users Imported.")
      console.log("\n")
      console.log('Updating Seeder Accounts with User IDs.')
      await Promise.all(users.map(async (user) => {
        if (user.username) {
          await context.mongo.Account.updateMany(
            { seeder: true, accountName: user.username },
            { $set: { userIds: [new ObjectId(user._id)] } }
          )
        }
      }))
      console.log('Seeder Accounts Updated.')
      console.log('\n')

      console.log('Importing Employees.')
      await importEmployee(context)
      console.log('Employees Imported.')
      console.log('\n')

      console.log('Importing Menu Permissions.')
      await importMenuPermissions(context)
      console.log('Menu Permissions Imported.')
      console.log('\n')

      console.log("Done!")
      console.log("\n")
      process.exit(0)
    })
  } catch (err) {
    console.log(err)
  }

}
loadSeeds()
