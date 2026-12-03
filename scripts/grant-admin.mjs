import nextEnv from "@next/env";
import { MongoClient } from "mongodb";

async function main() {
  nextEnv.loadEnvConfig(process.cwd());
  const email = process.argv[2]?.trim().toLowerCase();
  const uri = process.env.MONGODB_URI?.trim();
  if (!email || !uri) {
    console.error("Supply an existing account email and configure MONGODB_URI.");
    process.exitCode = 1;
    return;
  }
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  try {
    const result = await client.db(process.env.MONGODB_DB?.trim() || "accesspath")
      .collection("accounts").updateOne({ _id: email }, { $set: { role: "admin" } });
    if (!result.matchedCount) {
      console.error("No account found. Register the account first.");
      process.exitCode = 1;
    } else {
      console.log("Admin access granted.");
    }
  } finally {
    await client.close();
  }
}

main().catch(() => {
  console.error("Could not update account access.");
  process.exitCode = 1;
});
