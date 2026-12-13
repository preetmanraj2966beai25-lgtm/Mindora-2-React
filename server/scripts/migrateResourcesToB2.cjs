const path = require("path");
require("dotenv").config({ path: path.resolve(__dirname, "../.env") });

const fs = require("fs");
const crypto = require("crypto");
const mongoose = require("mongoose");

const Resource = require("../models/Resource.cjs");
const {
  testStorageConnection,
  uploadBuffer,
  getObjectBuffer,
  objectExists,
} = require("../utils/fileStorage.cjs");
const { testMySQLConnection } = require("../config/mysql.cjs");
const { syncResourceToMySQL } = require("../utils/resourceSync.cjs");

const resourcesDirectory = path.resolve(
  __dirname,
  "../storage/uploads/resources"
);

const getHash = (buffer) =>
  crypto.createHash("sha256").update(buffer).digest("hex");

async function migrateResources() {
  let mysqlConnected = false;

  try {
    console.log("\n=================================");
    console.log("MINDORA RESOURCE MIGRATION");
    console.log("=================================\n");

    await mongoose.connect(process.env.MONGO_URI);
    console.log("MongoDB connected.");

    await testStorageConnection();

    if (process.env.MYSQL_HOST) {
      try {
        await testMySQLConnection();
        mysqlConnected = true;
      } catch (mysqlError) {
        console.warn(
          "MySQL unavailable during migration (MongoDB will still update):",
          mysqlError.message
        );
      }
    }

    const resources = await Resource.find();
    console.log(`\nResources found: ${resources.length}\n`);

    let successful = 0;
    let missing = 0;
    let failed = 0;
    let skipped = 0;

    for (const resource of resources) {
      try {
        const fileName = path.basename(resource.fileName || "");

        if (!fileName) {
          throw new Error("Resource has no valid filename.");
        }

        const storageKey = `resources/${fileName}`;

        if (resource.filePath === storageKey) {
          console.log(`SKIPPED: ${fileName} (already migrated)`);
          skipped++;
          continue;
        }

        const alreadyInB2 = await objectExists(storageKey);

        if (alreadyInB2) {
          resource.filePath = storageKey;
          await resource.save();

          if (mysqlConnected) {
            await syncResourceToMySQL(resource);
          }

          console.log(
            `LINKED: ${fileName} (already existed in B2; MongoDB updated)`
          );
          skipped++;
          continue;
        }

        let localPath = resource.filePath;

        if (!localPath || !fs.existsSync(localPath)) {
          localPath = path.join(resourcesDirectory, fileName);
        }

        if (!fs.existsSync(localPath)) {
          console.warn(
            `MISSING LOCAL FILE: ${fileName} (resource ${resource._id}) — record preserved`
          );
          missing++;
          continue;
        }

        const originalBuffer = await fs.promises.readFile(localPath);
        const originalHash = getHash(originalBuffer);

        await uploadBuffer(
          storageKey,
          originalBuffer,
          resource.fileType || "application/octet-stream"
        );

        const downloadedBuffer = await getObjectBuffer(storageKey);
        const downloadedHash = getHash(downloadedBuffer);

        if (originalHash !== downloadedHash) {
          throw new Error("B2 verification failed: file contents differ.");
        }

        resource.filePath = storageKey;
        await resource.save();

        if (mysqlConnected) {
          await syncResourceToMySQL(resource);
        }

        console.log(`SUCCESS: ${fileName}`);
        successful++;
      } catch (error) {
        console.error(
          `FAILED: ${resource.fileName || resource._id}`,
          error.message
        );
        failed++;
      }
    }

    console.log("\n=================================");
    console.log("RESOURCE MIGRATION SUMMARY");
    console.log("=================================");
    console.log("Total:", resources.length);
    console.log("Successful:", successful);
    console.log("Skipped:", skipped);
    console.log("Missing local files:", missing);
    console.log("Failed:", failed);
    console.log("=================================\n");
  } catch (error) {
    console.error("\nMigration error:", error.message);
    process.exitCode = 1;
  } finally {
    await mongoose.disconnect();
    console.log("MongoDB disconnected.");
  }
}

migrateResources();
