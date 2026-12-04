const { MongoClient } = require('mongodb')
const fs = require('node:fs')

// This script deletes charging stations
// Filter charging stations by id pattern

// Use Case: e-mobility-charging-stations-simulator creates thousands of charging stations, which are not longer needed.
// Delete these charging stations all at once

// Config
const config = JSON.parse(fs.readFileSync('scriptConfig.json', 'utf8'))

// Mongo Connection and Query
const run = async () => {
  const client = new MongoClient(config.mongoConnectionString)
  await client.connect()
  try {
    const db = client.db()
    for (const tenantID of config.tenantIDs) {
      const response = await db  // NOSONAR -- sequential by design
        .collection(`${tenantID}.chargingstations`)
        .deleteMany({ _id: { $regex: config.idPattern } })
      console.info(
        response.deletedCount,
        `Charging Stations with id = %${config.idPattern}% deleted. TenantID =`,
        tenantID
      )
    }
  } finally {
    await client.close()
  }
}

if (config?.mongoConnectionString) {
  run().catch(error => {
    console.error(error)
    process.exitCode = 1
  })
}
