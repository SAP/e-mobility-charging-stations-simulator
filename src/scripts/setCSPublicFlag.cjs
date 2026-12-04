const { MongoClient } = require('mongodb')
const fs = require('node:fs')

// This script sets charging stations public or private
// Filter charging stations by id pattern

// Use case: simulate charging station for roaming tests
// charging stations are private by default
// set public = true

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
        .updateMany({ _id: { $regex: config.idPattern } }, { $set: { public: config.publicFlag } })
      console.info(
        response.modifiedCount,
        `Charging Stations with id = %${config.idPattern}% updated. TenantID =`,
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
