import { MongoClient } from "mongodb";

let connection: Promise<MongoClient> | undefined;

export async function getDatabase() {
  const uri = process.env.MONGODB_URI?.trim();
  if (!uri) throw new Error("Database unavailable");
  connection ??= (async () => {
    const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5_000, maxPoolSize: 10 });
    try {
      return await client.connect();
    } catch (error) {
      await client.close().catch(() => {});
      throw error;
    }
  })().catch((error) => { connection = undefined; throw error; });
  return (await connection).db(process.env.MONGODB_DB?.trim() || "accesspath");
}
